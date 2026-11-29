import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  ContextDeckStore,
  generateContextPack,
  type Annotation,
  type BoardSnapshot,
} from '@contextdeck/core';

export type RunnerHarnessId = 'antigravity' | 'claude-code' | 'codex';

export interface LocalRunnerInfo {
  harness: RunnerHarnessId;
  cli: string;
  binaryPath: string;
  label: string;
}

const RUNNER_SPECS: Array<{
  harness: RunnerHarnessId;
  cli: string;
  label: string;
  extraPaths: string[];
}> = [
  {
    harness: 'antigravity',
    cli: 'agy',
    label: 'Antigravity (agy)',
    extraPaths: [path.join(os.homedir(), '.local/bin/agy'), '/opt/homebrew/bin/agy'],
  },
  {
    harness: 'claude-code',
    cli: 'claude',
    label: 'Claude Code (claude)',
    extraPaths: [path.join(os.homedir(), '.local/bin/claude'), '/opt/homebrew/bin/claude'],
  },
  {
    harness: 'codex',
    cli: 'codex',
    label: 'Codex CLI (codex)',
    extraPaths: ['/opt/homebrew/bin/codex', path.join(os.homedir(), '.local/bin/codex')],
  },
];

function findExecutable(cli: string, extraPaths: string[]): string | null {
  for (const p of extraPaths) {
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch {
      // try next
    }
  }
  const pathDirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const candidate = path.join(dir, cli);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // continue
    }
  }
  return null;
}

export function detectLocalRunners(): LocalRunnerInfo[] {
  const found: LocalRunnerInfo[] = [];
  for (const spec of RUNNER_SPECS) {
    const binaryPath = findExecutable(spec.cli, spec.extraPaths);
    if (binaryPath) {
      found.push({
        harness: spec.harness,
        cli: spec.cli,
        binaryPath,
        label: spec.label,
      });
    }
  }
  return found;
}

export function resolveAutoRunner(
  snapshot: BoardSnapshot,
  preferredHarness?: string | null,
  targetSessionId?: string | null,
): { runner: LocalRunnerInfo | null; reason: string; sessionExternalRef?: string } {
  const available = detectLocalRunners();
  if (available.length === 0) {
    return { runner: null, reason: 'No local agent CLI (agy, claude, codex) found on PATH' };
  }

  const byHarness = new Map(available.map((r) => [r.harness, r]));
  const targetSession =
    (targetSessionId ? snapshot.sessions.find((s) => s.id === targetSessionId) : null) ??
    snapshot.sessions.find((s) => s.status === 'active') ??
    snapshot.sessions[0] ??
    null;

  if (preferredHarness && preferredHarness !== 'auto') {
    const exact = byHarness.get(preferredHarness as RunnerHarnessId);
    if (exact) {
      return {
        runner: exact,
        reason: `Explicitly selected ${exact.label}`,
        sessionExternalRef:
          targetSession?.harness === exact.harness ? targetSession.externalRef : undefined,
      };
    }
  }

  if (targetSession) {
    const matched = byHarness.get(targetSession.harness as RunnerHarnessId);
    if (matched) {
      return {
        runner: matched,
        reason: `Matched active session "${targetSession.title}" (${targetSession.harness})`,
        sessionExternalRef: targetSession.externalRef,
      };
    }
  }

  const fallback = available[0];
  return {
    runner: fallback,
    reason: `Default available CLI (${fallback.label})`,
  };
}

function buildPrompt(snapshot: BoardSnapshot, rootDir: string, ann: Annotation): string {
  const contextPack = generateContextPack(snapshot, { includeUpdateProtocol: false });
  const selectionLines: string[] = [];
  if (ann.lens) selectionLines.push(`- Lens: ${ann.lens}`);
  if (ann.regionLabel) selectionLines.push(`- Highlighted UI Region: ${ann.regionLabel}`);
  if (ann.selectedText) selectionLines.push(`- Highlighted Text: "${ann.selectedText}"`);

  if (ann.kind === 'question') {
    return [
      'You are answering a quick inline Q&A highlight inside ContextDeck. Do NOT edit files or run destructive commands.',
      'Give a direct, clear, accurate answer in 2 to 6 concise lines of Markdown. Ground your answer in the board context below.',
      '',
      '## Highlighted Target',
      ...selectionLines,
      '',
      `## User Question`,
      ann.prompt,
      '',
      '## Board Context',
      contextPack,
    ].join('\n');
  }

  return [
    `You are handling a 2-way Change Request submitted directly from the ContextDeck UI for workspace: ${rootDir}`,
    'Implement the requested change cleanly in this repository, verify the build/tests pass if code changed, and if this changes product/architecture behavior record a decision via:',
    `  cdeck decision add "<short title>" --dir "${rootDir}" --board "${snapshot.config.slug}" --summary "<1-line summary>"`,
    'Then respond with a concise Markdown summary (3 to 6 lines) of what you changed and verified.',
    '',
    '## Highlighted Target',
    ...selectionLines,
    '',
    '## Requested Change',
    ann.prompt,
    '',
    '## Board Context',
    contextPack,
  ].join('\n');
}

