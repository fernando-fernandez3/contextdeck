import { runnerCapability, assertRunnerCapability } from './runner-capabilities.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  ConflictError,
  ContextDeckStore,
  SecurityError,
  defaultExtraBinaryPaths,
  executeSupervisedCommand,
  verifyNativeExecutable,
  runNativeEphemeral,
  generateContextPack,
  isValidNativeSessionId,
  normalizeHarnessName,
  parseSessionExternalRef,
  resolveAbsoluteExecutable,
  resolveTrustedProjectRoot,
  resolveTrustedRunnerConfig,
  type Annotation,
  type BoardSnapshot,
  type RunnerHarnessId,
  type RunnerMode,
  type RunnerEntryConfig,
} from '@contextdeck/core';
import { verifyLocalSessionBelongsToProject } from './session-discovery.js';

export type { RunnerHarnessId, RunnerMode };

export interface LocalRunnerInfo {
  modes?: RunnerEntryConfig['modes'];
  native?: RunnerEntryConfig['native'];
  harness: RunnerHarnessId;
  cli: string;
  binaryPath: string;
  label: string;
  allowLocalExecution?: boolean;
  allowQuestion: boolean;
  allowBackfill: boolean;
  allowSessionSync: boolean;
  allowChangeRequest: boolean;
  allowReadOnlyInPlanMode?: boolean;
  allowDangerousPermissions: boolean;
  timeoutSec?: number;
}

export interface DetectedRunnersResult {
  trusted: boolean;
  enabled: boolean;
  available: LocalRunnerInfo[];
  defaultHarness?: RunnerHarnessId;
  reason: string;
}

const RUNNER_METADATA: Record<RunnerHarnessId, { cli: string; label: string }> = {
  antigravity: { cli: 'agy', label: 'Antigravity (agy)' },
  'claude-code': { cli: 'claude', label: 'Claude Code (claude)' },
  codex: { cli: 'codex', label: 'Codex CLI (codex)' },
  grok: { cli: 'grok', label: 'Grok (execution unverified)' },
};

const HARNESS_ORDER: RunnerHarnessId[] = ['antigravity', 'claude-code', 'codex', 'grok'];

/**
 * Build a sanitized PATH containing only absolute directories (P2 #12).
 */
