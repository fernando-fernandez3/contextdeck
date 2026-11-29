import fs from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  ContextDeckStore,
  NotFoundError,
  assertContainedPath,
  atomicWriteFile,
  canonicalizePath,
  generateContextPack,
  shortId,
  nowIso,
  type BackfillJob,
  type BoardSnapshot,
} from '@contextdeck/core';
import { resolveAutoRunner, type LocalRunnerInfo } from './runner.js';

function resolveValidCwd(projectPath: string | undefined, fallback: string): string {
  if (projectPath) {
    try {
      if (statSync(projectPath).isDirectory()) return projectPath;
    } catch {
      // fall back
    }
  }
  return fallback;
}

function runCli(
  binaryPath: string,
  args: string[],
  cwd: string,
  timeoutMs = 120_000,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const env = {
      ...process.env,
      PATH: [
        path.join(os.homedir(), '.local/bin'),
        '/opt/homebrew/bin',
        process.env.PATH ?? '',
      ].join(path.delimiter),
    };
    const child = spawn(binaryPath, args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill('SIGTERM');
        resolve({ code: 124, stdout, stderr: 'Backfill CLI timed out' });
      }
    }, timeoutMs);

    child.stdout.on('data', (c) => {
      stdout += String(c);
    });
    child.stderr.on('data', (c) => {
      stderr += String(c);
    });
    child.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ code: 1, stdout, stderr: err.message });
      }
    });
    child.on('close', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ code: code ?? 0, stdout, stderr });
      }
    });
  });
}

