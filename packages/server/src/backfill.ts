import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { constants as fsConstants, existsSync } from 'node:fs';
import path from 'node:path';
import {
  readLocalProject,
  SecurityError,
  ConflictError,
  ContextDeckStore,
  NotFoundError,
  assertExactContainedPath,
  checkEventRevisionCoverage,
  generateContextPack,
  isValidNativeSessionId,
  normalizeHarnessName,
  nowIso,
  parseSessionExternalRef,
  readProcessGroupIdentitySync,
  resolveLatestDecision,
  resolveTrustedProjectRoot,
  shortId,
  type BackfillJob,
  type BoardSnapshot,
  type ClaimedRefreshJob,
  type Decision,
} from '@contextdeck/core';
import {
  cleanCliOutput,
  resolveAutoRunner,
  runTrustedRunnerCommand,
  type LocalRunnerInfo,
} from './runner.js';
import { verifyLocalSessionBelongsToProject } from './session-discovery.js';

function isDecisionConflictError(err: unknown): boolean {
  if (!(err instanceof ConflictError)) return false;
  const details = err.details as Record<string, unknown> | undefined;
  if (!details) return false;
  return 'expectedDecisionIds' in details || 'expectedDecisionDigest' in details;
}

function capJobText(raw: string): string {
  return raw.length > 1900 ? `${raw.slice(0, 1897)}...` : raw;
}

function sha256Hex(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

const MAX_ARTIFACT_GOVERNING_DECISIONS = 100;

/**
 * Compute an artifact's actual governing accepted decision IDs (capped at schema limit 100)
 * by resolving its prior `basedOnDecisions` through supersession chains plus `decisionsNow`,
 * while the separate `expectedDecisionDigest` continues to guard ALL accepted decisions on
 * arbitrarily large boards (P2 #4).
 */
function computeArtifactGoverningDecisions(
  currentBasedOn: string[],
  decisions: Decision[],
  decisionsNow: string[] = [],
): string[] {
  const decisionMap = new Map(decisions.map((d) => [d.id, d]));
  const result: string[] = [];
  const seen = new Set<string>();

  const pushIfAccepted = (id: string) => {
    if (seen.has(id) || result.length >= MAX_ARTIFACT_GOVERNING_DECISIONS) return;
    const dec = decisionMap.get(id);
    if (dec && dec.status === 'accepted') {
      seen.add(id);
      result.push(id);
    }
  };

  for (const oldId of currentBasedOn) {
    const latest = resolveLatestDecision(oldId, decisionMap);
    if (latest) {
      pushIfAccepted(latest.id);
    } else {
      pushIfAccepted(oldId);
    }
  }
  for (const nowId of decisionsNow) {
    const latest = resolveLatestDecision(nowId, decisionMap);
    pushIfAccepted(latest ? latest.id : nowId);
  }
  if (result.length === 0) {
    const recentAccepted = decisions
      .filter((d) => d.status === 'accepted')
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    for (const d of recentAccepted) {
      pushIfAccepted(d.id);
    }
  }
  return result;
}

const DEFAULT_LEASE_RENEW_INTERVAL_MS = 5 * 60 * 1000;

/**
 * Periodically renew a claimed refresh job's lease while a long-running backfill CLI executes (Round 2 P2 #7).
 * If lease renewal fails (e.g., artifact deleted or lease revoked) or `outerSignal` aborts (server shutdown),
 * aborts the running subprocess immediately.
 */
async function withRefreshJobLeaseRenewal<T>(
  params: {
    store: ContextDeckStore;
    boardSlug: string;
    claimedJob: ClaimedRefreshJob;
    actor: { type: 'agent' | 'system'; harness?: string; label?: string };
    timeoutMs: number;
    outerSignal?: AbortSignal;
  },
  run: (signal: AbortSignal) => Promise<T>,
): Promise<{ value: T; leaseRenewalError: unknown }> {
  const abortController = new AbortController();
  const onOuterAbort = () => abortController.abort();
  if (params.outerSignal) {
    if (params.outerSignal.aborted) {
      abortController.abort();
    } else {
      params.outerSignal.addEventListener('abort', onOuterAbort, { once: true });
    }
  }
  let leaseRenewalError: unknown = null;
  let renewInFlight = false;
  const renewIntervalMs = Math.min(
    DEFAULT_LEASE_RENEW_INTERVAL_MS,
    Math.max(5_000, Math.floor(params.timeoutMs / 3)),
  );
  const timer = setInterval(() => {
    if (renewInFlight || abortController.signal.aborted) return;
    renewInFlight = true;
    void params.store
      .renewJob(
        params.boardSlug,
        params.claimedJob.id,
        { leaseToken: params.claimedJob.leaseToken },
        params.actor,
      )
      .catch((err) => {
        leaseRenewalError = err;
        clearInterval(timer);
        abortController.abort();
      })
      .finally(() => {
        renewInFlight = false;
      });
  }, renewIntervalMs);
  timer.unref();

  try {
    const value = await run(abortController.signal);
    return { value, leaseRenewalError };
  } finally {
    clearInterval(timer);
    if (params.outerSignal) {
      params.outerSignal.removeEventListener('abort', onOuterAbort);
    }
  }
}

// One generation lane per workspace across automatic and manual backfill requests.
// Reserve before claiming, so waiting jobs remain claimable and do not burn their lease.
const backfillLanes = new Map<string, Promise<void>>();
async function acquireBackfillLane(key: string): Promise<() => void> {
  const prior = backfillLanes.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolve => { release = resolve; });
  backfillLanes.set(key, current);
  await prior;
  let released = false;
  return () => { if (released) return; released = true; release(); if (backfillLanes.get(key) === current) backfillLanes.delete(key); };
}

