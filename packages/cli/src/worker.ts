import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  processCaptureQueue,
  ConflictError,
  ContextDeckStore,
  CorruptDataError,
  NotFoundError,
  SecurityError,
  assertWorkerConfigTrusted,
  executeSupervisedCommand,
  loadWorkerConfig,
  resolveAbsoluteExecutable,
  type ClaimedRefreshJob,
  type PublicRefreshJob,
  type RefreshJob,
  type WorkerConfig,
  type WorkerHandlerConfig,
} from '@contextdeck/core';

/**
 * Resolve handler for a refresh job following docs/handlers.md priority (H4):
 * - media: `media:<kind>` -> `<kind>` (legacy fallback) -> `media` -> `*`
 * - diagram: `diagram:<kind>` -> `<kind>` (legacy fallback) -> `diagram` -> `*`
 * - quiz: `quiz` -> `*`
 */
export function resolveHandlerForJob(
  config: WorkerConfig,
  job: Pick<RefreshJob, 'artifactType' | 'mediaKind' | 'diagramKind'>,
): { key: string; handler: WorkerHandlerConfig } | null {
  const candidates: string[] = [];
  if (job.artifactType === 'media') {
    if (job.mediaKind) {
      candidates.push(`media:${job.mediaKind}`, job.mediaKind);
    }
    candidates.push('media', '*');
  } else if (job.artifactType === 'diagram') {
    if (job.diagramKind) {
      candidates.push(`diagram:${job.diagramKind}`, job.diagramKind);
    }
    candidates.push('diagram', '*');
  } else if (job.artifactType === 'quiz') {
    candidates.push('quiz', '*');
  }

  for (const key of candidates) {
    const handler = config.handlers[key];
    if (handler) {
      return { key, handler };
    }
  }
  return null;
}

function isJobClaimableNow(job: Pick<PublicRefreshJob, 'status' | 'leaseExpiresAt'>, nowMs: number): boolean {
  if (job.status === 'queued') return true;
  if (job.status === 'claimed' && job.leaseExpiresAt) {
    const exp = Date.parse(job.leaseExpiresAt);
    return Number.isFinite(exp) && exp <= nowMs;
  }
  return false;
}

function executeHandlerSpawn(params: {
  argv: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutSec: number;
  signal?: AbortSignal;
}) {
  return executeSupervisedCommand({
    argv: params.argv,
    cwd: params.cwd,
    env: params.env,
    timeoutMs: params.timeoutSec * 1000,
    maxCaptureBytes: 16 * 1024,
    signal: params.signal,
  });
}

export interface RunWorkerOnceResult {
  processed: boolean;
  boardSlug?: string;
  jobId?: string;
  status?: 'done' | 'failed' | 'blocked';
  message?: string;
}

export function isFatalWorkerConfigError(err: unknown): boolean {
  if (err instanceof SecurityError || err instanceof CorruptDataError) {
    return true;
  }
  if (err instanceof NotFoundError && /worker\.yaml/i.test(err.message)) {
    return true;
  }
  return false;
}