export function buildSafeAbsolutePathEnv(
  env: NodeJS.ProcessEnv = process.env,
  homeDir?: string,
): string {
  const candidates = (env.PATH ?? '').split(path.delimiter);
  const seen = new Set<string>();
  const safe: string[] = [];
  for (const dir of candidates) {
    const trimmed = dir.trim();
    if (!trimmed || !path.isAbsolute(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    safe.push(trimmed);
  }
  return safe.join(path.delimiter);
}

/**
 * Resolve ONLY explicitly configured & SHA-256-trusted user-local runners (P1 #1, P2 #12).
 * Fails closed when `~/.contextdeck/runners.yaml` is missing, disabled, or untrusted.
 */
export async function detectLocalRunners(options: {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  resolveExecutable?: typeof resolveAbsoluteExecutable;
} = {}): Promise<DetectedRunnersResult> {
  const trustState = await resolveTrustedRunnerConfig(options);
  if (!trustState.trusted || !trustState.enabled) {
    return {
      trusted: false,
      enabled: false,
      available: [],
      reason: trustState.reason,
    };
  }

  const resolveExecutable = options.resolveExecutable ?? resolveAbsoluteExecutable;
  const cfg = trustState.loaded.config;
  const effectiveHome = options.homeDir ?? options.env?.HOME ?? os.homedir();
  const found: LocalRunnerInfo[] = [];

  for (const harness of HARNESS_ORDER) {
    const entry = cfg.runners[harness];
    if (!entry || !entry.enabled) continue;
    const meta = RUNNER_METADATA[harness];
    const binaryPath = entry.binary
      ? resolveExecutable(entry.binary, { env: options.env })
      : resolveExecutable(meta.cli, {
          extraPaths: defaultExtraBinaryPaths(harness, effectiveHome),
          env: options.env,
        });
    if (!binaryPath) continue;
    const nativeSupported = harness === 'codex' && Boolean(entry.native) && await verifyNativeExecutable(binaryPath).then(() => true, () => false);
    const capOpts = { allowLocalExecution: cfg.allowLocalExecution };
    const capAllowed = runnerCapability(harness, capOpts).execution;
    found.push({
      harness,
      ...(nativeSupported ? { native: entry.native } : {}),
      modes: entry.modes,
      cli: meta.cli,
      binaryPath,
      label: meta.label,
      allowLocalExecution: cfg.allowLocalExecution,
      allowQuestion: entry.allowQuestion && (nativeSupported || capAllowed),
      allowBackfill: entry.allowBackfill && (nativeSupported || capAllowed),
      allowSessionSync: entry.allowSessionSync && capAllowed,
      allowChangeRequest: entry.allowChangeRequest && capAllowed,
      allowReadOnlyInPlanMode: entry.allowReadOnlyInPlanMode,
      allowDangerousPermissions: entry.allowDangerousPermissions,
      timeoutSec: entry.timeoutSec,
    });
  }

  if (found.length === 0) {
    return {
      trusted: true,
      enabled: true,
      available: [],
      defaultHarness: cfg.defaultHarness,
      reason: 'Trusted runner config has no enabled executable CLIs.',
    };
  }

  return {
    trusted: true,
    enabled: true,
    available: found,
    defaultHarness: cfg.defaultHarness,
    reason: found.some(r => r.native)
      ? 'Pinned native transport configured; effective policy is verified before each fresh question/backfill.'
      : found.some(r => runnerCapability(r.harness, { allowLocalExecution: r.allowLocalExecution }).execution)
        ? `Trusted local runner ready (${found.find(r => runnerCapability(r.harness, { allowLocalExecution: r.allowLocalExecution }).execution)?.label ?? found[0].label})`
        : runnerCapability(found[0].harness, { allowLocalExecution: found[0].allowLocalExecution }).reason,
  };
}

function isReadOnlyRunnerMode(mode: RunnerMode): boolean {
  return mode === 'question' || mode === 'backfill' || mode === 'session_sync';
}

function isModeAllowed(runner: LocalRunnerInfo, mode: RunnerMode): boolean {
  if (runner.harness === 'codex' && runner.native) return Boolean(runner.modes?.[mode]?.reasoning) && (mode === 'question' ? runner.allowQuestion : mode === 'backfill' ? runner.allowBackfill : false);
  if (!runnerCapability(runner.harness, { allowLocalExecution: runner.allowLocalExecution }).execution) return false;
  if (runner.harness === 'grok' || !runner.modes?.[mode]) return false;
  // P1 #2: Antigravity (`agy --mode plan --sandbox`) cannot guarantee tool-disabled/read-only
  // isolation (MCP tools and RW sandbox mounts may remain accessible). Disabled for read-only
  // server operations regardless of legacy configuration opt-ins.
  if (
    runner.harness === 'antigravity' &&
    isReadOnlyRunnerMode(mode)
  ) {
    return false;
  }
  switch (mode) {
    case 'question':
      return runner.allowQuestion;
    case 'backfill':
      return runner.allowBackfill;
    case 'session_sync':
      return runner.allowSessionSync;
    case 'change_request':
      return runner.allowChangeRequest;
  }
}

export async function resolveAutoRunner(
  snapshot: BoardSnapshot,
  options: {
    preferredHarness?: string | null;
    targetSessionId?: string | null;
    mode?: RunnerMode;
    requireExactHarness?: boolean;
    env?: NodeJS.ProcessEnv;
    homeDir?: string;
  } = {},
): Promise<{
  trusted: boolean;
  enabled: boolean;
  runner: LocalRunnerInfo | null;
  reason: string;
  sessionNativeId?: string;
}> {
  const mode = options.mode ?? 'question';
  const detected = await detectLocalRunners({ env: options.env, homeDir: options.homeDir });
  if (!detected.trusted || !detected.enabled) {
    return {
      trusted: false,
      enabled: false,
      runner: null,
      reason: detected.reason,
    };
  }

  const eligible = detected.available.filter((r) => isModeAllowed(r, mode));
  const byHarness = new Map(eligible.map((r) => [r.harness, r]));
  const availableByHarness = new Map(detected.available.map((r) => [r.harness, r]));

  const unavailableReasonForHarness = (requested: string, norm?: RunnerHarnessId): string => {
    const avail = norm ? availableByHarness.get(norm) : undefined;
    if (
      norm === 'antigravity' &&
      avail &&
      isReadOnlyRunnerMode(mode)
    ) {
      return `Antigravity (agy) is disabled for read-only mode "${mode}" because plan mode cannot enforce read-only isolation, including MCP tools.`;
    }
    return `Requested runner "${requested}" is not enabled/available for mode "${mode}" in ~/.contextdeck/runners.yaml.`;
  };

  // P2 #2: When targetSessionId is explicitly requested, fail closed if it does not exist.
  const explicitTargetSessionId = options.targetSessionId?.trim() || null;
  const explicitTargetSession = explicitTargetSessionId
    ? snapshot.sessions.find((s) => s.id === explicitTargetSessionId) ?? null
    : null;
  if (explicitTargetSessionId && !explicitTargetSession) {
    return {
      trusted: true,
      enabled: true,
      runner: null,
      reason: `Requested target session "${explicitTargetSessionId}" was not found on board "${snapshot.config.slug}".`,
    };
  }

  const targetSession =
    explicitTargetSession ??
    snapshot.sessions.find((s) => s.status === 'active') ??
    snapshot.sessions[0] ??
    null;

  const extractMatchedNativeId = (harness: RunnerHarnessId): string | undefined => {
    if (!targetSession?.externalRef) return undefined;
    const normSessionHarness = normalizeHarnessName(targetSession.harness);
    if (normSessionHarness && normSessionHarness !== harness) return undefined;
    const parsed = parseSessionExternalRef(targetSession.externalRef, targetSession.harness);
    if (!parsed || parsed.harness !== harness) return undefined;
    if (!isValidNativeSessionId(harness, parsed.nativeId)) return undefined;
    return parsed.nativeId;
  };

  if (mode === 'change_request' && explicitTargetSession) {
    const harness = normalizeHarnessName(explicitTargetSession.harness) as RunnerHarnessId | undefined;
    if (!harness || !extractMatchedNativeId(harness)) {
      return {
        trusted: true,
        enabled: true,
        runner: null,
        reason: `Explicitly selected target session "${explicitTargetSession.id}" has no valid harness-consistent native externalRef. Link a local native session from the bound project, or clear the target selection to start a new thread.`,
      };
    }
  }

  // P2 #2: Explicit non-`auto` runner selection NEVER silently falls back to another provider.
  if (options.preferredHarness && options.preferredHarness !== 'auto') {
    const normPreferred = normalizeHarnessName(options.preferredHarness) as
      | RunnerHarnessId
      | undefined;
    if (explicitTargetSession) {
      const explicitSessHarness = normalizeHarnessName(explicitTargetSession.harness);
      if (explicitSessHarness && normPreferred && explicitSessHarness !== normPreferred) {
        return {
          trusted: true,
          enabled: true,
          runner: null,
          reason: `Target session "${explicitTargetSession.id}" belongs to harness "${explicitSessHarness}", which disagrees with requested runner "${options.preferredHarness}".`,
        };
      }
    }
    const exact = normPreferred ? byHarness.get(normPreferred) : undefined;
    if (!exact) {
      return {
        trusted: true,
        enabled: true,
        runner: null,
        reason: unavailableReasonForHarness(options.preferredHarness, normPreferred),
      };
    }
    return {
      trusted: true,
      enabled: true,
      runner: exact,
      reason: `Explicitly selected ${exact.label}`,
      sessionNativeId: extractMatchedNativeId(exact.harness),
    };
  }

  // P2 #2: Explicit target session under `auto` MUST resolve to that session's harness (never silently switch providers).
  if (explicitTargetSession) {
    const sessHarness = normalizeHarnessName(explicitTargetSession.harness) as
      | RunnerHarnessId
      | undefined;
    const matched = sessHarness ? byHarness.get(sessHarness) : undefined;
    if (!matched) {
      return {
        trusted: true,
        enabled: true,
        runner: null,
        reason: unavailableReasonForHarness(explicitTargetSession.harness || 'unknown', sessHarness),
      };
    }
    return {
      trusted: true,
      enabled: true,
      runner: matched,
      reason: `Matched requested session "${explicitTargetSession.title}" (${matched.harness})`,
      sessionNativeId: extractMatchedNativeId(matched.harness),
    };
  }

  if (eligible.length === 0) {
    const agyBlocked =
      isReadOnlyRunnerMode(mode) &&
      availableByHarness.has('antigravity');
    return {
      trusted: true,
      enabled: true,
      runner: null,
      reason: agyBlocked
        ? unavailableReasonForHarness('antigravity', 'antigravity')
        : `No trusted local runner permits mode "${mode}" in ~/.contextdeck/runners.yaml.`,
    };
  }

  // Fallback selection is reserved strictly for `auto` without an explicit targetSessionId.
  if (targetSession) {
    const sessHarness = normalizeHarnessName(targetSession.harness) as RunnerHarnessId | undefined;
    const matched = sessHarness ? byHarness.get(sessHarness) : undefined;
    if (matched) {
      return {
        trusted: true,
        enabled: true,
        runner: matched,
        reason: `Matched session "${targetSession.title}" (${matched.harness})`,
        sessionNativeId: extractMatchedNativeId(matched.harness),
      };
    }
  }

  if (detected.defaultHarness) {
    const preferredDefault = byHarness.get(detected.defaultHarness);
    if (preferredDefault) {
      return {
        trusted: true,
        enabled: true,
        runner: preferredDefault,
        reason: `Default trusted CLI (${preferredDefault.label})`,
      };
    }
  }

  const fallback = eligible[0];
  return {
    trusted: true,
    enabled: true,
    runner: fallback,
    reason: `Trusted CLI (${fallback.label})`,
  };
}

/**
 * Construct safe mode-specific CLI arguments (P1 #1, P1 #2, P2 #4, P2 #11):
 * - Prompts are delivered over stdin (never embedded in CLI argv) to avoid OS ARG_MAX limits
 *   and prevent sensitive board text from appearing in process listings.
 * - Read-only modes (`question`, `backfill`, `session_sync`) enforce strict native read-only /
 *   tool-disabled flags for Claude Code (`--tools ""`) and Codex (`-s read-only`), and reject
 *   Antigravity unconditionally until an enforceable no-write policy exists.
 * - `change_request` defaults to safe non-permission-skipping flags; `--dangerously-skip-permissions` /
 *   `--dangerously-bypass-approvals-and-sandbox` is included ONLY when `allowDangerousPermissions: true`
 *   is set in SHA-256-trusted `runners.yaml`.
 */
export function buildRunnerArgs(runner: LocalRunnerInfo, mode: RunnerMode, prompt?: string, nativeSessionId?: string): string[] {
  if (runner.harness === 'grok') throw new SecurityError('Grok execution is disabled until installed binary and OS sandbox enforcement are verified. Use MCP or portable context transfer.');
  const args = buildBaseRunnerArgs(runner, mode, prompt, nativeSessionId);
  const settings = runner.modes?.[mode];
  if (!settings) return args; // inspection compatibility; execution below requires explicit settings
  if (runner.harness === 'antigravity') throw new SecurityError('Antigravity model selection has no verified command contract.');
  const modelArgs = ['--model', settings.model];
  if (settings.reasoning) {
    if (runner.harness === 'codex') {
      modelArgs.push('-c', `model_reasoning_effort="${settings.reasoning}"`);
    } else if (runner.harness === 'claude-code') {
      const claudeEffort = settings.reasoning === 'xhigh' ? 'high' : settings.reasoning;
      modelArgs.push('--effort', claudeEffort);
    } else {
      throw new SecurityError(`${runner.harness} reasoning configuration requires a verified installed flag contract.`);
    }
  }
  const stdinIndex = args.lastIndexOf('-');
  if (stdinIndex >= 0) args.splice(stdinIndex, 0, ...modelArgs); else args.push(...modelArgs);
  return args;
}

function buildBaseRunnerArgs(
  runner: LocalRunnerInfo,
  mode: RunnerMode,
  _prompt?: string,
  nativeSessionId?: string,
): string[] {
  const safeResumeId =
    nativeSessionId && isValidNativeSessionId(runner.harness, nativeSessionId)
      ? nativeSessionId
      : undefined;

  if (isReadOnlyRunnerMode(mode)) {
    if (runner.harness === 'antigravity') {
      throw new SecurityError(`Antigravity (agy) is disabled for read-only mode "${mode}" because plan mode cannot enforce read-only isolation, including MCP tools.`);
    }
    if (runner.harness === 'claude-code') {
      // P1 #1 / Round 2 P1 #1: Disable built-in tools, code-running tools, MCP servers, user/project/local settings,
      // slash commands, hooks, plugins, and skills in read-only modes; prompt arrives via stdin.
      const base = [
        '--safe-mode',
        '--restricted',
        '--strict-mcp-config',
        '--setting-sources',
        '',
        '--disable-slash-commands',
        '--tools',
        '',
        '-p',
      ];
      return mode === 'session_sync' && safeResumeId
        ? ['--resume', safeResumeId, ...base]
        : base;
    }
    // Legacy fixture-only argv, behind the closed general capability gate. Empty
    // MCP maps do not remove inherited tables. Production uses native-runner.ts.
    if (mode === 'session_sync' && safeResumeId) {
      return [
        'exec',
        'resume',
        '--ignore-user-config',
        '--ignore-rules',
        '--disable',
        'hooks',
        '-c',
        'sandbox_mode="read-only"',
        '-c',
        'mcp_servers={}',
        safeResumeId,
        '-',
      ];
    }
    return [
      'exec',
      '-s',
      'read-only',
      '--ephemeral',
      '--skip-git-repo-check',
      '--ignore-user-config',
      '--ignore-rules',
      '--disable',
      'hooks',
      '-c',
      'mcp_servers={}',
      '-',
    ];
  }

  // change_request (prompt delivered via stdin)
  if (runner.harness === 'antigravity') {
    const base = runner.allowDangerousPermissions
      ? ['-p', '--dangerously-skip-permissions']
      : ['--mode', 'plan', '--sandbox', '-p'];
    return safeResumeId ? ['--resume', safeResumeId, ...base] : base;
  }
  if (runner.harness === 'claude-code') {
    const base = runner.allowDangerousPermissions
      ? ['-p', '--dangerously-skip-permissions']
      : ['-p'];
    return safeResumeId ? ['--resume', safeResumeId, ...base] : base;
  }
  // codex (compatible with codex-cli 0.172+: uses --dangerously-bypass-approvals-and-sandbox, reads prompt from stdin `-`)
  if (safeResumeId) {
    return runner.allowDangerousPermissions
      ? ['exec', 'resume', '--dangerously-bypass-approvals-and-sandbox', safeResumeId, '-']
      : ['exec', 'resume', safeResumeId, '-'];
  }
  return runner.allowDangerousPermissions
    ? ['exec', '--dangerously-bypass-approvals-and-sandbox', '-']
    : ['exec', '-s', 'workspace-write', '-'];
}

/**
 * Only retry without `--resume` when failure occurred strictly BEFORE work began due to a
 * positively identified unknown/invalid session error (P1 #7).
 */
export function isPreWorkResumeFailure(stderr: string): boolean {
  return /\b(session|conversation|thread)\b.{0,40}\b(not found|does not exist|unknown|invalid|expired)\b|\bno such (session|conversation|thread)\b|\binvalid resume\b/i.test(
    stderr,
  );
}

export function cleanCliOutput(raw: string): string {
  return raw.replace(/\u001b\[[0-9;]*[a-zA-Z]/g, '').trim();
}

export async function runTrustedRunnerCommand(params: {
  runner: LocalRunnerInfo;
  mode: RunnerMode;
  prompt: string;
  cwd: string;
  timeoutMs: number;
  nativeSessionId?: string;
  signal?: AbortSignal;
  onSpawn?: (pid: number) => void;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}): Promise<{
  ok: boolean;
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  aborted: boolean;
  terminated: boolean;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
}> {
  if (params.runner.harness === 'codex' && params.runner.native) {
    if (!['question', 'backfill'].includes(params.mode) || params.nativeSessionId) throw new SecurityError('Enrolled native runner supports only fresh question/backfill. Resume and mutation modes remain disabled.');
    const settings = params.runner.modes?.[params.mode];
    if (!settings?.model || !settings.reasoning) throw new SecurityError('Configure explicit per-mode model and reasoning for the native runner.');
    if (!isModeAllowed(params.runner, params.mode)) throw new SecurityError('This native runner mode is not authorized by trusted configuration.');
    return runNativeEphemeral({ env: params.env, binary: params.runner.binaryPath, ...params.runner.native, model: settings.model, reasoning: settings.reasoning, mode: params.mode as 'question' | 'backfill', prompt: params.prompt, timeoutMs: params.timeoutMs, signal: params.signal, onSpawn: params.onSpawn });
  }
  assertRunnerCapability(params.runner.harness, {
    allowLocalExecution: params.runner.allowLocalExecution,
  });
  const isReadOnlyMode = isReadOnlyRunnerMode(params.mode);
  const args = buildRunnerArgs(params.runner, params.mode, params.prompt, params.nativeSessionId);
  if (!params.runner.modes?.[params.mode]) throw new SecurityError(`Configure an explicit model for ${params.mode} in trusted runners.yaml.`);
  const suppliedEnv = params.env ?? process.env;
  const home = params.homeDir ?? suppliedEnv.HOME ?? os.homedir();
  const effectiveEnv: NodeJS.ProcessEnv = {
    HOME: home, PATH: buildSafeAbsolutePathEnv(suppliedEnv, home),
    CODEX_HOME: suppliedEnv.CODEX_HOME ?? path.join(home, '.codex'),
    CLAUDE_CONFIG_DIR: suppliedEnv.CLAUDE_CONFIG_DIR ?? path.join(home, '.claude'),
    CONTEXTDECK_READONLY_RUNNER: isReadOnlyMode ? '1' : '0',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  };
  if (params.runner.harness === 'codex') {
    const version = await executeSupervisedCommand({ argv: [params.runner.binaryPath, '--version'], cwd: home, env: effectiveEnv, timeoutMs: 5000, maxCaptureBytes: 1000 });
    const verMatch = version.stdout.match(/\bcodex-cli (\d+)\.(\d+)\.(\d+)\b/);
    const supportedCodex = Boolean(
      version.ok &&
        verMatch &&
        (Number(verMatch[1]) > 0 || (Number(verMatch[1]) === 0 && Number(verMatch[2]) >= 164)),
    );
    if (!supportedCodex) {
      throw new SecurityError('This installed Codex version has not passed the runner compatibility gate. Expected codex-cli >= 0.164.0.');
    }
  }

  // Round 3 P1 (R2 P1 #1): For Claude Code non-resume read-only runs (`question`, `backfill`),
  // tools are disabled (`--tools ""`) and full board context is passed in the prompt, so run
  // inside an empty scratch directory rather than `projectRoot` so even org-managed hooks
  // cannot mutate files relative to the repository cwd.
  let runCwd = params.cwd;
  let scratchCwd: string | null = null;
  if (
    params.runner.harness === 'claude-code' &&
    (params.mode === 'question' || params.mode === 'backfill')
  ) {
    scratchCwd = await fs.mkdtemp(path.join(os.tmpdir(), 'contextdeck-ro-'));
    runCwd = scratchCwd;
  }

  try {
    // P1 #7 & P1 #13: Never auto-retry a failed resumed run (prevents double execution of side-effecting turns).
    // P2 #4: Deliver prompt over stdin instead of giant CLI argv.
    const res = await executeSupervisedCommand({
      argv: [params.runner.binaryPath, ...args],
      cwd: runCwd,
      env: effectiveEnv,
      timeoutMs: params.timeoutMs,
      maxCaptureBytes: 256 * 1024,
      signal: params.signal,
      stdin: params.prompt,
      onSpawn: params.onSpawn,
    });

    return {
      ok: res.ok,
      code: res.code,
      signal: res.signal,
      timedOut: res.timedOut,
      aborted: res.aborted,
      terminated: res.terminated,
      stdout: res.stdout,
      stderr: res.stderr,
      stdoutTruncated: res.stdoutTruncated,
      stderrTruncated: res.stderrTruncated,
    };
  } finally {
    if (scratchCwd) {
      await fs.rm(scratchCwd, { recursive: true, force: true }).catch(() => {});
    }
  }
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
      '## User Question',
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

export async function dispatchAnnotationToLocalRunner(options: {
  store: ContextDeckStore;
  boardSlug: string;
  annotationId: string;
  dispatchId?: string;
  preferredHarness?: string;
  signal?: AbortSignal;
  broadcast: (type: string, slug?: string | null) => void;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}): Promise<void> {
  const { store, boardSlug, annotationId, preferredHarness, signal, broadcast, env, homeDir } = options;
  let activeDispatchId = options.dispatchId;

  const completeSafe = async (payload: {
    status: 'answered' | 'resolved' | 'error';
    response?: string;
    error?: string | null;
    runnerHarness?: string;
    savedToMastery?: boolean;
    processConfirmedStopped?: boolean;
  }, actor?: { type: 'agent' | 'system'; harness?: string; label?: string }) => {
    if (!activeDispatchId) return;
    try {
      await store.completeAnnotationDispatch(
        boardSlug,
        annotationId,
        { dispatchId: activeDispatchId, ...payload },
        actor ?? { type: 'system', label: 'runner-dispatch' },
      );
    } catch (err) {
      if (err instanceof ConflictError) {
        // Another claimant took ownership; ignore stale completion (P2 #13).
        return;
      }
      throw err;
    }
  };

  try {
    const snapshot = await store.getSnapshot(boardSlug);
    const ann = snapshot.annotations.find((a) => a.id === annotationId);
    if (!ann || ann.kind === 'note') return;

    const mode: RunnerMode = ann.kind === 'question' ? 'question' : 'change_request';
    const resolved = await resolveAutoRunner(snapshot, {
      preferredHarness: preferredHarness ?? ann.runnerHarness,
      targetSessionId: ann.targetSessionId,
      mode,
      env,
      homeDir,
    });

    if (!activeDispatchId) {
      const claim = await store.claimAnnotationDispatch(boardSlug, annotationId, {
        runnerHarness: resolved.runner?.harness ?? preferredHarness ?? ann.runnerHarness,
      });
      if (!claim.claimed) {
        // Duplicate dispatch while already running or already completed — do not spawn a second process (P2 #13).
        return;
      }
      activeDispatchId = claim.dispatchId;
      broadcast('board.changed', boardSlug);
    }

    if (!resolved.runner) {
      await completeSafe({
        status: 'error',
        error: resolved.reason,
      });
      broadcast('board.changed', boardSlug);
      return;
    }

    // P1 #1: Require an explicit workspace-scoped local binding before running host CLIs.
    const trustedRoot = await resolveTrustedProjectRoot({
      deckDir: store.deckDir,
      workspaceProjectRoot: store.projectRoot,
      boardSlug,
      boardProjectPath: snapshot.config.projectPath,
      requireBinding: true,
      env,
      homeDir,
    });

    const cwd = trustedRoot.projectRoot;
    const prompt = buildPrompt(snapshot, cwd, ann);
    const defaultTimeoutMs = ann.kind === 'question' ? 120_000 : 300_000;
    const timeoutMs = resolved.runner.timeoutSec ? resolved.runner.timeoutSec * 1000 : defaultTimeoutMs;
    // Round 2 P1 #7 / Round 3 P1 / P2 #2: Only resume a native thread on change_request if positively
    // verified under the bound project root using the same env/homeDir profile as CLI execution.
    // Explicit targets already require a valid native reference in resolveAutoRunner; they must
    // also be verified on disk here before any provider call.
    let nativeResumeId: string | undefined;
    if (ann.kind === 'change_request' && resolved.sessionNativeId) {
      const belongs = await verifyLocalSessionBelongsToProject({
        harness: resolved.runner.harness,
        nativeId: resolved.sessionNativeId,
        projectRoot: cwd,
        env,
        homeDir,
      }).catch(() => false);
      if (belongs) {
        nativeResumeId = resolved.sessionNativeId;
      } else if (ann.targetSessionId) {
        await completeSafe({
          status: 'error',
          runnerHarness: resolved.runner.harness,
          error: `Explicitly selected target session "${ann.targetSessionId}" (${resolved.runner.harness}:${resolved.sessionNativeId}) could not be verified under bound project "${cwd}"; refusing to fall back to a new thread. Link a local session from this project, or clear the target selection to start a new thread.`,
        });
        broadcast('board.changed', boardSlug);
        return;
      }
    }

    // Round 3 P0 + R2 P1 #4: Record user-private spawning state BEFORE spawn(), then synchronously
    // persist the spawned runner PID + OS start timestamp inside `onSpawn` in the exact spawn tick.
    if (activeDispatchId) {
      store.recordLocalDispatchSpawningSync(activeDispatchId, {
        boardSlug,
        annotationId,
        timeoutMs,
      });
    }

    const result = await runTrustedRunnerCommand({
      runner: resolved.runner,
      mode,
      prompt,
      cwd,
      timeoutMs,
      nativeSessionId: nativeResumeId,
      signal,
      onSpawn: (pid) => {
        if (!activeDispatchId) return;
        store.recordLocalDispatchRunnerSync(activeDispatchId, pid);
      },
      env,
      homeDir,
    });

    const MAX_ANNOTATION_RESPONSE_CHARS = 190_000;
    const MAX_ANNOTATION_ERROR_CHARS = 3_900;
    const rawOutput = cleanCliOutput(result.stdout);
    const output =
      rawOutput.length > MAX_ANNOTATION_RESPONSE_CHARS
        ? `${rawOutput.slice(0, MAX_ANNOTATION_RESPONSE_CHARS)}\n\n[output truncated]`
        : rawOutput;
    const errOut = cleanCliOutput(result.stderr);

    if (result.ok && output) {
      await completeSafe(
        {
          status: ann.kind === 'question' ? 'answered' : 'resolved',
          response: output,
          runnerHarness: resolved.runner.harness,
          savedToMastery: ann.kind === 'question' ? true : ann.savedToMastery,
          error: null,
          processConfirmedStopped: true,
        },
        { type: 'agent', harness: resolved.runner.harness, label: resolved.runner.cli },
      );
    } else {
      const rawFailReason = result.aborted
        ? result.terminated
          ? 'Runner interrupted by server shutdown'
          : 'Runner interrupted by server shutdown; process group termination was not confirmed'
        : result.timedOut
          ? result.terminated
            ? `Runner timed out after ${Math.round(timeoutMs / 1000)}s`
            : `Runner timed out after ${Math.round(timeoutMs / 1000)}s and process group termination was not confirmed`
          : result.signal
            ? `Runner terminated by signal ${result.signal}`
            : errOut || `Runner exited with code ${result.code ?? 'unknown'}`;
      const failReason =
        rawFailReason.length > MAX_ANNOTATION_ERROR_CHARS
          ? `${rawFailReason.slice(0, MAX_ANNOTATION_ERROR_CHARS)}...`
          : rawFailReason;
      await completeSafe({
        status: 'error',
        response: output,
        runnerHarness: resolved.runner.harness,
        error: failReason,
        processConfirmedStopped: result.terminated,
      });
    }

    broadcast('board.changed', boardSlug);
  } catch (err) {
    await completeSafe({
      status: 'error',
      error: err instanceof Error ? err.message : String(err),
    }).catch(() => {});
    broadcast('board.changed', boardSlug);
  }
}