export async function runSeamlessBackfill(options: {
  store: ContextDeckStore;
  boardSlug: string;
  triggerReason: string;
  broadcast: (type: string, slug?: string | null) => void;
  pushToCliSessions?: boolean;
  signal?: AbortSignal;
  onTrackTask?: (promise: Promise<unknown>) => void;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  retryDepth?: number;
}): Promise<{ jobs: BackfillJob[]; writtenMirrors: string[] }> {
  const {
    store,
    boardSlug,
    triggerReason,
    broadcast,
    pushToCliSessions = false,
    signal,
    onTrackTask,
    env,
    homeDir,
    retryDepth = 0,
  } = options;
  const ownerStartTime = readProcessGroupIdentitySync(process.pid)?.startTime;

  // 1. Always refresh LIVE_CONTEXT.md mirror immediately (pure local file, zero subprocesses)
  const writtenMirrors = await store.writeLiveContextMirror(boardSlug, { env, homeDir });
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

  // 2. Only invoke local CLI backfill when user-local runners.yaml is explicitly configured and trusted (P1 #1)
  const resolved = await resolveAutoRunner(snapshot, { mode: 'backfill', env, homeDir });
  const runner = resolved.runner;

  let trustedCwd: string | null = null;
  if (runner) {
    try {
      // P1 #1: Require explicit workspace-scoped local binding before running host CLIs.
      const trustedRoot = await resolveTrustedProjectRoot({
        deckDir: store.deckDir,
        workspaceProjectRoot: store.projectRoot,
        boardSlug,
        boardProjectPath: snapshot.config.projectPath,
        requireBinding: true,
        env,
        homeDir,
      });
      trustedCwd = trustedRoot.projectRoot;
    } catch {
      trustedCwd = null;
    }
  }

  const staleDocsAndDiagrams = snapshot.drift.staleArtifacts.filter(
    (s) => s.artifactType === 'media' || s.artifactType === 'diagram' || s.artifactType === 'quiz',
  );

  for (const stale of staleDocsAndDiagrams) {
    if (stale.artifactType === 'quiz' || (stale.artifactType === 'diagram' && (!runner || !trustedCwd || snapshot.diagrams.find(d => d.id === stale.artifactId)?.kind !== 'mermaid'))) {
      const queued = await store.createRefreshJob(boardSlug, { artifactType: stale.artifactType, artifactId: stale.artifactId, reason: triggerReason }, { type: 'system', label: 'auto-backfill' });
      await store.blockJob(boardSlug, queued.job.id, 'Needs setup: configure a trusted handler and request a refresh.');
      continue;
    }
    if (stale.artifactType === 'media') {
      const mediaItem = snapshot.media.find((m) => m.id === stale.artifactId);
      if (!mediaItem) continue;

      if (mediaItem.kind !== 'doc' || !runner || !trustedCwd) {
        const queued = await store.createRefreshJob(boardSlug, { artifactType: 'media', artifactId: mediaItem.id, reason: triggerReason }, { type: 'system', label: 'auto-backfill' });
        await store.blockJob(boardSlug, queued.job.id, 'Configure a trusted handler and request a refresh. Automatic acceptance does not authorize rendering.');
        continue;
      }

      if (mediaItem.kind === 'doc' && runner && trustedCwd) {
        // P1 #5: Queue & claim via v0.2 refresh job protocol so Catch up & workers coordinate cleanly
        const queued = await store.createRefreshJob(
          boardSlug,
          {
            artifactType: 'media',
            artifactId: mediaItem.id,
            reason: triggerReason,
          },
          { type: 'system', label: 'auto-backfill' },
        );
        const releaseLane = await acquireBackfillLane(store.deckDir);
        let transferred = false;
        try {
        let claimed: ClaimedRefreshJob | null = null;
        try {
          claimed = await store.claimJob(
            boardSlug,
            { jobId: queued.job.id, claimedBy: `auto-backfill:${runner.cli}` },
            { type: 'agent', harness: runner.harness, label: 'auto-backfill' },
          );
        } catch (err) {
          if (err instanceof ConflictError) continue;
          throw err;
        }
        if (!claimed || !claimed.leaseToken) continue;

        const jobId = shortId('bf');
        const runningJob: BackfillJob = {
          id: jobId,
          refreshJobId: claimed.id,
          ownerPid: process.pid,
          ownerInstanceId: store.instanceId,
          ...(ownerStartTime ? { ownerStartTime } : {}),
          status: 'running',
          targetType: 'media',
          targetId: mediaItem.id,
          targetTitle: mediaItem.title,
          triggerReason: capJobText(triggerReason),
          startedAt: nowIso(),
        };
        await store.upsertBackfillJob(boardSlug, runningJob);
        createdJobs.push(runningJob);
        broadcast('board.changed', boardSlug);

        const docTask = backfillDocArtifact({
          store,
          boardSlug,
          snapshot,
          mediaId: mediaItem.id,
          jobId,
          claimedJob: claimed,
          triggerReason,
          runner,
          cwd: trustedCwd,
          outerSignal: signal,
          broadcast,
          env,
          homeDir,
        }).catch(async (err) => {
          const msg = capJobText(err instanceof Error ? err.message : String(err));
          await store
            .completeJob(
              boardSlug,
              claimed!.id,
              { leaseToken: claimed!.leaseToken!, status: 'failed', error: msg.slice(0, 1500) },
              { type: 'agent', harness: runner.harness, label: 'auto-backfill' },
            )
            .catch(() => {});
          await store
            .upsertBackfillJob(boardSlug, {
              id: jobId,
              refreshJobId: claimed!.id,
              status: 'error',
              targetType: 'media',
              targetId: mediaItem.id,
              targetTitle: mediaItem.title,
              triggerReason: capJobText(triggerReason),
              error: msg,
              startedAt: runningJob.startedAt,
              finishedAt: nowIso(),
            })
            .catch(() => {});
          // Round 7-8 P1/P2: ONLY re-queue when governing DECISIONS changed while this backfill
          // held the claim — NEVER retry an artifact version/content conflict (respect human edits!).
          if (isDecisionConflictError(err)) {
            const latestSnap = await store.getSnapshot(boardSlug).catch(() => null);
            const stillStale = latestSnap?.drift.staleArtifacts.some(
              (s) => s.artifactType === 'media' && s.artifactId === mediaItem.id,
            );
            if (stillStale) {
              await store
                .createRefreshJob(
                  boardSlug,
                  {
                    artifactType: 'media',
                    artifactId: mediaItem.id,
                    reason: `Re-queued after concurrent decision update: ${triggerReason}`.slice(0, 500),
                  },
                  { type: 'system', label: 'auto-backfill' },
                )
                .catch(() => {});

            }
          }
          broadcast('board.changed', boardSlug);
        });
        transferred = true;
        const trackedDocTask = docTask.finally(releaseLane);
        onTrackTask?.(trackedDocTask);
        } finally { if (!transferred) releaseLane(); }
      }
    } else if (stale.artifactType === 'diagram' && runner && trustedCwd) {
      const diag = snapshot.diagrams.find((d) => d.id === stale.artifactId);
      if (!diag || diag.kind !== 'mermaid') continue;

      const queued = await store.createRefreshJob(
        boardSlug,
        {
          artifactType: 'diagram',
          artifactId: diag.id,
          reason: triggerReason,
        },
        { type: 'system', label: 'auto-backfill' },
      );
      const releaseLane = await acquireBackfillLane(store.deckDir);
      let transferred = false;
      try {
      let claimed: ClaimedRefreshJob | null = null;
      try {
        claimed = await store.claimJob(
          boardSlug,
          { jobId: queued.job.id, claimedBy: `auto-backfill:${runner.cli}` },
          { type: 'agent', harness: runner.harness, label: 'auto-backfill' },
        );
      } catch (err) {
        if (err instanceof ConflictError) continue;
        throw err;
      }
      if (!claimed || !claimed.leaseToken) continue;

      const jobId = shortId('bf');
      const runningJob: BackfillJob = {
        id: jobId,
        refreshJobId: claimed.id,
        ownerPid: process.pid,
        ownerInstanceId: store.instanceId,
        ...(ownerStartTime ? { ownerStartTime } : {}),
        status: 'running',
        targetType: 'diagram',
        targetId: diag.id,
        targetTitle: diag.title,
        triggerReason: capJobText(triggerReason),
        startedAt: nowIso(),
      };
      await store.upsertBackfillJob(boardSlug, runningJob);
      createdJobs.push(runningJob);
      broadcast('board.changed', boardSlug);

      const diagTask = backfillMermaidDiagram({
        store,
        boardSlug,
        snapshot,
        diagramId: diag.id,
        jobId,
        claimedJob: claimed,
        triggerReason,
        runner,
        cwd: trustedCwd,
        outerSignal: signal,
        broadcast,
        env,
        homeDir,
      }).catch(async (err) => {
        const msg = capJobText(err instanceof Error ? err.message : String(err));
        await store
          .completeJob(
            boardSlug,
            claimed!.id,
            { leaseToken: claimed!.leaseToken!, status: 'failed', error: msg.slice(0, 1500) },
            { type: 'agent', harness: runner.harness, label: 'auto-backfill' },
          )
          .catch(() => {});
        await store
          .upsertBackfillJob(boardSlug, {
            id: jobId,
            refreshJobId: claimed!.id,
            status: 'error',
            targetType: 'diagram',
            targetId: diag.id,
            targetTitle: diag.title,
            triggerReason: capJobText(triggerReason),
            error: msg,
            startedAt: runningJob.startedAt,
            finishedAt: nowIso(),
          })
          .catch(() => {});
        // Round 7-8 P1/P2: ONLY re-queue when governing DECISIONS changed while this backfill
        // held the claim — NEVER retry an artifact version/content conflict (respect human edits!).
        if (isDecisionConflictError(err)) {
          const latestSnap = await store.getSnapshot(boardSlug).catch(() => null);
          const stillStale = latestSnap?.drift.staleArtifacts.some(
            (s) => s.artifactType === 'diagram' && s.artifactId === diag.id,
          );
          if (stillStale) {
            await store
              .createRefreshJob(
                boardSlug,
                {
                  artifactType: 'diagram',
                  artifactId: diag.id,
                  reason: `Re-queued after concurrent decision update: ${triggerReason}`.slice(0, 500),
                },
                { type: 'system', label: 'auto-backfill' },
              )
              .catch(() => {});

          }
        }
        broadcast('board.changed', boardSlug);
      });
      transferred = true;
      const trackedDiagTask = diagTask.finally(releaseLane);
      onTrackTask?.(trackedDiagTask);
      } finally { if (!transferred) releaseLane(); }
    }
  }

  // 3. Optionally push missed delta directly to behind real local sessions (only when trusted runner allows session_sync)
  if (pushToCliSessions && snapshot.drift.driftedSessions.length > 0) {
    for (const drifted of snapshot.drift.driftedSessions) {
      const sess = snapshot.sessions.find((s) => s.id === drifted.sessionId);
      if (!sess || sess.source !== 'discovered' || !sess.externalRef) continue;
      const syncTask = syncSingleSessionViaCli({
        store,
        boardSlug,
        sessionId: sess.id,
        triggerReason,
        signal,
        broadcast,
        env,
        homeDir,
      }).catch(() => {});
      onTrackTask?.(syncTask);
      await syncTask;
    }
  }

  return { jobs: createdJobs, writtenMirrors };
}