export async function runWorkerOnce(
  store: ContextDeckStore,
  options: {
    boardSlug?: string;
    workerName?: string;
    env?: NodeJS.ProcessEnv;
    homeDir?: string;
    renewIntervalMs?: number;
    signal?: AbortSignal;
    /** The daemon has its own single-flight observation loop. */
    skipCapture?: boolean;
  } = {},
): Promise<RunWorkerOnceResult> {
  const env = options.env ?? process.env;
  const workerName = options.workerName ?? `cdeck-worker:${os.hostname()}`;
  const renewIntervalMs = options.renewIntervalMs ?? 5 * 60 * 1000;

  if (!options.skipCapture) await processCaptureQueue(store, { env, homeDir: options.homeDir, signal: options.signal });

  // D18: Load and verify trust hash of user-local ~/.contextdeck/worker.yaml ONLY
  const boards = options.boardSlug
    ? [await store.readBoardConfig(options.boardSlug)]
    : await store.listBoards();
  let loaded: Awaited<ReturnType<typeof loadWorkerConfig>>;
  try {
    loaded = await loadWorkerConfig({ env, homeDir: options.homeDir });
    await assertWorkerConfigTrusted(loaded);
  } catch (error) {
    // Preserve the trust failure, but make queued work visibly actionable.
    for (const board of boards) for (const job of await store.listJobs(board.slug)) {
      if (job.status === 'queued') await store.blockJob(board.slug, job.id, 'Needs setup: configure and trust a user-local worker handler, then retry.');
    }
    throw error;
  }

  const nowMs = Date.now();
  let claimed: ClaimedRefreshJob | null = null;
  let chosen: { slug: string; handlerKey: string; handler: WorkerHandlerConfig } | null = null;

  // H5: Scan claimable jobs; if another worker races and wins the claim (ConflictError),
  // skip cleanly to the next claimable job rather than crashing the worker.
  outer: for (const board of boards) {
    const jobs = await store.listJobs(board.slug);
    for (const job of jobs) {
      if (!isJobClaimableNow(job, nowMs)) continue;
      const resolved = resolveHandlerForJob(loaded.config, job);
      if (!resolved) {
        await store.blockJob(board.slug, job.id, 'No trusted handler. Configure cdeck worker starter or worker.yaml, trust it, then retry.');
        continue;
      }
      try {
        const attempt = await store.claimJob(
          board.slug,
          { jobId: job.id, claimedBy: workerName },
          { type: 'agent', harness: 'worker', label: workerName },
        );
        if (attempt && attempt.leaseToken) {
          claimed = attempt;
          chosen = { slug: board.slug, handlerKey: resolved.key, handler: resolved.handler };
          break outer;
        }
      } catch (err) {
        if (err instanceof ConflictError) {
          continue;
        }
        throw err;
      }
    }
  }

  if (!claimed || !claimed.leaseToken || !chosen) {
    return { processed: false };
  }

  const leaseToken = claimed.leaseToken;
  const workerActor = { type: 'agent' as const, harness: 'worker', label: workerName };

  const safeFailJob = async (errorMessage: string): Promise<void> => {
    try {
      await store.completeJob(
        chosen!.slug,
        claimed!.id,
        { leaseToken, status: errorMessage.startsWith('Needs setup:') ? 'blocked' : 'failed', error: errorMessage.slice(0, 1500) },
        workerActor,
      );
    } catch (err) {
      if (err instanceof ConflictError) {
        // Lease was already lost or job was completed/reclaimed; do not crash.
        return;
      }
      throw err;
    }
  };

  // R2-7: Open try/finally immediately after acquiring the claim so any pre-spawn
  // setup failure fails the job cleanly and cleans up temp dir/timer without wedging it.
  let jobDir: string | null = null;
  let renewTimer: ReturnType<typeof setInterval> | null = null;
  const abortController = new AbortController();
  const abort = () => abortController.abort();
  options.signal?.addEventListener('abort', abort, { once: true });
  if (options.signal?.aborted) abort();

  try {
    let jobFile: string;
    try {
      // H4 & H13: Load ONLY the board config, brief, decisions, and target artifact (no full snapshot!)
      const ctx = await store.getWorkerJobContext(chosen.slug, claimed);
      const decisionMap = new Map(ctx.decisions.map((d) => [d.id, d]));
      const jobPayload = {
        job: claimed,
        board: chosen.slug,
        boardSlug: chosen.slug,
        boardTitle: ctx.config.title,
        boardRevision: ctx.config.revision,
        deckDir: store.deckDir,
        projectRoot: store.projectRoot ?? null,
        brief: ctx.brief,
        artifact: ctx.artifact,
        decisions: ctx.decisions,
        decisionsBefore: claimed.decisionsBefore.map((id) => decisionMap.get(id)).filter(Boolean),
        decisionsNow: claimed.decisionsNow.map((id) => decisionMap.get(id)).filter(Boolean),
      };

      // H8: Write job.json with wx + 0600 inside a private 0700 mkdtemp directory
      // macOS commonly exposes TMPDIR through /var -> /private/var. Handlers
      // require canonical private output directories, so resolve that alias
      // before creating the job, rather than weakening their containment check.
      jobDir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'cdeck-job-'));
      if (process.platform !== 'win32') {
        await fs.chmod(jobDir, 0o700);
      }
      jobFile = path.join(jobDir, 'job.json');
      await fs.writeFile(jobFile, `${JSON.stringify(jobPayload, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx',
      });
    } catch (setupErr) {
      const msg = `Handler "${chosen.handlerKey}" setup failed: ${
        setupErr instanceof Error ? setupErr.message : String(setupErr)
      }`;
      await safeFailJob(msg);
      return {
        processed: true,
        boardSlug: chosen.slug,
        jobId: claimed.id,
        status: 'failed',
        message: msg,
      };
    }

    // Periodic lease renewal for long-running handlers; stop handler immediately if renewal fails (H6)
    let leaseRenewalError: unknown = null;
    let renewInFlight = false;
    renewTimer = setInterval(() => {
      if (renewInFlight || abortController.signal.aborted) return;
      renewInFlight = true;
      void store
        .renewJob(chosen!.slug, claimed!.id, { leaseToken }, workerActor)
        .catch((err) => {
          leaseRenewalError = err;
          options.signal?.removeEventListener('abort', abort);
    if (renewTimer) clearInterval(renewTimer);
          abortController.abort();
        })
        .finally(() => {
          renewInFlight = false;
        });
    }, renewIntervalMs);
    renewTimer.unref();

    const childEnv: NodeJS.ProcessEnv = {
      ...Object.fromEntries(['HOME', 'PATH', 'TMPDIR', 'CONTEXTDECK_HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'CONTEXTDECK_TEST_ROOT', 'NODE_OPTIONS'].filter(key => env[key] !== undefined && (key !== 'NODE_OPTIONS' || env.CONTEXTDECK_TEST_ROOT)).map(key => [key, env[key]])),
      ...(chosen.handler.env ?? {}),
      CONTEXTDECK_JOB_FILE: jobFile,
      CONTEXTDECK_JOB_ID: claimed.id,
      CONTEXTDECK_LEASE_TOKEN: leaseToken,
      CONTEXTDECK_BOARD: chosen.slug,
      CONTEXTDECK_ARTIFACT_TYPE: claimed.artifactType,
      CONTEXTDECK_ARTIFACT_ID: claimed.artifactId,
      CONTEXTDECK_BASE_VERSION: String(claimed.baseVersion),
      CONTEXTDECK_CLAIMED_VERSION: String(claimed.claimedBaseVersion ?? claimed.baseVersion),
      ...(claimed.claimedContentHash ?? claimed.inputContentHash
        ? { CONTEXTDECK_CLAIMED_CONTENT_HASH: (claimed.claimedContentHash ?? claimed.inputContentHash)! }
        : {}),
      CONTEXTDECK_DECK_DIR: store.deckDir,
      CONTEXTDECK_PROJECT_ROOT: store.projectRoot ?? '',
    };

    const rawPath = childEnv.PATH ?? '';
    const sanitizedPath = rawPath
      .split(path.delimiter)
      .map((dir) => dir.trim())
      .filter((dir) => dir.length > 0 && path.isAbsolute(dir))
      .join(path.delimiter);
    // Round 8 P2: Never pass `PATH=""` on POSIX (empty PATH searches `.` / cwd).
    if (sanitizedPath) {
      childEnv.PATH = sanitizedPath;
    } else if (process.platform !== 'win32') {
      childEnv.PATH = '/usr/bin:/bin';
    } else {
      delete childEnv.PATH;
    }

    const [rawCmd, ...handlerArgs] = chosen.handler.argv;
    const resolvedCmd = rawCmd
      ? resolveAbsoluteExecutable(rawCmd, { env: childEnv })
      : null;
    if (!resolvedCmd) {
      const msg = `Handler "${chosen.handlerKey}" executable "${rawCmd ?? ''}" could not be resolved to an absolute regular executable (relative PATH entries are ignored).`;
      await safeFailJob(msg);
      return {
        processed: true,
        boardSlug: chosen.slug,
        jobId: claimed.id,
        status: 'failed',
        message: msg,
      };
    }

    let execRes: Awaited<ReturnType<typeof executeHandlerSpawn>>;
    try {
      execRes = await executeHandlerSpawn({
        argv: [resolvedCmd, ...handlerArgs],
        cwd: chosen.handler.cwd ?? jobDir!,
        env: childEnv,
        timeoutSec: chosen.handler.timeoutSec,
        signal: abortController.signal,
      });
    } catch (spawnErr) {
      // H5: Spawn error (e.g. ENOENT) -> fail job cleanly instead of leaving it wedged in claimed
      const msg = `Handler "${chosen.handlerKey}" failed to spawn: ${
        spawnErr instanceof Error ? spawnErr.message : String(spawnErr)
      }`;
      await safeFailJob(msg);
      return {
        processed: true,
        boardSlug: chosen.slug,
        jobId: claimed.id,
        status: 'failed',
        message: msg,
      };
    }

    if (leaseRenewalError) {
      const reason =
        leaseRenewalError instanceof Error ? leaseRenewalError.message : String(leaseRenewalError);
      const msg = `Lease renewal failed mid-run for "${chosen.handlerKey}": ${reason}`;
      if (!(leaseRenewalError instanceof ConflictError)) {
        await safeFailJob(msg);
      }
      return {
        processed: true,
        boardSlug: chosen.slug,
        jobId: claimed.id,
        status: 'failed',
        message: msg,
      };
    }

    const latestJob = await store.getJob(chosen.slug, claimed.id);
    if (latestJob && (latestJob.status === 'done' || latestJob.status === 'failed' || latestJob.status === 'blocked')) {
      return {
        processed: true,
        boardSlug: chosen.slug,
        jobId: claimed.id,
        status: latestJob.status,
        message: latestJob.result?.summary ?? latestJob.result?.error,
      };
    }

    if (execRes.timedOut) {
      const msg = `Handler "${chosen.handlerKey}" timed out after ${chosen.handler.timeoutSec}s`;
      await safeFailJob(msg);
      return { processed: true, boardSlug: chosen.slug, jobId: claimed.id, status: 'failed', message: msg };
    }

    if (execRes.code !== 0) {
      const errDetail = execRes.stderr.trim() || `Handler exited with code ${execRes.code ?? 'null'}`;
      await safeFailJob(errDetail);
      return {
        processed: true,
        boardSlug: chosen.slug,
        jobId: claimed.id,
        status: errDetail.startsWith('Needs setup:') ? 'blocked' : 'failed',
        message: errDetail.slice(0, 1500),
      };
    }

    try {
      const doneJob = await store.completeJob(
        chosen.slug,
        claimed.id,
        {
          leaseToken,
          status: 'done',
          summary: execRes.stdout.trim().slice(0, 1500) || `Completed by handler "${chosen.handlerKey}"`,
        },
        workerActor,
      );
      return {
        processed: true,
        boardSlug: chosen.slug,
        jobId: doneJob.id,
        status: 'done',
        message: doneJob.result?.summary,
      };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (err instanceof ConflictError) {
        // H5: Lease lost before completion -> do NOT call completeJob(failed) with dead token!
        return {
          processed: true,
          boardSlug: chosen.slug,
          jobId: claimed.id,
          status: 'failed',
          message: errMsg,
        };
      }
      await safeFailJob(errMsg);
      return {
        processed: true,
        boardSlug: chosen.slug,
        jobId: claimed.id,
        status: 'failed',
        message: errMsg,
      };
    }
  } finally {
    options.signal?.removeEventListener('abort', abort);
    if (renewTimer) clearInterval(renewTimer);
    if (jobDir) {
      await fs.rm(jobDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

export async function runWorkerLoop(
  store: ContextDeckStore,
  options: {
    boardSlug?: string;
    workerName?: string;
    pollMs: number;
    env?: NodeJS.ProcessEnv;
    homeDir?: string;
    shouldStop?: () => boolean;
    onResult?: (res: RunWorkerOnceResult) => void;
    onTransientError?: (err: unknown) => void;
  },
): Promise<void> {
  const shouldStop = options.shouldStop ?? (() => false);

  // Fail fast before polling if config is missing, corrupt, or untrusted (H5)
  const initialConfig = await loadWorkerConfig({ env: options.env, homeDir: options.homeDir });
  await assertWorkerConfigTrusted(initialConfig);

  while (!shouldStop()) {
    try {
      const res = await runWorkerOnce(store, {
        boardSlug: options.boardSlug,
        workerName: options.workerName,
        env: options.env,
        homeDir: options.homeDir,
      });
      if (res.processed) {
        options.onResult?.(res);
        continue;
      }
    } catch (err) {
      if (isFatalWorkerConfigError(err)) {
        throw err;
      }
      options.onTransientError?.(err);
    }

    if (!shouldStop()) {
      await new Promise((r) => setTimeout(r, options.pollMs));
    }
  }
}
