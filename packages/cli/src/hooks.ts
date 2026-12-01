import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import {
  ContextDeckStore,
  UNTRUSTED_BOARD_CONTENT_FOOTER,
  UNTRUSTED_BOARD_CONTENT_HEADER,
  WorkspaceNotFoundError,
  capSingleLine,
  generateContextPack,
  neutralizeUntrustedDelimiters,
  resolveWorkspace,
  findLocalProject,
  localHash,
  enrolledSessionExternalRef,
  spoolSessionLineage,
  readLocalProject,
  buildSessionDriftDigest,
  checkEventRevisionCoverage,
  type LocalProject,
  type ResolvedWorkspace,
} from '@contextdeck/core';

export type HookHarness = 'claude-code' | 'codex' | 'cursor';

const HOOK_MAX_STDIN_BYTES = 256 * 1024; // D12: 256 KB
const HOOK_DEADLINE_MS = 1_750; // C5 / D12: strict internal timeout well under 2 s
const HOOK_END_DEADLINE_MS = 800; // N2: tighter deadline for SessionEnd (Codex defaults to 1s, Claude to 1.5s)
const HOOK_STDIN_TIMEOUT_MS = 900;
const HOOK_END_STDIN_TIMEOUT_MS = 350;
const HOOK_LOCK_WAIT_MS = 800; // D12: lock wait <= 800 ms
const HOOK_END_LOCK_WAIT_MS = 350;
const CURSOR_THROTTLE_MS = 60_000; // AC5.4 / D12: at most once per 60 s per session
const HOOK_PACK_MAX_CHARS = 6_000; // ~1,500 tokens (well under Codex 2,500 token additionalContextLimit)
const HOOK_DIGEST_MAX_CHARS = 4_000;
const HOOK_SCAN_MAX_REVISIONS = 128;
const HOOK_ACK_MARGIN_MS = HOOK_LOCK_WAIT_MS + 200;

type EventAction = 'start' | 'sync' | 'end';

const SUPPORTED_EVENTS: Record<HookHarness, Record<string, EventAction>> = {
  'claude-code': {
    SessionStart: 'start',
    UserPromptSubmit: 'sync',
    SessionEnd: 'end',
  },
  codex: {
    SessionStart: 'start',
    UserPromptSubmit: 'sync',
    SessionEnd: 'end',
  },
  cursor: {
    sessionStart: 'start',
    postToolUse: 'sync',
    sessionEnd: 'end',
  },
};

function isKnownHarness(harness: string | undefined): harness is HookHarness {
  return harness === 'claude-code' || harness === 'codex' || harness === 'cursor';
}

function appendHookLogSync(
  deckDir: string | undefined,
  harness: string,
  event: string,
  message: string,
): void {
  if (!deckDir || !fsSync.existsSync(deckDir)) return;
  try {
    const runtimeDir = path.join(deckDir, '.runtime');
    fsSync.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    const logPath = path.join(runtimeDir, 'hooks.log');
    const safeMsg = message.replace(/[\r\n]+/g, ' ').slice(0, 500);
    fsSync.appendFileSync(
      logPath,
      `${new Date().toISOString()} [${harness}/${event}] ${safeMsg}\n`,
      'utf8',
    );
  } catch {
    // Never fail the host harness because of hook logging
  }
}

async function appendHookLog(
  deckDir: string | undefined,
  harness: string,
  event: string,
  message: string,
): Promise<void> {
  if (!deckDir || !fsSync.existsSync(deckDir)) return;
  try {
    const runtimeDir = path.join(deckDir, '.runtime');
    await fs.mkdir(runtimeDir, { recursive: true, mode: 0o700 });
    const logPath = path.join(runtimeDir, 'hooks.log');
    const safeMsg = message.replace(/[\r\n]+/g, ' ').slice(0, 500);
    await fs.appendFile(
      logPath,
      `${new Date().toISOString()} [${harness}/${event}] ${safeMsg}\n`,
      'utf8',
    );
  } catch {
    // Never fail the host harness because of hook logging
  }
}