async function backfillDocArtifact(params: {
  store: ContextDeckStore;
  boardSlug: string;
  snapshot: BoardSnapshot;
  mediaId: string;
  jobId: string;
  claimedJob: ClaimedRefreshJob;
  triggerReason: string;
  runner: LocalRunnerInfo;
  cwd: string;
  outerSignal?: AbortSignal;
  broadcast: (type: string, slug?: string | null) => void;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}): Promise<void> {
  const {
    store,
    boardSlug,
    snapshot,
    mediaId,
    jobId,
    claimedJob,
    triggerReason,
    runner,
    cwd,
    outerSignal,
    broadcast,
    env,
    homeDir,
  } = params;
  const mediaItem = snapshot.media.find((m) => m.id === mediaId);
  if (!mediaItem || !claimedJob.leaseToken) return;
  const startedAt = nowIso();
  const governingDecisionIds = computeArtifactGoverningDecisions(
    mediaItem.basedOnDecisions,
    snapshot.decisions,
    claimedJob.decisionsNow,
  );
  const expectedDecisionDigest = ContextDeckStore.computeAcceptedDecisionDigest(snapshot.decisions);
  const expectedContentHash =
    mediaItem.content !== undefined
      ? sha256Hex(mediaItem.content)
      : mediaItem.history.at(-1)?.contentHash;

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

  const actor = { type: 'agent' as const, harness: runner.harness, label: 'auto-backfill' };
  const timeoutMs = runner.timeoutSec ? runner.timeoutSec * 1000 : 120_000;
  const { value: res, leaseRenewalError } = await withRefreshJobLeaseRenewal(
    { store, boardSlug, claimedJob, actor, timeoutMs, outerSignal },
    (signal) =>
      runTrustedRunnerCommand({
        runner,
        mode: 'backfill',
        prompt,
        cwd,
        timeoutMs,
        signal,
        env,
        homeDir,
      }),
  );
  const updatedText = cleanCliOutput(res.stdout);

  if (res.ok && !leaseRenewalError && !res.stdoutTruncated && updatedText.length > 20) {
    // P1 #5 / Round 2 P1 #3 / P2 #4: Commit with active job claim + expectedVersion + expectedCreatedAt +
    // expectedContentHash + expectedDecisionDigest (guards all accepted decisions even on >100-decision boards).
    await store.updateMedia(
      boardSlug,
      mediaId,
      {
        content: updatedText,
        basedOnDecisions: governingDecisionIds,
        jobId: claimedJob.id,
        leaseToken: claimedJob.leaseToken,
        expectedVersion: mediaItem.version,
        expectedCreatedAt: mediaItem.createdAt,
        expectedDecisionDigest,
        ...(expectedContentHash ? { expectedContentHash } : {}),
        note: `Auto-backfill refresh via ${runner.cli}`,
      },
      actor,
    );
    await store.completeJob(
      boardSlug,
      claimedJob.id,
      {
        leaseToken: claimedJob.leaseToken,
        status: 'done',
        summary: capJobText(`Auto-updated "${mediaItem.title}" via ${runner.cli}`),
      },
      actor,
    );
    await store.upsertBackfillJob(boardSlug, {
      id: jobId,
      refreshJobId: claimedJob.id,
      status: 'completed',
      targetType: 'media',
      targetId: mediaId,
      targetTitle: mediaItem.title,
      triggerReason: capJobText(triggerReason),
      summary: capJobText(`Auto-updated "${mediaItem.title}" with ${runner.cli} and marked aligned.`),
      startedAt,
      finishedAt: nowIso(),
    });
  } else {
    const errMsg = capJobText(
      leaseRenewalError
        ? `Backfill lease lost during execution: ${leaseRenewalError instanceof Error ? leaseRenewalError.message : String(leaseRenewalError)}`
        : res.stdoutTruncated
          ? 'Backfill output exceeded capture limit and was truncated; refusing partial publish.'
          : res.timedOut
            ? 'Backfill CLI timed out'
            : res.signal
              ? `Backfill CLI killed by signal ${res.signal}`
              : cleanCliOutput(res.stderr) || `CLI exited with code ${res.code ?? 'unknown'}`,
    );
    await store
      .completeJob(
        boardSlug,
        claimedJob.id,
        { leaseToken: claimedJob.leaseToken, status: 'failed', error: errMsg.slice(0, 1500) },
        actor,
      )
      .catch(() => {});
    await store.upsertBackfillJob(boardSlug, {
      id: jobId,
      refreshJobId: claimedJob.id,
      status: 'error',
      targetType: 'media',
      targetId: mediaId,
      targetTitle: mediaItem.title,
      triggerReason: capJobText(triggerReason),
      error: errMsg,
      startedAt,
      finishedAt: nowIso(),
    });
  }
  broadcast('board.changed', boardSlug);
}