function runCliOnce(
  binaryPath: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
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
        resolve({ code: 124, stdout, stderr: `${stderr}\nTimed out after ${Math.round(timeoutMs / 1000)}s`.trim() });
      }
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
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

function cleanCliOutput(raw: string): string {
  return raw
    .replace(/\u001b\[[0-9;]*[a-zA-Z]/g, '')
    .trim();
}

function resolveRunnerCwd(projectPath: string | undefined, fallback: string): string {
  if (projectPath) {
    try {
      if (fs.statSync(projectPath).isDirectory()) return projectPath;
    } catch {
      // fall back
    }
  }
  return fallback;
}

export async function dispatchAnnotationToLocalRunner(options: {
  store: ContextDeckStore;
  boardSlug: string;
  annotationId: string;
  preferredHarness?: string;
  broadcast: (type: string, slug?: string | null) => void;
}): Promise<void> {
  const { store, boardSlug, annotationId, preferredHarness, broadcast } = options;
  try {
    const snapshot = await store.getSnapshot(boardSlug);
    const ann = snapshot.annotations.find((a) => a.id === annotationId);
    if (!ann || ann.kind === 'note') return;

    const { runner, sessionExternalRef } = resolveAutoRunner(
      snapshot,
      preferredHarness ?? ann.runnerHarness,
      ann.targetSessionId,
    );

    if (!runner) {
      await store.updateAnnotation(boardSlug, annotationId, {
        status: 'error',
        error: 'No local agent CLI (agy, claude, codex) found on PATH.',
      });
      broadcast('board.changed', boardSlug);
      return;
    }

    await store.updateAnnotation(boardSlug, annotationId, {
      status: 'running',
      runnerHarness: runner.harness,
      error: null,
    });
    broadcast('board.changed', boardSlug);

    const cwd = resolveRunnerCwd(snapshot.config.projectPath, store.projectRoot || store.rootDir);
    const prompt = buildPrompt(snapshot, cwd, ann);
    const timeoutMs = ann.kind === 'question' ? 120_000 : 300_000;
    const canResume =
      ann.kind === 'change_request' &&
      typeof sessionExternalRef === 'string' &&
      /^[a-zA-Z0-9_-]{8,}$/.test(sessionExternalRef);

    let result: { code: number; stdout: string; stderr: string };

    if (runner.harness === 'antigravity') {
      const baseArgs = ['-p', prompt, '--dangerously-skip-permissions'];
      if (canResume && sessionExternalRef) {
        result = await runCliOnce(runner.binaryPath, ['--resume', sessionExternalRef, ...baseArgs], cwd, timeoutMs);
        if (result.code !== 0) {
          result = await runCliOnce(runner.binaryPath, baseArgs, cwd, timeoutMs);
        }
      } else {
        result = await runCliOnce(runner.binaryPath, baseArgs, cwd, timeoutMs);
      }
    } else if (runner.harness === 'claude-code') {
      const baseArgs =
        ann.kind === 'question'
          ? ['-p', prompt]
          : ['-p', prompt, '--dangerously-skip-permissions'];
      if (canResume && sessionExternalRef) {
        result = await runCliOnce(runner.binaryPath, ['--resume', sessionExternalRef, ...baseArgs], cwd, timeoutMs);
        if (result.code !== 0) {
          result = await runCliOnce(runner.binaryPath, baseArgs, cwd, timeoutMs);
        }
      } else {
        result = await runCliOnce(runner.binaryPath, baseArgs, cwd, timeoutMs);
      }
    } else {
      const baseArgs = ann.kind === 'question' ? ['exec', prompt] : ['exec', '--full-auto', prompt];
      if (canResume && sessionExternalRef) {
        result = await runCliOnce(runner.binaryPath, ['exec', 'resume', sessionExternalRef, prompt], cwd, timeoutMs);
        if (result.code !== 0) {
          result = await runCliOnce(runner.binaryPath, baseArgs, cwd, timeoutMs);
        }
      } else {
        result = await runCliOnce(runner.binaryPath, baseArgs, cwd, timeoutMs);
      }
    }

    const output = cleanCliOutput(result.stdout);
    const errOut = cleanCliOutput(result.stderr);

    if (result.code === 0 && output) {
      await store.updateAnnotation(
        boardSlug,
        annotationId,
        {
          status: ann.kind === 'question' ? 'answered' : 'resolved',
          response: output,
          savedToMastery: ann.kind === 'question' ? true : ann.savedToMastery,
          error: null,
        },
        { type: 'agent', harness: runner.harness, label: runner.cli },
      );
      await store.writeLiveContextMirror(boardSlug).catch(() => {});
    } else {
      await store.updateAnnotation(boardSlug, annotationId, {
        status: 'error',
        response: output,
        error: errOut || `Runner exited with code ${result.code}`,
      });
    }

    broadcast('board.changed', boardSlug);
  } catch (err) {
    await store
      .updateAnnotation(boardSlug, annotationId, {
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
      })
      .catch(() => {});
    broadcast('board.changed', boardSlug);
  }
}