function readBoundedStdin(maxBytes: number, timeoutMs: number): Promise<string> {
  if (process.stdin.isTTY) {
    return Promise.resolve('');
  }

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      process.stdin.removeListener('data', onData);
      process.stdin.removeListener('end', onEnd);
      process.stdin.removeListener('error', onError);
      process.stdin.pause();
      (process.stdin as { unref?: () => void }).unref?.();
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onData = (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        fail(new Error(`Hook stdin payload exceeded ${maxBytes} bytes limit`));
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks).toString('utf8'));
    };

    const onError = (err: Error) => {
      fail(err);
    };

    const timer = setTimeout(() => {
      fail(new Error(`Hook stdin read timed out after ${timeoutMs}ms`));
    }, Math.max(50, timeoutMs));
    timer.unref();

    process.stdin.on('data', onData);
    process.stdin.on('end', onEnd);
    process.stdin.on('error', onError);
    process.stdin.resume();
  });
}

function formatDefaultHookSessionTitle(harness: HookHarness, now: Date): string {
  // D11: Never store raw prompt text; default title is "<harness> session" + short time.
  const hh = String(now.getUTCHours()).padStart(2, '0');
  const mm = String(now.getUTCMinutes()).padStart(2, '0');
  return `${harness} session ${hh}:${mm} UTC`;
}

interface CandidateCwd {
  cwd: string;
  explicitFromPayload: boolean;
}

function extractCandidateCwds(
  harness: HookHarness,
  payload: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
): CandidateCwd[] {
  const candidates: CandidateCwd[] = [];
  const seen = new Set<string>();
  const add = (raw: unknown, explicitFromPayload: boolean) => {
    if (typeof raw !== 'string') return;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    candidates.push({ cwd: trimmed, explicitFromPayload });
  };

  add(payload.cwd, true);
  if (Array.isArray(payload.workspace_roots)) {
    for (const root of payload.workspace_roots) {
      add(root, true);
    }
  }
  if (harness === 'cursor') {
    add(env.CURSOR_PROJECT_DIR, false);
  }
  add(process.cwd(), false);
  return candidates;
}

function extractExternalSessionId(
  harness: HookHarness,
  payload: Record<string, unknown>,
): string | null {
  if (harness === 'cursor') {
    const conv =
      typeof payload.conversation_id === 'string' && payload.conversation_id.trim()
        ? payload.conversation_id.trim()
        : typeof payload.session_id === 'string' && payload.session_id.trim()
          ? payload.session_id.trim()
          : null;
    return conv;
  }
  if (typeof payload.session_id === 'string' && payload.session_id.trim()) {
    return payload.session_id.trim();
  }
  return null;
}

function resolveHookWorkspaceFromCandidates(
  candidates: CandidateCwd[],
  env: NodeJS.ProcessEnv,
): { workspace: ResolvedWorkspace; matchedCwd: string } | null {
  const primaryCwd = candidates[0]?.cwd ?? process.cwd();
  if (env.CONTEXTDECK_DIR?.trim()) {
    try {
      return { workspace: resolveWorkspace({ env }), matchedCwd: primaryCwd };
    } catch (err) {
      if (err instanceof WorkspaceNotFoundError) return null;
      throw err;
    }
  }

  const envWithoutClaude = { ...env };
  delete envWithoutClaude.CLAUDE_PROJECT_DIR;

  // 1. Try explicit payload candidates in order (payload.cwd, then every workspace_roots entry — H10)
  for (const cand of candidates) {
    if (!cand.explicitFromPayload) continue;
    try {
      const workspace = resolveWorkspace({ cwd: cand.cwd, env: envWithoutClaude });
      return { workspace, matchedCwd: cand.cwd };
    } catch (err) {
      if (err instanceof WorkspaceNotFoundError) continue;
      throw err;
    }
  }

  // 2. Fallback to CLAUDE_PROJECT_DIR if set
  if (env.CLAUDE_PROJECT_DIR?.trim()) {
    try {
      const workspace = resolveWorkspace({ env });
      return { workspace, matchedCwd: env.CLAUDE_PROJECT_DIR.trim() };
    } catch (err) {
      if (!(err instanceof WorkspaceNotFoundError)) throw err;
    }
  }

  // 3. Try non-explicit candidates (CURSOR_PROJECT_DIR, process.cwd())
  for (const cand of candidates) {
    if (cand.explicitFromPayload) continue;
    try {
      const workspace = resolveWorkspace({ cwd: cand.cwd, env: envWithoutClaude });
      return { workspace, matchedCwd: cand.cwd };
    } catch (err) {
      if (err instanceof WorkspaceNotFoundError) continue;
      throw err;
    }
  }

  return null;
}