async function backfillMermaidDiagram(params: {
  store: ContextDeckStore;
  boardSlug: string;
  snapshot: BoardSnapshot;
  diagramId: string;
  jobId: string;
  claimedJob: ClaimedRefreshJob;
  triggerReason: string;
  runner: LocalRunnerInfo;
  cwd: string;
  outerSignal?: AbortSignal;
  broadcast: (type: string, slug?: string | null) => void;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}): Promise<void> {
  const {
    store,
    boardSlug,
    snapshot,
    diagramId,
    jobId,
    claimedJob,
    triggerReason,
    runner,
    cwd,
    outerSignal,
    broadcast,
    env,
    homeDir,
  } = params;
  const diag = snapshot.diagrams.find((d) => d.id === diagramId);
  if (!diag || !claimedJob.leaseToken) return;
  const startedAt = nowIso();
  const governingDecisionIds = computeArtifactGoverningDecisions(
    diag.basedOnDecisions,
    snapshot.decisions,
    claimedJob.decisionsNow,
  );
  const expectedDecisionDigest = ContextDeckStore.computeAcceptedDecisionDigest(snapshot.decisions);
  const expectedContentHash = sha256Hex(diag.content);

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

  const actor = { type: 'agent' as const, harness: runner.harness, label: 'auto-backfill' };
  const timeoutMs = runner.timeoutSec ? runner.timeoutSec * 1000 : 120_000;
  const { value: res, leaseRenewalError } = await withRefreshJobLeaseRenewal(
    { store, boardSlug, claimedJob, actor, timeoutMs, outerSignal },
    (signal) =>
      runTrustedRunnerCommand({
        runner,
        mode: 'backfill',
        prompt,
        cwd,
        timeoutMs,
        signal,
        env,
        homeDir,
      }),
  );
  const rawOut = cleanCliOutput(res.stdout)
    .replace(/^```(?:mermaid)?\n?/i, '')
    .replace(/\n?```$/i, '')
    .trim();

  if (res.ok && !leaseRenewalError && !res.stdoutTruncated && rawOut.length > 15) {
    // P1 #5 / Round 2 P1 #3 / P2 #4: Commit with active job claim + expectedVersion + expectedCreatedAt +
    // expectedContentHash + expectedDecisionDigest + requireExisting (supports >100 decisions cleanly).
    await store.upsertDiagram(
      boardSlug,
      {
        id: diag.id,
        title: diag.title,
        kind: 'mermaid',
        content: rawOut,
        basedOnDecisions: governingDecisionIds,
        jobId: claimedJob.id,
        leaseToken: claimedJob.leaseToken,
        expectedVersion: diag.version,
        expectedCreatedAt: diag.createdAt,
        expectedContentHash,
        expectedDecisionDigest,
        requireExisting: true,
        note: `Auto-backfill refresh via ${runner.cli}`,
      },
      actor,
    );
    await store.completeJob(
      boardSlug,
      claimedJob.id,
      {
        leaseToken: claimedJob.leaseToken,
        status: 'done',
        summary: capJobText(`Auto-updated Mermaid diagram "${diag.title}" via ${runner.cli}`),
      },
      actor,
    );
    await store.upsertBackfillJob(boardSlug, {
      id: jobId,
      refreshJobId: claimedJob.id,
      status: 'completed',
      targetType: 'diagram',
      targetId: diag.id,
      targetTitle: diag.title,
      triggerReason: capJobText(triggerReason),
      summary: capJobText(`Auto-updated Mermaid diagram "${diag.title}" via ${runner.cli}.`),
      startedAt,
      finishedAt: nowIso(),
    });
  } else {
    const errMsg = capJobText(
      leaseRenewalError
        ? `Backfill lease lost during execution: ${leaseRenewalError instanceof Error ? leaseRenewalError.message : String(leaseRenewalError)}`
        : res.stdoutTruncated
          ? 'Backfill output exceeded capture limit and was truncated; refusing partial publish.'
          : res.timedOut
            ? 'Backfill CLI timed out'
            : res.signal
              ? `Backfill CLI killed by signal ${res.signal}`
              : cleanCliOutput(res.stderr) || `CLI exited with code ${res.code ?? 'unknown'}`,
    );
    await store
      .completeJob(
        boardSlug,
        claimedJob.id,
        { leaseToken: claimedJob.leaseToken, status: 'failed', error: errMsg.slice(0, 1500) },
        actor,
      )
      .catch(() => {});
    await store.upsertBackfillJob(boardSlug, {
      id: jobId,
      refreshJobId: claimedJob.id,
      status: 'error',
      targetType: 'diagram',
      targetId: diag.id,
      targetTitle: diag.title,
      triggerReason: capJobText(triggerReason),
      error: errMsg,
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
  signal?: AbortSignal;
  broadcast: (type: string, slug?: string | null) => void;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}): Promise<BackfillJob> {
  const {
    store,
    boardSlug,
    sessionId,
    triggerReason = 'Manual session sync',
    signal,
    broadcast,
    env,
    homeDir,
  } = options;
  await store.writeLiveContextMirror(boardSlug, { env, homeDir });
  const snap = await store.getSnapshot(boardSlug);
  const session = snap.sessions.find((s) => s.id === sessionId);
  if (!session) throw new NotFoundError(`Session "${sessionId}" not found.`);

  const jobId = shortId('bf');
  const startedAt = nowIso();
  const deliveredRevision = snap.config.revision;
  const ownerStartTime = readProcessGroupIdentitySync(process.pid)?.startTime;

  // P1 #5: Fail closed on missing or incomplete event history — never advance a session cursor
  // past revisions missing from events.jsonl.
  if (deliveredRevision > session.lastSyncedRevision) {
    const coverage = checkEventRevisionCoverage(
      snap.events,
      session.lastSyncedRevision,
      deliveredRevision,
    );
    if (!coverage.complete) {
      const errJob: BackfillJob = {
        id: jobId,
        status: 'error',
        targetType: 'session',
        targetId: session.id,
        targetTitle: session.title,
        triggerReason: capJobText(triggerReason),
        error: capJobText(
          `Incomplete event history between r${session.lastSyncedRevision} and r${deliveredRevision} (missing revisions: ${coverage.missingRevisions.join(', ')}); session cursor left unchanged.`,
        ),
        startedAt,
        finishedAt: nowIso(),
      };
      await store.upsertBackfillJob(boardSlug, errJob);
      broadcast('board.changed', boardSlug);
      return errJob;
    }
  }

  // P2 #11 & Round 7 P2: Require normalized (harness, nativeId), valid non-hyphen native ID,
  // agreement between stored `session.harness` and any prefix in `session.externalRef`, AND exact runner harness match.
  const normSessionHarness = normalizeHarnessName(session.harness);
  const parsedRef = parseSessionExternalRef(session.externalRef, session.harness);
  const harnessRefConsistent = Boolean(
    parsedRef?.harness && normSessionHarness && parsedRef.harness === normSessionHarness,
  );
  const validNativeId =
    harnessRefConsistent && parsedRef && isValidNativeSessionId(parsedRef.harness, parsedRef.nativeId)
      ? parsedRef.nativeId
      : null;

  const resolved =
    harnessRefConsistent && parsedRef?.harness
      ? await resolveAutoRunner(snap, {
          preferredHarness: parsedRef.harness,
          targetSessionId: session.id,
          mode: 'session_sync',
          requireExactHarness: true,
          env,
          homeDir,
        })
      : {
          trusted: false,
          enabled: false,
          runner: null,
          reason: parsedRef?.harness && normSessionHarness && parsedRef.harness !== normSessionHarness
            ? `Session harness "${session.harness}" disagrees with externalRef prefix "${parsedRef.harness}:"; refusing mismatched resume.`
            : 'Session has no harness-bound externalRef.',
        };

  let mirrorOnlyReason = resolved.reason;
  if (resolved.runner && validNativeId && parsedRef?.harness === resolved.runner.harness) {
    let trustedRoot: Awaited<ReturnType<typeof resolveTrustedProjectRoot>> | null = null;
    try {
      // P1 #1: Require explicit workspace-scoped local binding before running host CLI resume.
      trustedRoot = await resolveTrustedProjectRoot({
        deckDir: store.deckDir,
        workspaceProjectRoot: store.projectRoot,
        boardSlug,
        boardProjectPath: snap.config.projectPath,
        requireBinding: true,
        env,
        homeDir,
      });
    } catch (err) {
      mirrorOnlyReason = err instanceof Error ? err.message : String(err);
    }

    if (trustedRoot) {
      // Round 2 P1 #7 / Round 3 P1: Positively verify that the native CLI thread belongs to the board's bound
      // project root using the EXACT same env (CODEX_HOME / CLAUDE_CONFIG_DIR / HOME) as the runner CLI!
      const threadVerified = await verifyLocalSessionBelongsToProject({
        harness: resolved.runner.harness,
        nativeId: validNativeId,
        projectRoot: trustedRoot.projectRoot,
        env,
        homeDir,
      });

      if (!threadVerified) {
        mirrorOnlyReason = `Native ${resolved.runner.harness} thread "${validNativeId}" could not be verified under bound project "${trustedRoot.projectRoot}"`;
      } else {
        const runningJob: BackfillJob = {
          id: jobId,
          ownerPid: process.pid,
          ownerInstanceId: store.instanceId,
          ...(ownerStartTime ? { ownerStartTime } : {}),
          status: 'running',
          targetType: 'session',
          targetId: session.id,
          targetTitle: session.title,
          triggerReason: capJobText(triggerReason),
          startedAt,
        };
        await store.upsertBackfillJob(boardSlug, runningJob);
        broadcast('board.changed', boardSlug);

        const missed = snap.events.filter((e) => e.revision > session.lastSyncedRevision);
        const deltaText = [
          `ContextDeck Silent Context Sync (Board: ${snap.config.title}, rev ${session.lastSyncedRevision} -> ${deliveredRevision}).`,
          'Acknowledge in 1 short sentence that you absorbed these updates. Do NOT edit files.',
          '',
          '## Changes Since Your Last Sync:',
          ...(missed.length > 0
            ? missed.map((e) => `- [r${e.revision}] ${e.summary}`)
            : ['- Live context mirror refreshed.']),
          '',
          '## Current Accepted Decisions:',
          ...snap.decisions
            .filter((d) => d.status === 'accepted')
            .map((d) => `- ${d.id} (${d.title}): ${d.summary}`),
        ].join('\n');

        let res: Awaited<ReturnType<typeof runTrustedRunnerCommand>> | null = null;
        let spawnErrMsg: string | null = null;
        let ackErrMsg: string | null = null;
        try {
          res = await runTrustedRunnerCommand({
            runner: resolved.runner,
            mode: 'session_sync',
            prompt: deltaText,
            cwd: trustedRoot.projectRoot,
            timeoutMs: resolved.runner.timeoutSec ? resolved.runner.timeoutSec * 1000 : 90_000,
            nativeSessionId: validNativeId,
            signal,
            env,
            homeDir,
          });
        } catch (err) {
          spawnErrMsg = err instanceof Error ? err.message : String(err);
        }

        // P1 #8 & Round 2 P2 #6: Acknowledge ONLY the exact snapshot revision delivered to the CLI,
        // and always write a terminal BackfillJob even if the session was deleted mid-run.
        if (res?.ok) {
          try {
            await store.syncSession(boardSlug, session.id, { ackRevision: deliveredRevision });
          } catch (err) {
            ackErrMsg = err instanceof Error ? err.message : String(err);
          }
        }

        const ok = Boolean(res?.ok) && !ackErrMsg;
        const errText = capJobText(
          ackErrMsg
            ? `CLI session sync finished, but session acknowledgement failed: ${ackErrMsg}`
            : spawnErrMsg
              ? `CLI session sync failed to spawn: ${spawnErrMsg}`
              : res?.aborted
                ? 'CLI session sync interrupted by server shutdown'
                : res?.timedOut
                  ? 'CLI session sync timed out'
                  : res?.signal
                    ? `CLI session sync terminated by signal ${res.signal}`
                    : cleanCliOutput(res?.stderr ?? '') ||
                      `CLI session sync exited with code ${res?.code ?? 'unknown'} (session cursor unchanged; LIVE_CONTEXT.md mirror was refreshed).`,
        );
        const doneJob: BackfillJob = {
          id: jobId,
          status: ok ? 'completed' : 'error',
          targetType: 'session',
          targetId: session.id,
          targetTitle: session.title,
          triggerReason: capJobText(triggerReason),
          ...(ok
            ? {
                summary: capJobText(
                  `Pushed rev ${deliveredRevision} delta straight into ${session.harness} session & updated LIVE_CONTEXT.md.`,
                ),
              }
            : {
                error: errText,
              }),
          startedAt,
          finishedAt: nowIso(),
        };
        await store.upsertBackfillJob(boardSlug, doneJob);
        broadcast('board.changed', boardSlug);
        return doneJob;
      }
    }
  }

  // P1 #8: Mirror-only refresh NEVER advances the session's sync cursor!
  const doneJob: BackfillJob = {
    id: jobId,
    status: 'completed',
    targetType: 'session',
    targetId: session.id,
    targetTitle: session.title,
    triggerReason: capJobText(triggerReason),
    summary: capJobText(
      `Refreshed LIVE_CONTEXT.md mirror only (session cursor unchanged at r${session.lastSyncedRevision}): ${mirrorOnlyReason}`,
    ),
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
  mirrorRelPath = `.contextdeck/boards/${boardSlug}/LIVE_CONTEXT.md`,
  options?: {
    onBeforeWrite?: (filePath: string, attempt: number) => Promise<void> | void;
    env?: NodeJS.ProcessEnv;
    homeDir?: string;
  },
): Promise<{ updatedFiles: string[]; mirrorPath: string }> {
  if (readLocalProject(await fs.realpath(projectPath), options)?.zeroFootprint) throw new SecurityError('Zero-footprint projects use user-scoped capture hooks.');
  const marker = `<!-- contextdeck:live-context:${boardSlug} -->`;
  const escapedMarker = marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // P2 #14: Point hooks at the exact published mirror path for this board (in-workspace or external bound).
  const block = [
    marker,
    `## ContextDeck Shared Live Context (\`${boardSlug}\`)`,
    `Before making architectural edits or answering cross-branch questions, read \`${mirrorRelPath}\` (auto-updated whenever any sibling Antigravity, Claude Code, or Codex session changes a decision).`,
    marker,
  ].join('\n');

  const root = await fs.realpath(path.resolve(projectPath));
  const updatedFiles: string[] = [];
  const noFollowFlag = fsConstants.O_NOFOLLOW ?? 0;

  for (const fname of ['CLAUDE.md', 'AGENTS.md']) {
    const full = path.join(root, fname);
    if (!existsSync(full)) continue;
    const safePath = await assertExactContainedPath(root, full, { label: fname });

    // P3 #25 / P2 #9: Append through a verified O_APPEND|O_NOFOLLOW handle when inserting a new
    // hook block so a concurrent editor save is never clobbered by a whole-file rename, and fail
    // with ConflictError instead of silently succeeding if concurrent modifications exhaust retries.
    let neededUpdate = false;
    let wrote = false;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const beforeStat = await fs.lstat(safePath).catch(() => null);
      if (!beforeStat || beforeStat.isSymbolicLink() || !beforeStat.isFile()) break;
      const raw = await fs.readFile(safePath, 'utf8');
      const boardBlockRegex = new RegExp(`${escapedMarker}[\\s\\S]*?${escapedMarker}`, 'g');
      const legacyBlockRegex =
        /<!-- contextdeck:live-context -->[\s\S]*?<!-- contextdeck:live-context -->/g;

      let mode: 'replace' | 'append';
      let merged: string;
      if (boardBlockRegex.test(raw)) {
        boardBlockRegex.lastIndex = 0;
        mode = 'replace';
        merged = raw.replace(boardBlockRegex, block);
      } else if (legacyBlockRegex.test(raw)) {
        legacyBlockRegex.lastIndex = 0;
        mode = 'replace';
        // P2 #14: Upgrade legacy workspace-wide marker to board-scoped mirror path
        merged = raw.replace(legacyBlockRegex, block);
      } else {
        mode = 'append';
        merged = `${raw.trimEnd()}\n\n${block}\n`;
      }

      if (merged === raw) {
        neededUpdate = false;
        break;
      }
      neededUpdate = true;
      if (options?.onBeforeWrite) {
        await options.onBeforeWrite(safePath, attempt);
      }

      if (mode === 'append') {
        let fh: fs.FileHandle | null = null;
        try {
          fh = await fs.open(safePath, fsConstants.O_WRONLY | fsConstants.O_APPEND | noFollowFlag);
          const fdStat = await fh.stat();
          const pathStat = await fs.lstat(safePath).catch(() => null);
          if (
            !fdStat.isFile() ||
            !pathStat ||
            pathStat.isSymbolicLink() ||
            !pathStat.isFile() ||
            fdStat.ino !== beforeStat.ino ||
            pathStat.ino !== beforeStat.ino ||
            fdStat.mtimeMs !== beforeStat.mtimeMs ||
            fdStat.size !== beforeStat.size
          ) {
            continue;
          }
          const prefix = raw.length === 0 ? '' : raw.endsWith('\n\n') ? '' : raw.endsWith('\n') ? '\n' : '\n\n';
          await fh.writeFile(`${prefix}${block}\n`, 'utf8');
          await fh.sync();
          const published = await fs.lstat(safePath).catch(() => null);
          if (!published || published.ino !== fdStat.ino || published.dev !== fdStat.dev ||
              !(await fs.readFile(safePath, 'utf8')).includes(block)) {
            throw new ConflictError(`Concurrent edit replaced "${fname}" during hook installation.`, { file: fname });
          }
          updatedFiles.push(safePath);
          wrote = true;
          break;
        } finally {
          await fh?.close().catch(() => {});
        }
      } else {
        // There is no portable compare-and-swap rename against an uncoordinated editor.
        // Never replace user instructions from a previously read whole-file snapshot.
        throw new ConflictError(
          `Existing ContextDeck hook in "${fname}" needs a manual update to "${mirrorRelPath}"; refusing a whole-file replacement.`,
          { file: fname, mirrorPath: mirrorRelPath },
        );
      }
    }
    if (neededUpdate && !wrote) {
      throw new ConflictError(
        `Concurrent modification detected while installing ContextDeck hook into "${fname}"; aborted to preserve newer edits.`,
        { file: fname },
      );
    }
  }
  return { updatedFiles, mirrorPath: mirrorRelPath };
}