function cleanOut(raw: string): string {
  return raw.replace(/\u001b\[[0-9;]*[a-zA-Z]/g, '').trim();
}

function buildCliArgs(
  runner: LocalRunnerInfo,
  prompt: string,
  externalRef?: string,
): string[] {
  const canResume = Boolean(externalRef && /^[a-zA-Z0-9_-]{8,}$/.test(externalRef));
  if (runner.harness === 'antigravity') {
    return canResume && externalRef
      ? ['--resume', externalRef, '-p', prompt, '--dangerously-skip-permissions']
      : ['-p', prompt, '--dangerously-skip-permissions'];
  }
  if (runner.harness === 'claude-code') {
    return canResume && externalRef
      ? ['--resume', externalRef, '-p', prompt]
      : ['-p', prompt];
  }
  return canResume && externalRef
    ? ['exec', 'resume', externalRef, prompt]
    : ['exec', prompt];
}

export async function runSeamlessBackfill(options: {
  store: ContextDeckStore;
  boardSlug: string;
  triggerReason: string;
  broadcast: (type: string, slug?: string | null) => void;
  pushToCliSessions?: boolean;
}): Promise<{ jobs: BackfillJob[]; writtenMirrors: string[] }> {
  const { store, boardSlug, triggerReason, broadcast, pushToCliSessions = false } = options;

  // 1. Always refresh LIVE_CONTEXT.md mirror immediately (instant, zero latency!)
  const writtenMirrors = await store.writeLiveContextMirror(boardSlug);
  const mirrorJob: BackfillJob = {
    id: shortId('bf'),
    status: 'completed',
    targetType: 'live_context',
    targetId: 'live_context',
    targetTitle: 'LIVE_CONTEXT.md Shared Mirror',
    triggerReason,
    summary: `Updated ${writtenMirrors.length} live context mirror file(s) for sibling sessions.`,
    startedAt: nowIso(),
    finishedAt: nowIso(),
  };
  await store.upsertBackfillJob(boardSlug, mirrorJob);
  broadcast('board.changed', boardSlug);

  const snapshot = await store.getSnapshot(boardSlug);
  const createdJobs: BackfillJob[] = [mirrorJob];

  const { runner } = resolveAutoRunner(snapshot);

  // 2. Backfill stale docs / cheat sheets & Mermaid diagrams via local CLI runner
  const staleDocsAndDiagrams = snapshot.drift.staleArtifacts.filter(
    (s) => s.artifactType === 'media' || s.artifactType === 'diagram',
  );

  for (const stale of staleDocsAndDiagrams) {
    if (stale.artifactType === 'media') {
      const mediaItem = snapshot.media.find((m) => m.id === stale.artifactId);
      if (!mediaItem) continue;

      if (mediaItem.kind === 'video' || mediaItem.kind === 'audio') {
        // Videos aren't silently re-rendered on every edit, but we record clear status
        const videoJob: BackfillJob = {
          id: shortId('bf'),
          status: 'completed',
          targetType: 'media',
          targetId: mediaItem.id,
          targetTitle: mediaItem.title,
          triggerReason,
          summary: `Flagged video script for re-render via /idea-to-video (${stale.reasons.join('; ')}).`,
          startedAt: nowIso(),
          finishedAt: nowIso(),
        };
        await store.upsertBackfillJob(boardSlug, videoJob);
        createdJobs.push(videoJob);
        continue;
      }

      if (mediaItem.kind === 'doc' && runner) {
        const jobId = shortId('bf');
        const runningJob: BackfillJob = {
          id: jobId,
          status: 'running',
          targetType: 'media',
          targetId: mediaItem.id,
          targetTitle: mediaItem.title,
          triggerReason,
          startedAt: nowIso(),
        };
        await store.upsertBackfillJob(boardSlug, runningJob);
        createdJobs.push(runningJob);
        broadcast('board.changed', boardSlug);

        void backfillDocArtifact(store, boardSlug, snapshot, mediaItem.id, jobId, triggerReason, runner, broadcast).catch(
          async (err) => {
            await store
              .upsertBackfillJob(boardSlug, {
                id: jobId,
                status: 'error',
                targetType: 'media',
                targetId: mediaItem.id,
                targetTitle: mediaItem.title,
                triggerReason,
                error: err instanceof Error ? err.message : String(err),
                startedAt: runningJob.startedAt,
                finishedAt: nowIso(),
              })
              .catch(() => {});
            broadcast('board.changed', boardSlug);
          },
        );
      }
    } else if (stale.artifactType === 'diagram' && runner) {
      const diag = snapshot.diagrams.find((d) => d.id === stale.artifactId);
      if (!diag || diag.kind !== 'mermaid') continue;
      const jobId = shortId('bf');
      const runningJob: BackfillJob = {
        id: jobId,
        status: 'running',
        targetType: 'diagram',
        targetId: diag.id,
        targetTitle: diag.title,
        triggerReason,
        startedAt: nowIso(),
      };
      await store.upsertBackfillJob(boardSlug, runningJob);
      createdJobs.push(runningJob);
      broadcast('board.changed', boardSlug);

      void backfillMermaidDiagram(store, boardSlug, snapshot, diag.id, jobId, triggerReason, runner, broadcast).catch(
        async (err) => {
          await store
            .upsertBackfillJob(boardSlug, {
              id: jobId,
              status: 'error',
              targetType: 'diagram',
              targetId: diag.id,
              targetTitle: diag.title,
              triggerReason,
              error: err instanceof Error ? err.message : String(err),
              startedAt: runningJob.startedAt,
              finishedAt: nowIso(),
            })
            .catch(() => {});
          broadcast('board.changed', boardSlug);
        },
      );
    }
  }

  // 3. Optionally push missed delta directly to behind real local sessions
  if (pushToCliSessions && snapshot.drift.driftedSessions.length > 0) {
    for (const drifted of snapshot.drift.driftedSessions) {
      const sess = snapshot.sessions.find((s) => s.id === drifted.sessionId);
      if (!sess || sess.source !== 'discovered' || !sess.externalRef) continue;
      void syncSingleSessionViaCli({
        store,
        boardSlug,
        sessionId: sess.id,
        triggerReason,
        broadcast,
      }).catch(() => {});
    }
  }

  return { jobs: createdJobs, writtenMirrors };
}

async function backfillDocArtifact(
  store: ContextDeckStore,
  boardSlug: string,
  snapshot: BoardSnapshot,
  mediaId: string,
  jobId: string,
  triggerReason: string,
  runner: LocalRunnerInfo,
  broadcast: (type: string, slug?: string | null) => void,
): Promise<void> {
  const mediaItem = snapshot.media.find((m) => m.id === mediaId);
  if (!mediaItem) return;
  const startedAt = nowIso();

  const prompt = [
    'You are ContextDeck Auto-Backfill. Do NOT run commands or edit files on disk.',
    'Update the Markdown document below so it accurately reflects the latest accepted decisions and supersedes any outdated rules.',
    'Output ONLY the updated Markdown content (no preamble, no code fences wrapping the whole document).',
    '',
    `## Document Title: ${mediaItem.title}`,
    '## Current Content:',
    mediaItem.content || '(empty)',
    '',
    '## Latest Governing Board Context:',
    generateContextPack(snapshot, { includeUpdateProtocol: false }),
  ].join('\n');

  const res = await runCli(runner.binaryPath, buildCliArgs(runner, prompt), store.rootDir, 120_000);
  const updatedText = cleanOut(res.stdout);

  if (res.code === 0 && updatedText.length > 20) {
    const activeDecisionIds = snapshot.decisions
      .filter((d) => d.status === 'accepted')
      .map((d) => d.id);
    await store.updateMedia(
      boardSlug,
      mediaId,
      {
        content: updatedText,
        basedOnDecisions: activeDecisionIds,
        note: `Auto-backfill refresh via ${runner.cli}`,
      },
      { type: 'agent', harness: runner.harness, label: 'auto-backfill' },
    );
    await store.upsertBackfillJob(boardSlug, {
      id: jobId,
      status: 'completed',
      targetType: 'media',
      targetId: mediaId,
      targetTitle: mediaItem.title,
      triggerReason,
      summary: `Auto-updated "${mediaItem.title}" with ${runner.cli} and marked aligned.`,
      startedAt,
      finishedAt: nowIso(),
    });
    await store.writeLiveContextMirror(boardSlug);
  } else {
    await store.upsertBackfillJob(boardSlug, {
      id: jobId,
      status: 'error',
      targetType: 'media',
      targetId: mediaId,
      targetTitle: mediaItem.title,
      triggerReason,
      error: cleanOut(res.stderr) || `CLI exited with code ${res.code}`,
      startedAt,
      finishedAt: nowIso(),
    });
  }
  broadcast('board.changed', boardSlug);
}

async function backfillMermaidDiagram(
  store: ContextDeckStore,
  boardSlug: string,
  snapshot: BoardSnapshot,
  diagramId: string,
  jobId: string,
  triggerReason: string,
  runner: LocalRunnerInfo,
  broadcast: (type: string, slug?: string | null) => void,
): Promise<void> {
  const diag = snapshot.diagrams.find((d) => d.id === diagramId);
  if (!diag) return;
  const startedAt = nowIso();

  const prompt = [
    'You are ContextDeck Auto-Backfill. Do NOT run commands or edit files on disk.',
    'Update the Mermaid diagram below so it accurately reflects the latest accepted decisions.',
    'Output ONLY valid Mermaid syntax (no explanation, no markdown fences).',
    '',
    `## Diagram Title: ${diag.title}`,
    '## Current Mermaid:',
    diag.content,
    '',
    '## Latest Governing Board Context:',
    generateContextPack(snapshot, { includeUpdateProtocol: false }),
  ].join('\n');

  const res = await runCli(runner.binaryPath, buildCliArgs(runner, prompt), store.rootDir, 120_000);
  const rawOut = cleanOut(res.stdout).replace(/^```(?:mermaid)?\n?/i, '').replace(/\n?```$/i, '').trim();

  if (res.code === 0 && rawOut.length > 15) {
    const activeDecisionIds = snapshot.decisions
      .filter((d) => d.status === 'accepted')
      .map((d) => d.id);
    await store.upsertDiagram(
      boardSlug,
      {
        id: diag.id,
        title: diag.title,
        kind: 'mermaid',
        content: rawOut,
        basedOnDecisions: activeDecisionIds,
        note: `Auto-backfill refresh via ${runner.cli}`,
      },
      { type: 'agent', harness: runner.harness, label: 'auto-backfill' },
    );
    await store.upsertBackfillJob(boardSlug, {
      id: jobId,
      status: 'completed',
      targetType: 'diagram',
      targetId: diag.id,
      targetTitle: diag.title,
      triggerReason,
      summary: `Auto-updated Mermaid diagram "${diag.title}" via ${runner.cli}.`,
      startedAt,
      finishedAt: nowIso(),
    });
    await store.writeLiveContextMirror(boardSlug);
  } else {
    await store.upsertBackfillJob(boardSlug, {
      id: jobId,
      status: 'error',
      targetType: 'diagram',
      targetId: diag.id,
      targetTitle: diag.title,
      triggerReason,
      error: cleanOut(res.stderr) || `CLI exited with code ${res.code}`,
      startedAt,
      finishedAt: nowIso(),
    });
  }
  broadcast('board.changed', boardSlug);
}

export async function syncSingleSessionViaCli(options: {
  store: ContextDeckStore;
  boardSlug: string;
  sessionId: string;
  triggerReason?: string;
  broadcast: (type: string, slug?: string | null) => void;
}): Promise<BackfillJob> {
  const { store, boardSlug, sessionId, triggerReason = 'Manual session sync', broadcast } = options;
  await store.writeLiveContextMirror(boardSlug);
  const snap = await store.getSnapshot(boardSlug);
  const session = snap.sessions.find((s) => s.id === sessionId);
  if (!session) throw new NotFoundError(`Session "${sessionId}" not found.`);

  const jobId = shortId('bf');
  const startedAt = nowIso();
  const { runner } = resolveAutoRunner(snap, session.harness, session.id);

  // If this session has a real local externalRef AND matching local CLI, push a quiet context delta!
  const hasRealRef = Boolean(session.externalRef && /^[a-zA-Z0-9_-]{8,}$/.test(session.externalRef));
  if (runner && hasRealRef && session.externalRef) {
    const runningJob: BackfillJob = {
      id: jobId,
      status: 'running',
      targetType: 'session',
      targetId: session.id,
      targetTitle: session.title,
      triggerReason,
      startedAt,
    };
    await store.upsertBackfillJob(boardSlug, runningJob);
    broadcast('board.changed', boardSlug);

    const missed = snap.events.filter((e) => e.revision > session.lastSyncedRevision);
    const deltaText = [
      `ContextDeck Silent Context Sync (Board: ${snap.config.title}, rev ${session.lastSyncedRevision} -> ${snap.config.revision}).`,
      'Acknowledge in 1 short sentence that you absorbed these updates. Do NOT edit files.',
      '',
      '## Changes Since Your Last Sync:',
      ...(missed.length > 0 ? missed.map((e) => `- [r${e.revision}] ${e.summary}`) : ['- Live context mirror refreshed.']),
      '',
      '## Current Accepted Decisions:',
      ...snap.decisions
        .filter((d) => d.status === 'accepted')
        .map((d) => `- ${d.id} (${d.title}): ${d.summary}`),
    ].join('\n');

    const res = await runCli(
      runner.binaryPath,
      buildCliArgs(runner, deltaText, session.externalRef),
      resolveValidCwd(snap.config.projectPath, store.projectRoot || store.rootDir),
      90_000,
    );

    if (res.code === 0) {
      await store.syncSession(boardSlug, session.id);
    }
    const doneJob: BackfillJob = {
      id: jobId,
      status: res.code === 0 ? 'completed' : 'error',
      targetType: 'session',
      targetId: session.id,
      targetTitle: session.title,
      triggerReason,
      ...(res.code === 0
        ? {
            summary: `Pushed rev ${snap.config.revision} delta straight into ${session.harness} session & updated LIVE_CONTEXT.md.`,
          }
        : {
            error:
              cleanOut(res.stderr) ||
              `CLI session sync exited with code ${res.code} (LIVE_CONTEXT.md mirror was refreshed).`,
          }),
      startedAt,
      finishedAt: nowIso(),
    };
    await store.upsertBackfillJob(boardSlug, doneJob);
    broadcast('board.changed', boardSlug);
    return doneJob;
  }

  // Otherwise sync via LIVE_CONTEXT.md mirror
  await store.syncSession(boardSlug, session.id);
  const doneJob: BackfillJob = {
    id: jobId,
    status: 'completed',
    targetType: 'session',
    targetId: session.id,
    targetTitle: session.title,
    triggerReason,
    summary: `Refreshed LIVE_CONTEXT.md mirror and synced session to rev ${snap.config.revision}.`,
    startedAt,
    finishedAt: nowIso(),
  };
  await store.upsertBackfillJob(boardSlug, doneJob);
  broadcast('board.changed', boardSlug);
  return doneJob;
}

export async function installAutoSyncHooks(
  projectPath: string,
  boardSlug: string,
): Promise<{ updatedFiles: string[] }> {
  const marker = '<!-- contextdeck:live-context -->';
  const snippet = [
    '',
    marker,
    `## ContextDeck Shared Live Context (\`${boardSlug}\`)`,
    'Before making architectural edits or answering cross-branch questions, read `.contextdeck/LIVE_CONTEXT.md` (auto-updated whenever any sibling Antigravity, Claude Code, or Codex session changes a decision).',
    marker,
    '',
  ].join('\n');

  const root = await canonicalizePath(projectPath);
  const updatedFiles: string[] = [];
  for (const fname of ['CLAUDE.md', 'AGENTS.md']) {
    const full = path.join(root, fname);
    if (!existsSync(full)) continue;
    const st = await fs.lstat(full).catch(() => null);
    if (!st || st.isSymbolicLink() || !st.isFile()) continue;
    const safePath = await assertContainedPath(root, full, { label: fname });
    const raw = await fs.readFile(safePath, 'utf8');
    if (raw.includes(marker)) continue;
    await atomicWriteFile(safePath, `${raw.trimEnd()}\n${snippet}`);
    updatedFiles.push(safePath);
  }
  return { updatedFiles };
}