function formatHookOutput(
  harness: HookHarness,
  event: string,
  additionalContext: string,
): string {
  if (!additionalContext) return '';
  if (harness === 'cursor') {
    return JSON.stringify({ additional_context: additionalContext });
  }
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: event,
      additionalContext,
    },
  });
}

function capBoundedDigest(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const suffix = `\n… [truncated, call board_get_brief]\n${UNTRUSTED_BOARD_CONTENT_FOOTER}`;
  const sliceLen = Math.max(0, maxChars - suffix.length);
  return `${text.slice(0, sliceLen).trimEnd()}${suffix}`;
}

const guardedStdoutStreams = new WeakMap<
  NodeJS.WritableStream,
  { onError?: (err: Error) => void }
>();

function ensureStdoutErrorGuard(
  stdout: NodeJS.WritableStream,
  onError?: (err: Error) => void,
): void {
  let state = guardedStdoutStreams.get(stdout);
  if (!state) {
    state = { onError };
    guardedStdoutStreams.set(stdout, state);
    // R3-1: Keep a persistent error listener on stdout for the remaining life of the hook
    // process so next-tick EPIPE / destroyed-stream error events never crash the hook (C5).
    stdout.on('error', (err: Error) => {
      try {
        state?.onError?.(err);
      } catch {
        // ignore
      }
    });
  } else if (onError) {
    state.onError = onError;
  }
}

function writeStdoutBounded(
  stdout: NodeJS.WritableStream,
  text: string,
  remainingMs: number,
  onLateComplete?: (err?: Error | null) => void,
): Promise<{ ok: boolean; pending: boolean; error?: Error }> {
  if (remainingMs <= 0) {
    return Promise.resolve({ ok: false, pending: false });
  }
  ensureStdoutErrorGuard(stdout);
  return new Promise<{ ok: boolean; pending: boolean; error?: Error }>((resolve) => {
    let settled = false;
    const finish = (ok: boolean, pending: boolean, error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stdout.removeListener('error', onError);
      resolve({ ok, pending, ...(error ? { error } : {}) });
    };
    const onError = (err: Error) => finish(false, false, err);
    const timer = setTimeout(() => finish(false, true), Math.max(10, remainingMs));
    timer.unref();
    stdout.once('error', onError);
    try {
      stdout.write(text, 'utf8', (err?: Error | null) => {
        if (settled) {
          onLateComplete?.(err);
          return;
        }
        finish(!err, false, err ?? undefined);
      });
    } catch (err) {
      finish(false, false, err instanceof Error ? err : new Error(String(err)));
    }
  });
}

export interface RunHookCliOptions {
  /** User-local enrollment; never fall back to cwd, an env board, or another profile. */
  profile?: string;
  /** Only enabled by the CLI entrypoint (`cdeck hook`) as a last-resort safeguard after deadline. */
  exitOnHardDeadline?: boolean;
  /** Injectable stdout stream for testing (defaults to `process.stdout`). */
  stdout?: NodeJS.WritableStream;
  /** Injectable exit handler for hard-deadline termination (defaults to `process.exit`). */
  exit?: (code: number) => void;
}

/**
 * Execute `cdeck hook <harness> <event>` adhering strictly to C5, C6, AC5.1-AC5.4, D11, D12, D14:
 * - Unknown harness or unknown event -> silent exit 0.
 * - Any error, corrupt workspace, stalled stdin, or lock timeout -> print NOTHING to stdout,
 *   log to `.contextdeck/.runtime/hooks.log`, and exit 0 well within 2 seconds.
 * - At-least-once delivery: write & flush stdout BEFORE acknowledging the cursor.
 */
export async function runHookCli(
  rawHarness: string | undefined,
  rawEvent: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  options: RunHookCliOptions = {},
): Promise<void> {
  // Unknown harness/event -> immediate silent exit 0 (Deliverable 1)
  if (!isKnownHarness(rawHarness) || !rawEvent) {
    return;
  }
  const eventAction = SUPPORTED_EVENTS[rawHarness][rawEvent];
  if (!eventAction) {
    return;
  }

  const effectiveDeadlineMs = eventAction === 'end' ? HOOK_END_DEADLINE_MS : HOOK_DEADLINE_MS;
  const deadlineAt = Date.now() + effectiveDeadlineMs;
  const stdoutStream = options.stdout ?? process.stdout;
  const exitFn = options.exit ?? ((code: number) => process.exit(code));
  let resolvedDeckDir: string | undefined;
  let deadlineTriggered = false;
  let stdoutWritePending = false;
  let stdoutErrorLogged = false;
  let outputDelivered = false;

  const recordStdoutError = (err: Error) => {
    if (stdoutErrorLogged) return;
    stdoutErrorLogged = true;
    appendHookLogSync(
      resolvedDeckDir,
      rawHarness,
      rawEvent,
      `Hook stdout write error: ${err.message}`,
    );
  };

  const softTimer = setTimeout(() => {
    deadlineTriggered = true;
    if (options.profile) process.stderr.write('[ContextDeck] Context delivery timed out; the session may be stale. Retrying at the next supported hook.\n');
    appendHookLogSync(
      resolvedDeckDir,
      rawHarness,
      rawEvent,
      `Hook aborted at internal deadline (${effectiveDeadlineMs}ms)`,
    );
  }, effectiveDeadlineMs);
  softTimer.unref();

  let killTimer: ReturnType<typeof setTimeout> | undefined;
  if (options.exitOnHardDeadline) {
    // Last-resort safety kill slightly after the soft deadline (still < 2s) if a handle hangs.
    killTimer = setTimeout(() => {
      if (stdoutWritePending) {
        try {
          ensureStdoutErrorGuard(stdoutStream, recordStdoutError);
          (stdoutStream as { destroy?: () => void }).destroy?.();
        } catch {
          // ignore
        }
      }
      exitFn(0);
    }, effectiveDeadlineMs + 100);
    killTimer.unref();
  }

  const writeHookPayload = async (output: string): Promise<boolean> => {
    ensureStdoutErrorGuard(stdoutStream, recordStdoutError);
    const writeRes = await writeStdoutBounded(
      stdoutStream,
      `${output}\n`,
      deadlineAt - Date.now(),
      (err) => {
        stdoutWritePending = false;
        if (err) {
          recordStdoutError(err);
          try {
            (stdoutStream as { destroy?: () => void }).destroy?.();
          } catch {
            // ignore
          }
        }
        if (killTimer) clearTimeout(killTimer);
      },
    );
    if (writeRes.error) {
      recordStdoutError(writeRes.error);
    }
    if (writeRes.pending) {
      stdoutWritePending = true;
      appendHookLogSync(
        resolvedDeckDir,
        rawHarness,
        rawEvent,
        'Hook stdout write timed out; keeping hard deadline timer armed',
      );
    }
    const delivered = writeRes.ok && !deadlineTriggered;
    outputDelivered ||= delivered;
    return delivered;
  };

  try {
    // Best-effort deckDir lookup for logging early stdin errors
    try {
      const fallbackWs = options.profile ? null : resolveHookWorkspaceFromCandidates(
        [{ cwd: process.cwd(), explicitFromPayload: false }],
        env,
      );
      resolvedDeckDir = fallbackWs?.workspace.deckDir;
    } catch {
      // ignore
    }

    const maxStdinTimeout =
      eventAction === 'end' ? HOOK_END_STDIN_TIMEOUT_MS : HOOK_STDIN_TIMEOUT_MS;
    const stdinMargin = eventAction === 'end' ? 200 : 400;
    const stdinTimeout = Math.min(
      maxStdinTimeout,
      Math.max(100, deadlineAt - Date.now() - stdinMargin),
    );
    const rawStdin = await readBoundedStdin(HOOK_MAX_STDIN_BYTES, stdinTimeout);
    if (deadlineTriggered || !rawStdin.trim()) {
      if (options.profile && !deadlineTriggered) throw new Error('The delivery hook has no input payload.');
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawStdin);
    } catch (err) {
      if (options.profile) throw new Error('Invalid delivery hook JSON.');
      await appendHookLog(
        resolvedDeckDir,
        rawHarness,
        rawEvent,
        `Invalid hook stdin JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      if (options.profile) throw new Error('Invalid delivery hook payload.');
      await appendHookLog(resolvedDeckDir, rawHarness, rawEvent, 'Hook stdin JSON must be an object');
      return;
    }
    const payload = parsed as Record<string, unknown>;

    let enrollment: LocalProject | null = null;
    if (options.profile) {
      if (payload.hook_event_name !== rawEvent) throw new Error('Hook event does not match the installed delivery contract.');
      const roots = rawHarness === 'cursor' ? payload.workspace_roots : [payload.cwd];
      if (!Array.isArray(roots)) throw new Error('Context delivery needs one explicit enrolled project.');
      if (rawHarness === 'cursor' && roots.length === 0) return;
      if (roots.length !== 1) {
        const enrolledAny = roots.some(r => {
          if (typeof r !== 'string' || !path.isAbsolute(r)) return false;
          const found = findLocalProject(r, { env });
          return Boolean(found?.profiles.some(p => p.harness === rawHarness && p.id === options.profile));
        });
        // User-scoped hooks run for unrelated multi-root workspaces too; stay silent unless an enrolled project is present.
        if (!enrolledAny) return;
        throw new Error('Context delivery needs one explicit enrolled project.');
      }
      if (typeof roots[0] !== 'string' || !path.isAbsolute(roots[0])) throw new Error('Context delivery needs one explicit enrolled project.');
      enrollment = findLocalProject(roots[0], { env });
      const profile = enrollment?.profiles.find(p => p.harness === rawHarness && p.id === options.profile);
      // User-scoped hooks run for unrelated projects too; those remain silent.
      if (!enrollment || !profile) return;
      if (profile.accountHash && (typeof payload.user_email !== 'string' || localHash(payload.user_email) !== profile.accountHash)) throw new Error('Context delivery account scope does not match.');
    }
    const candidates = extractCandidateCwds(rawHarness, payload, env);
    const resolvedMatch = enrollment ? {
      workspace: { deckDir: enrollment.deckDir, projectRoot: enrollment.projectRoot, defaultBoard: enrollment.board, mode: 'global' as const, zeroFootprint: enrollment.zeroFootprint },
      matchedCwd: enrollment.projectRoot,
    } : resolveHookWorkspaceFromCandidates(candidates, env);
    if (!resolvedMatch) {
      return;
    }
    const { workspace, matchedCwd: payloadCwd } = resolvedMatch;
    resolvedDeckDir = workspace.deckDir;

    const store = new ContextDeckStore({
      deckDir: workspace.deckDir,
      projectRoot: workspace.projectRoot,
      defaultBoard: workspace.defaultBoard,
      pointerPath: workspace.pointerPath,
    });
    if (!store.isInitialized()) {
      if (enrollment) throw new Error('The enrolled board workspace is unavailable.');
      return;
    }

    const externalSessionId = extractExternalSessionId(rawHarness, payload);
    if (!externalSessionId) {
      if (enrollment) throw new Error('The delivery hook has no native session identifier.');
      await appendHookLog(
        resolvedDeckDir,
        rawHarness,
        rawEvent,
        'Hook payload missing session_id / conversation_id',
      );
      return;
    }

    if (options.profile && (externalSessionId.length > 160 || /[\r\n]/.test(externalSessionId))) throw new Error('Unsupported native session identifier.');
    const externalRef = enrollment
      ? enrolledSessionExternalRef(enrollment, rawHarness, options.profile!, externalSessionId)
      : `${rawHarness}:${externalSessionId}`;
    const now = new Date();
    const defaultTitle = formatDefaultHookSessionTitle(rawHarness, now);
    const maxLockWait = eventAction === 'end' ? HOOK_END_LOCK_WAIT_MS : HOOK_LOCK_WAIT_MS;
    const lockMargin = eventAction === 'end' ? 120 : 250;
    const remainingForLock = Math.max(
      50,
      Math.min(maxLockWait, deadlineAt - Date.now() - lockMargin),
    );

    const onCorruptSession = (filePath: string, message: string) => {
      appendHookLogSync(
        resolvedDeckDir,
        rawHarness,
        rawEvent,
        `Skipped corrupt session ${filePath}: ${message}`,
      );
    };

    if (enrollment && eventAction !== 'end') {
      // Lazy registration makes setup useful to already-open sessions. A complete
      // current pack also recovers after event-history gaps without inventing a digest.
      const { session, boardSlug, snapshot, pendingAck, created } = await store.upsertHookSession({
        externalRef, harness: rawHarness, defaultTitle, cwd: payloadCwd,
        board: enrollment.board, maxWaitMs: remainingForLock, deferCursorCommit: true, onCorruptSession,
      });
      if (deadlineTriggered) return;
      const spoolLineage = async () => {
        if (rawHarness === 'codex' && !deadlineTriggered) await spoolSessionLineage(enrollment, options.profile!, externalSessionId, { env }).catch(() => appendHookLog(resolvedDeckDir, rawHarness, rawEvent, 'Session lineage queue unavailable; retrying at the next supported hook.'));
      };
      if (eventAction === 'sync' && session.lastSyncedRevision >= snapshot.config.revision) { await spoolLineage(); return; }
      const sessionLine = `Your ContextDeck session id is ${session.id}; pass sessionId on ContextDeck tool calls (board: ${boardSlug}).`;
      const budget = Math.max(500, HOOK_PACK_MAX_CHARS - sessionLine.length - 300);
      let content = generateContextPack(snapshot, { includeUpdateProtocol: false, fullDecisionContent: true, maxChars: budget });
      let acknowledge = generateContextPack(snapshot, { includeUpdateProtocol: false, fullDecisionContent: true, maxChars: budget + 1_000_000 }).length <= budget;
      if (eventAction === 'sync' && !created) {
        const events = await store.readEventsSince(boardSlug, session.lastSyncedRevision, snapshot.config.revision, { requireFile: true });
        if (checkEventRevisionCoverage(events, session.lastSyncedRevision, snapshot.config.revision).complete) {
          // Deliver the oldest complete revision groups first. Never acknowledge a
          // revision whose changed entities were cut off by a character/line cap.
          let deliveredRevision = session.lastSyncedRevision;
          let digest = '';
          let visibleRevisions = 0;
          let lastDigestCount = 0;
          // Invisible revisions and repeated edits may never grow the digest.
          // Bound work independently and leave time to acknowledge the safe prefix.
          for (const revision of [...new Set(events.map(e => e.revision))].sort((a, b) => a - b).slice(0, HOOK_SCAN_MAX_REVISIONS)) {
            if (Date.now() >= deadlineAt - HOOK_ACK_MARGIN_MS) break;
            const page = events.filter(e => e.revision <= revision);
            const result = buildSessionDriftDigest({ sessionId: session.id, lastSyncedRevision: session.lastSyncedRevision, currentRevision: revision, events: page, maxLines: page.length + 1 });
            const hasNewVisible = result.digest.length > lastDigestCount;
            if (hasNewVisible && visibleRevisions >= 8) break;
            // Event labels identify a change but omit its actual decision content.
            // Deliver the exact event-time state, never a newer snapshot under an
            // older page revision. Do not acknowledge silently truncated summaries.
            const decisions: string[] = [];
            let complete = true;
            for (const entry of result.digest.filter(e => e.kind.startsWith('decision.'))) {
              const event = [...page].reverse().find(e => e.revision === entry.revision && e.entityId === entry.entityId && e.kind === entry.kind);
              const after = event?.details?.after as Record<string, unknown> | undefined;
              if (!after || typeof after.title !== 'string' || typeof after.summary !== 'string' || typeof after.status !== 'string') { complete = false; break; }
              decisions.push(neutralizeUntrustedDelimiters(JSON.stringify({ id: entry.entityId, revision: entry.revision, status: after.status, title: after.title, summary: after.summary })));
            }
            const candidate = result.digestText + (decisions.length ? `\n${UNTRUSTED_BOARD_CONTENT_HEADER}\nDecision content at the listed revisions:\n${decisions.join('\n')}\n${UNTRUSTED_BOARD_CONTENT_FOOTER}` : '');
            if (!complete || candidate.length > budget) break;
            digest = candidate;
            deliveredRevision = revision;
            if (hasNewVisible) { visibleRevisions++; lastDigestCount = result.digest.length; }
          }
          acknowledge = deliveredRevision > session.lastSyncedRevision;
          if (acknowledge && !digest) {
            const current = readLocalProject(enrollment.projectRoot, { env });
            if (!current || current.revision !== enrollment.revision) throw new Error('Context enrollment changed during delivery.');
            pendingAck.revision = deliveredRevision;
            await store.commitHookDelivery(pendingAck, { maxWaitMs: Math.max(50, Math.min(HOOK_LOCK_WAIT_MS, deadlineAt - Date.now())) });
            await spoolLineage();
            return;
          }
          if (acknowledge) {
            pendingAck.revision = deliveredRevision;
            content = `[ContextDeck] Board ${boardSlug}: updates through rev ${deliveredRevision} (current rev ${snapshot.config.revision}).\n${digest}`;
            if (deliveredRevision < snapshot.config.revision) content += '\nMore context is pending; delivery will continue at the next supported hook.';
          }
        }
      }
      if (!acknowledge) content += '\n[ContextDeck] This bounded preview is incomplete; this revision has NOT been acknowledged. Call board_get_brief for the remaining context.';
      const current = readLocalProject(enrollment.projectRoot, { env });
      if (!current || current.revision !== enrollment.revision) throw new Error('Context enrollment changed during delivery.');
      if (await writeHookPayload(formatHookOutput(rawHarness, rawEvent, `${content}\n\n${sessionLine}`)) && acknowledge) {
        await store.commitHookDelivery(pendingAck, { maxWaitMs: Math.max(50, Math.min(HOOK_LOCK_WAIT_MS, deadlineAt - Date.now())) });
      }
      await spoolLineage();
      return;
    }

    if (eventAction === 'start') {
      const { session, boardSlug, snapshot, pendingAck } = await store.upsertHookSession({
        externalRef,
        harness: rawHarness,
        defaultTitle,
        cwd: payloadCwd,
        maxWaitMs: remainingForLock,
        deferCursorCommit: true,
        onCorruptSession,
      });

      if (deadlineTriggered) return;

      const sessionLine = `Your ContextDeck session id is ${session.id}; pass sessionId on ContextDeck tool calls (board: ${boardSlug}).`;
      const packBudget = Math.max(500, HOOK_PACK_MAX_CHARS - sessionLine.length - 2);
      const pack = generateContextPack(snapshot, {
        includeUpdateProtocol: false,
        maxChars: packBudget,
      });
      const additionalContext = `${pack}\n\n${sessionLine}`;
      const output = formatHookOutput(rawHarness, rawEvent, additionalContext);
      if (output && !deadlineTriggered) {
        const delivered = await writeHookPayload(output);
        if (delivered) {
          const ackWait = Math.max(50, Math.min(HOOK_LOCK_WAIT_MS, deadlineAt - Date.now()));
          await store.commitHookDelivery(pendingAck, { maxWaitMs: ackWait });
        }
      }
      return;
    }

    if (eventAction === 'sync') {
      const result = await store.checkAndSyncHookDrift({
        externalRef,
        harness: rawHarness,
        defaultTitle,
        cwd: payloadCwd,
        throttleMs: rawHarness === 'cursor' ? CURSOR_THROTTLE_MS : undefined,
        maxWaitMs: remainingForLock,
        now,
        deferCursorCommit: true,
        onCorruptSession,
      });

      if (
        deadlineTriggered ||
        result.action !== 'digest' ||
        !result.session ||
        !result.boardConfig ||
        !result.digestResult ||
        !result.digestResult.digestText
      ) {
        return;
      }

      const count = result.digestResult.behindBy;
      const safeSlug = neutralizeUntrustedDelimiters(capSingleLine(result.boardConfig.slug, 100));
      const safeTitle = neutralizeUntrustedDelimiters(capSingleLine(result.boardConfig.title, 160));
      const header = `[ContextDeck] Board (${safeSlug}) updated to rev ${result.boardConfig.revision} (${count} change${count === 1 ? '' : 's'} since your last sync; session ${result.session.id}):`;
      const digestLines = result.digestResult.digestText.split('\n');
      const wrappedDigest =
        digestLines[0] === UNTRUSTED_BOARD_CONTENT_HEADER
          ? [digestLines[0], `Board title: ${safeTitle}`, ...digestLines.slice(1)].join('\n')
          : `${UNTRUSTED_BOARD_CONTENT_HEADER}\nBoard title: ${safeTitle}\n${neutralizeUntrustedDelimiters(result.digestResult.digestText)}\n${UNTRUSTED_BOARD_CONTENT_FOOTER}`;
      const additionalContext = capBoundedDigest(
        `${header}\n${wrappedDigest}`,
        HOOK_DIGEST_MAX_CHARS,
      );
      const output = formatHookOutput(rawHarness, rawEvent, additionalContext);
      if (output && !deadlineTriggered) {
        const delivered = await writeHookPayload(output);
        if (delivered && result.pendingAck) {
          const ackWait = Math.max(50, Math.min(HOOK_LOCK_WAIT_MS, deadlineAt - Date.now()));
          await store.commitHookDelivery(result.pendingAck, { maxWaitMs: ackWait });
        }
      }
      return;
    }

    if (eventAction === 'end') {
      await store.markHookSessionIdle({
        externalRef,
        harness: rawHarness,
        maxWaitMs: remainingForLock,
        onCorruptSession,
      });
      return;
    }
  } catch (err) {
    await appendHookLog(
      resolvedDeckDir,
      rawHarness,
      rawEvent,
      err instanceof Error ? `${err.name}: ${err.message}` : String(err),
    );
    if (options.profile && eventAction !== 'end' && !outputDelivered && !deadlineTriggered) {
      // Fail open, but make unavailable context explicit. No cursor acknowledgment.
      const message = '[ContextDeck] Current context is unavailable. This session may be stale; delivery will retry at the next supported hook.';
      const output = JSON.parse(formatHookOutput(rawHarness, rawEvent, message));
      if (rawHarness !== 'cursor') output.systemMessage = message;
      await writeHookPayload(JSON.stringify(output));
    }
  } finally {
    clearTimeout(softTimer);
    if (killTimer && !stdoutWritePending) {
      clearTimeout(killTimer);
    }
  }
}
