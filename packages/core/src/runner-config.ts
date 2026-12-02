import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import yaml from 'js-yaml';
import lockfile from 'proper-lockfile';
import { z } from 'zod';
import { CorruptDataError, NotFoundError, SecurityError, ValidationError } from './errors.js';
import { nowIso, validateBoardSlug } from './ids.js';
import { canonicalizePath } from './paths.js';
import { atomicWriteFile } from './txn.js';
import { resolveContextDeckHome } from './workspace.js';

export const RUNNER_CONFIG_FILENAME = 'runners.yaml';
export const RUNNER_TRUST_FILENAME = 'runners-trust.json';
export const BOARD_BINDINGS_FILENAME = 'bindings.yaml';

export const RunnerHarnessIdSchema = z.enum(['antigravity', 'claude-code', 'codex', 'grok']);
export type RunnerHarnessId = z.infer<typeof RunnerHarnessIdSchema>;

export const RunnerModeSchema = z.enum(['question', 'backfill', 'session_sync', 'change_request']);
export type RunnerMode = z.infer<typeof RunnerModeSchema>;

export const RunnerModelSettingsSchema = z.object({
  model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/),
  reasoning: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional(),
}).strict();
export const RunnerModesSchema = z.object({ question: RunnerModelSettingsSchema.optional(), backfill: RunnerModelSettingsSchema.optional(), session_sync: RunnerModelSettingsSchema.optional(), change_request: RunnerModelSettingsSchema.optional() }).strict();

export const RunnerEntrySchema = z
  .object({
    enabled: z.boolean().default(true),
    modes: RunnerModesSchema.optional(),
    binary: z.string().min(1).max(1000).optional(),
    native: z.object({ scratchRoot: z.string().min(1), authFile: z.string().min(1) }).strict().optional(),
    allowQuestion: z.boolean().default(true),
    allowBackfill: z.boolean().default(true),
    allowSessionSync: z.boolean().default(true),
    allowChangeRequest: z.boolean().default(false),
    /**
     * Legacy compatibility only. This flag never authorizes Antigravity read-only operations.
     */
    allowReadOnlyInPlanMode: z.boolean().default(false),
    /**
     * Explicit opt-in for permission-skipping flags during `change_request` ONLY.
     * Read-only modes (`question`, `backfill`, `session_sync`) NEVER skip permissions.
     */
    allowDangerousPermissions: z.boolean().default(false),
    timeoutSec: z.number().int().min(5).max(1800).optional(),
  })
  .strict();

export type RunnerEntryConfig = z.infer<typeof RunnerEntrySchema>;

export const RunnerConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    allowLocalExecution: z.boolean().default(false),
    defaultHarness: RunnerHarnessIdSchema.optional(),
    runners: z
      .object({
        antigravity: RunnerEntrySchema.optional(),
        'claude-code': RunnerEntrySchema.optional(),
        codex: RunnerEntrySchema.optional(),
        grok: RunnerEntrySchema.optional(),
      })
      .strict()
      .default({}),
  })
  .strict();

export type RunnerConfig = z.infer<typeof RunnerConfigSchema>;

const RunnerTrustSchema = z
  .object({
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    trustedAt: z.string().min(1),
    configPath: z.string().min(1),
  })
  .strict();

export interface LoadedRunnerConfig {
  configPath: string;
  trustPath: string;
  sha256: string;
  config: RunnerConfig;
}

export const BoardBindingsSchema = z
  .object({
    boards: z.record(z.string().min(1), z.string().min(1)).default({}),
    workspaces: z
      .record(z.string().min(1), z.record(z.string().min(1), z.string().min(1)))
      .default({}),
  })
  .strict();

export type BoardBindingsConfig = z.infer<typeof BoardBindingsSchema>;

export function resolveRunnerConfigPaths(options: {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
} = {}): { homeDir: string; configPath: string; trustPath: string; bindingsPath: string } {
  const home = resolveContextDeckHome(options);
  return {
    homeDir: home,
    configPath: path.join(home, RUNNER_CONFIG_FILENAME),
    trustPath: path.join(home, RUNNER_TRUST_FILENAME),
    bindingsPath: path.join(home, BOARD_BINDINGS_FILENAME),
  };
}

/**
 * Load and validate user-local `~/.contextdeck/runners.yaml`.
 * Never reads runner configuration from a repository directory.
 */
export async function loadRunnerConfig(options: {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
} = {}): Promise<LoadedRunnerConfig> {
  const { configPath, trustPath } = resolveRunnerConfigPaths(options);
  let raw: string;
  try {
    raw = await fs.readFile(configPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new NotFoundError(
        `User-local runner config not found at "${configPath}". Create ~/.contextdeck/runners.yaml and run \`cdeck runner trust\` to enable local CLI runners.`,
      );
    }
    throw err;
  }

  let loaded: unknown;
  try {
    loaded = yaml.load(raw);
  } catch (err) {
    throw new CorruptDataError(
      `Invalid YAML in "${configPath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const parsed = RunnerConfigSchema.safeParse(loaded);
  if (!parsed.success) {
    const msg = parsed.error.issues
      .map((i) => `${i.path.join('.') || 'runners.yaml'}: ${i.message}`)
      .join('; ');
    throw new CorruptDataError(`Invalid runner config "${configPath}": ${msg}`);
  }

  const sha256 = crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
  return {
    configPath,
    trustPath,
    sha256,
    config: parsed.data,
  };
}

export async function trustRunnerConfig(options: {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
} = {}): Promise<{
  configPath: string;
  trustPath: string;
  sha256: string;
  enabled: boolean;
  runners: string[];
}> {
  const loaded = await loadRunnerConfig(options);
  await fs.mkdir(path.dirname(loaded.trustPath), { recursive: true, mode: 0o700 });
  const trustPayload = {
    sha256: loaded.sha256,
    trustedAt: nowIso(),
    configPath: loaded.configPath,
  };
  await atomicWriteFile(loaded.trustPath, `${JSON.stringify(trustPayload, null, 2)}\n`, 0o600);
  const runners = Object.entries(loaded.config.runners)
    .filter(([, cfg]) => cfg && cfg.enabled)
    .map(([name]) => name);
  return {
    configPath: loaded.configPath,
    trustPath: loaded.trustPath,
    sha256: loaded.sha256,
    enabled: loaded.config.enabled,
    runners,
  };
}

export async function assertRunnerConfigTrusted(loaded: LoadedRunnerConfig): Promise<void> {
  let raw: string;
  try {
    raw = await fs.readFile(loaded.trustPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new SecurityError(
        `Runner config "${loaded.configPath}" has not been trusted yet. Review it and run \`cdeck runner trust\`.`,
      );
    }
    throw err;
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch {
    throw new SecurityError(
      `Runner trust record "${loaded.trustPath}" is corrupt. Review "${loaded.configPath}" and re-run \`cdeck runner trust\`.`,
    );
  }

  const trust = RunnerTrustSchema.safeParse(parsedJson);
  if (!trust.success || trust.data.sha256 !== loaded.sha256) {
    throw new SecurityError(
      `Runner config "${loaded.configPath}" changed since it was last trusted. Review it and re-run \`cdeck runner trust\`.`,
    );
  }
}

export async function resolveTrustedRunnerConfig(options: {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
} = {}): Promise<
  | { trusted: true; enabled: true; loaded: LoadedRunnerConfig }
  | { trusted: false; enabled: false; reason: string }
> {
  let loaded: LoadedRunnerConfig;
  try {
    loaded = await loadRunnerConfig(options);
  } catch (err) {
    return {
      trusted: false,
      enabled: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }

  try {
    await assertRunnerConfigTrusted(loaded);
  } catch (err) {
    return {
      trusted: false,
      enabled: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }

  if (!loaded.config.enabled) {
    return {
      trusted: false,
      enabled: false,
      reason: `Local runners are disabled in "${loaded.configPath}" (set enabled: true and run \`cdeck runner trust\`).`,
    };
  }

  return { trusted: true, enabled: true, loaded };
}

/**
 * Resolve an executable strictly to a canonical, absolute regular file with execute permission.
 * Discards relative PATH directories so changing subprocess cwd can never hijack the executable (P2 #12).
 */
export function resolveAbsoluteExecutable(
  cliOrPath: string,
  options: {
    extraPaths?: string[];
    env?: NodeJS.ProcessEnv;
  } = {},
): string | null {
  const checkCandidate = (rawPath: string): string | null => {
    if (!rawPath || !path.isAbsolute(rawPath)) return null;
    try {
      const realPath = fsSync.realpathSync(rawPath);
      if (!path.isAbsolute(realPath)) return null;
      const st = fsSync.statSync(realPath);
      if (!st.isFile()) return null;
      fsSync.accessSync(realPath, fsSync.constants.X_OK);
      return realPath;
    } catch {
      return null;
    }
  };

  if (path.isAbsolute(cliOrPath)) {
    return checkCandidate(cliOrPath);
  }

  // Reject relative path separators in bare executable names
  if (cliOrPath.includes('/') || cliOrPath.includes('\\')) {
    return null;
  }

  for (const p of options.extraPaths ?? []) {
    const resolved = checkCandidate(p);
    if (resolved) return resolved;
  }

  const rawPathEnv = (options.env ?? process.env).PATH ?? '';
  for (const dir of rawPathEnv.split(path.delimiter)) {
    const trimmed = dir.trim();
    if (!trimmed || !path.isAbsolute(trimmed)) continue;
    const resolved = checkCandidate(path.join(trimmed, cliOrPath));
    if (resolved) return resolved;
  }

  return null;
}

export function loadBoardBindingsSync(options: {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
} = {}): BoardBindingsConfig {
  const { bindingsPath } = resolveRunnerConfigPaths(options);
  let raw: string;
  try {
    raw = fsSync.readFileSync(bindingsPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { boards: {}, workspaces: {} };
    }
    throw err;
  }

  let loaded: unknown;
  try {
    loaded = yaml.load(raw);
  } catch (err) {
    throw new CorruptDataError(
      `Corrupt user bindings at "${bindingsPath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!loaded || typeof loaded !== 'object') {
    return { boards: {}, workspaces: {} };
  }
  const parsed = BoardBindingsSchema.safeParse(loaded);
  if (!parsed.success) {
    throw new CorruptDataError(`Invalid user bindings at "${bindingsPath}": ${parsed.error.message}`);
  }
  return parsed.data;
}

async function withBindingsLock<T>(
  homeDir: string,
  fn: (assertLockOwned: () => Promise<void>) => Promise<T>,
): Promise<T> {
  await fs.mkdir(homeDir, { recursive: true, mode: 0o700 });
  const sentinelPath = path.join(homeDir, '.bindings.lock.sentinel');
  try {
    const fh = await fs.open(sentinelPath, 'a', 0o600);
    await fh.close();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  }

  // Round 4 P1 (R2 P1 #9): Use `proper-lockfile` with active heartbeat renewal and compromised
  // callback instead of hand-rolled mtime lock removal so slow writers cannot lose lock ownership
  // or delete a newer writer's lock.
  let compromised = false;
  let release: (() => Promise<void>) | null = null;
  release = await lockfile.lock(sentinelPath, {
    realpath: false,
    stale: 15_000,
    update: 5_000,
    retries: { retries: 40, factor: 1.15, minTimeout: 25, maxTimeout: 250 },
    onCompromised: () => {
      compromised = true;
    },
  });

  const assertLockOwned = async (): Promise<void> => {
    if (compromised) {
      throw new ValidationError('Lost ownership of user bindings lock before commit; retry.');
    }
    const stillLocked = await lockfile.check(sentinelPath, { realpath: false }).catch(() => false);
    if (!stillLocked || compromised) {
      throw new ValidationError('Lost ownership of user bindings lock before commit; retry.');
    }
  };

  try {
    return await fn(assertLockOwned);
  } finally {
    if (release && !compromised) {
      await release().catch(() => {});
    }
  }
}

export async function saveBoardBinding(options: {
  boardSlug: string;
  projectPath: string;
  deckDir?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}): Promise<{ bindingsPath: string; boardSlug: string; projectRoot: string; workspaceKey?: string }> {
  const slug = validateBoardSlug(options.boardSlug);
  const absProject = path.resolve(options.projectPath);
  let realProject: string;
  try {
    realProject = await fs.realpath(absProject);
    const st = await fs.stat(realProject);
    if (!st.isDirectory()) {
      throw new ValidationError(`Binding target "${options.projectPath}" is not a directory.`);
    }
  } catch (err) {
    if (err instanceof ValidationError) throw err;
    throw new ValidationError(`Binding target "${options.projectPath}" does not exist or is unreadable.`);
  }

  const { homeDir, bindingsPath } = resolveRunnerConfigPaths(options);
  return withBindingsLock(homeDir, async (assertLockOwned) => {
    const current = loadBoardBindingsSync(options);
    let workspaceKey: string | undefined;

    if (options.deckDir) {
      workspaceKey = await canonicalizePath(options.deckDir);
      current.workspaces[workspaceKey] = {
        ...(current.workspaces[workspaceKey] ?? {}),
        [slug]: realProject,
      };
    } else {
      current.boards[slug] = realProject;
    }

    await fs.mkdir(path.dirname(bindingsPath), { recursive: true, mode: 0o700 });
    const serialized = yaml.dump(current, { lineWidth: 120, noRefs: true, sortKeys: false });
    await assertLockOwned();
    await atomicWriteFile(bindingsPath, serialized, 0o600);
    return { bindingsPath, boardSlug: slug, projectRoot: realProject, workspaceKey };
  });
}

export async function removeBoardBinding(options: {
  boardSlug: string;
  deckDir?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}): Promise<{ bindingsPath: string; removed: boolean }> {
  const slug = validateBoardSlug(options.boardSlug);
  const { homeDir, bindingsPath } = resolveRunnerConfigPaths(options);
  return withBindingsLock(homeDir, async (assertLockOwned) => {
    const current = loadBoardBindingsSync(options);
    let removed = false;

    if (options.deckDir) {
      // Round 3 P2: Workspace-scoped unbind removes ONLY that workspace's binding, never global trust!
      const workspaceKey = await canonicalizePath(options.deckDir);
      if (current.workspaces[workspaceKey] && slug in current.workspaces[workspaceKey]) {
        delete current.workspaces[workspaceKey][slug];
        if (Object.keys(current.workspaces[workspaceKey]).length === 0) {
          delete current.workspaces[workspaceKey];
        }
        removed = true;
      }
    } else if (slug in current.boards) {
      delete current.boards[slug];
      removed = true;
    }

    if (removed) {
      await fs.mkdir(path.dirname(bindingsPath), { recursive: true, mode: 0o700 });
      const serialized = yaml.dump(current, { lineWidth: 120, noRefs: true, sortKeys: false });
      await assertLockOwned();
      await atomicWriteFile(bindingsPath, serialized, 0o600);
    }
    return { bindingsPath, removed };
  });
}

export interface TrustedProjectResolution {
  projectRoot: string;
  source: 'binding' | 'workspace';
}

/**
 * Resolve the trusted project root for a board from user-local `~/.contextdeck/bindings.yaml`
 * or (only when `requireBinding` is false) the workspace's own `projectRoot` (P1 #2).
 *
 * Security invariants:
 * - Board-authored `boardProjectPath` is NEVER trusted on its own.
 * - Host execution operations (runner dispatch, CLI backfill/sync, hook installation, external mirror
 *   publication) MUST pass `requireBinding: true`, requiring an explicit workspace-scoped local binding
 *   in `~/.contextdeck/bindings.yaml` (`cdeck board bind`).
 * - Saved bindings are verified WITHOUT following replacement symlinks: `lstat` must be a regular
 *   directory and `realpath(boundRaw)` must equal `path.resolve(boundRaw)`.
 * - If `boardProjectPath` is set and resolves to a different directory than the binding, fail closed.
 */
export async function resolveTrustedProjectRoot(options: {
  deckDir: string;
  workspaceProjectRoot?: string;
  boardSlug: string;
  boardProjectPath?: string;
  requireBinding?: boolean;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}): Promise<TrustedProjectResolution> {
  const slug = validateBoardSlug(options.boardSlug);
  const bindings = loadBoardBindingsSync({ env: options.env, homeDir: options.homeDir });
  const canonicalDeck = await canonicalizePath(options.deckDir);

  // Match workspace-scoped binding by exact canonical deck path (never re-follow aliased keys).
  const wsBound = bindings.workspaces[canonicalDeck]?.[slug];
  let boundRaw: string | undefined = wsBound;
  if (!boundRaw && !options.requireBinding && bindings.boards[slug]) {
    boundRaw = bindings.boards[slug];
  }

  if (boundRaw) {
    const resolvedBound = path.resolve(boundRaw);
    let realBound: string;
    try {
      const boundLstat = await fs.lstat(resolvedBound);
      if (boundLstat.isSymbolicLink() || !boundLstat.isDirectory()) {
        throw new SecurityError(
          `Bound project root "${boundRaw}" for board "${slug}" is not a regular directory or was replaced by a symbolic link.`,
        );
      }
      realBound = await fs.realpath(resolvedBound);
      if (realBound !== resolvedBound) {
        throw new SecurityError(
          `Bound project root "${boundRaw}" for board "${slug}" resolves through a symbolic link alias ("${realBound}"). Re-bind via \`cdeck board bind ${slug} "${realBound}"\` if intended.`,
        );
      }
    } catch (err) {
      if (err instanceof SecurityError) throw err;
      throw new SecurityError(
        `Bound project root "${boundRaw}" for board "${slug}" is missing or inaccessible.`,
      );
    }

    if (options.boardProjectPath) {
      let realBoardPath: string;
      try {
        realBoardPath = await fs.realpath(path.resolve(options.boardProjectPath));
      } catch {
        throw new SecurityError(
          `Board "${slug}" projectPath "${options.boardProjectPath}" does not exist or cannot be verified against user binding "${realBound}".`,
        );
      }
      if (realBoardPath !== realBound) {
        throw new SecurityError(
          `Board "${slug}" projectPath "${options.boardProjectPath}" does not match user-local binding "${realBound}". Update ~/.contextdeck/bindings.yaml via \`cdeck board bind\` if intended.`,
        );
      }
    }

    return { projectRoot: realBound, source: 'binding' };
  }

  if (options.requireBinding) {
    throw new SecurityError(
      `Board "${slug}" is not bound in ~/.contextdeck/bindings.yaml for this workspace. Host runner execution and hook installation require an explicit per-board workspace binding: run \`cdeck board bind ${slug} <project-path>\`.`,
    );
  }

  const canonicalWsRoot = options.workspaceProjectRoot
    ? await fs.realpath(path.resolve(options.workspaceProjectRoot)).catch(() => null)
    : null;

  if (options.boardProjectPath) {
    let realBoardPath: string;
    try {
      realBoardPath = await fs.realpath(path.resolve(options.boardProjectPath));
      const st = await fs.stat(realBoardPath);
      if (!st.isDirectory()) {
        throw new SecurityError(`Board "${slug}" projectPath "${options.boardProjectPath}" is not a directory.`);
      }
    } catch (err) {
      if (err instanceof SecurityError) throw err;
      throw new SecurityError(
        `Board "${slug}" projectPath "${options.boardProjectPath}" is missing or unbound. Bind it explicitly via \`cdeck board bind ${slug} <path>\`.`,
      );
    }

    if (canonicalWsRoot && realBoardPath === canonicalWsRoot) {
      return { projectRoot: canonicalWsRoot, source: 'workspace' };
    }

    throw new SecurityError(
      `Board "${slug}" declares external projectPath "${options.boardProjectPath}" without a user-local binding in ~/.contextdeck/bindings.yaml. Run \`cdeck board bind ${slug} "${realBoardPath}"\` to trust it locally.`,
    );
  }

  if (canonicalWsRoot) {
    const st = await fs.stat(canonicalWsRoot).catch(() => null);
    if (st?.isDirectory()) {
      return { projectRoot: canonicalWsRoot, source: 'workspace' };
    }
  }

  throw new SecurityError(
    `No trusted project root is configured for board "${slug}". Bind one locally via \`cdeck board bind ${slug} <path>\`.`,
  );
}

/**
 * Provider-specific session identity normalization & validation (P2 #11).
 * Normalizes both hook-style `<harness>:<nativeId>` and bare `<nativeId>` into a canonical pair.
 * Strictly rejects leading hyphens (option injection) and malformed IDs.
 */
const KNOWN_HARNESS_PREFIXES: Record<string, string> = {
  antigravity: 'antigravity',
  agy: 'antigravity',
  'claude-code': 'claude-code',
  claude: 'claude-code',
  codex: 'codex',
  cursor: 'cursor',
  grok: 'grok',
};

const NATIVE_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{7,127}$/;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function normalizeHarnessName(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const key = raw.trim().toLowerCase();
  return KNOWN_HARNESS_PREFIXES[key] ?? key;
}

export function isValidNativeSessionId(harness: string | undefined, nativeId: string): boolean {
  if (!nativeId || nativeId.startsWith('-') || nativeId.includes('/') || nativeId.includes('\\') || nativeId.includes('..')) {
    return false;
  }
  const normHarness = normalizeHarnessName(harness);
  // Codex, Claude Code, and Antigravity all identify native sessions by UUID;
  // requiring strict UUIDs prevents CLI thread-name resolution from resuming an unintended thread (Round 2 P1 #7).
  if (normHarness === 'antigravity' || normHarness === 'claude-code' || normHarness === 'codex') {
    return UUID_REGEX.test(nativeId);
  }
  return NATIVE_ID_REGEX.test(nativeId);
}

export function parseSessionExternalRef(
  rawRef: string | undefined,
  fallbackHarness?: string,
): { harness: string | undefined; nativeId: string; canonicalKey: string } | null {
  if (!rawRef) return null;
  const trimmed = rawRef.trim();
  if (!trimmed) return null;

  const colonIdx = trimmed.indexOf(':');
  if (colonIdx > 0) {
    const prefix = trimmed.slice(0, colonIdx).toLowerCase();
    const rest = trimmed.slice(colonIdx + 1).trim();
    const mappedHarness = KNOWN_HARNESS_PREFIXES[prefix];
    if (mappedHarness && rest) {
      return {
        harness: mappedHarness,
        nativeId: rest,
        canonicalKey: `${mappedHarness}:${rest}`,
      };
    }
  }

  const normHarness = normalizeHarnessName(fallbackHarness);
  return {
    harness: normHarness,
    nativeId: trimmed,
    canonicalKey: normHarness ? `${normHarness}:${trimmed}` : trimmed,
  };
}

export function sameSessionExternalRef(
  aRef: string | undefined,
  aHarness: string | undefined,
  bRef: string | undefined,
  bHarness: string | undefined,
): boolean {
  if (!aRef || !bRef) return false;
  const pa = parseSessionExternalRef(aRef, aHarness);
  const pb = parseSessionExternalRef(bRef, bHarness);
  if (!pa || !pb) return false;
  if (pa.nativeId !== pb.nativeId) return false;
  // P2 #11: Never conflate equal bare native IDs across different harnesses.
  if (pa.harness && pb.harness) {
    return pa.harness === pb.harness;
  }
  return aRef === bRef;
}

export function defaultExtraBinaryPaths(harness: RunnerHarnessId, homeDir = os.homedir()): string[] {
  if (harness === 'grok') return [path.join(homeDir, '.local/bin/grok')];
  if (harness === 'antigravity') {
    return [path.join(homeDir, '.local/bin/agy')];
  }
  if (harness === 'claude-code') {
    return [path.join(homeDir, '.local/bin/claude')];
  }
  return [path.join(homeDir, '.local/bin/codex')];
}

export async function configureRunnerMode(input: { harness: RunnerHarnessId; mode: RunnerMode; model: string; reasoning?: 'low' | 'medium' | 'high' | 'xhigh' | 'max'; enable?: boolean }, options: { env?: NodeJS.ProcessEnv; homeDir?: string } = {}) {
  const harness = RunnerHarnessIdSchema.parse(input.harness); const mode = RunnerModeSchema.parse(input.mode);
  const settings = RunnerModelSettingsSchema.parse({ model: input.model, ...(input.reasoning ? { reasoning: input.reasoning } : {}) });
  const paths = resolveRunnerConfigPaths(options);
  return withBindingsLock(paths.homeDir, async assertOwned => {
    const loaded = await loadRunnerConfig(options).catch(error => { if (error instanceof NotFoundError) return null; throw error; });
    const config = loaded?.config ?? RunnerConfigSchema.parse({});
    const entry = config.runners[harness] ?? RunnerEntrySchema.parse({});
    config.runners[harness] = { ...entry, modes: { ...entry.modes, [mode]: settings } };
    if (input.enable) config.enabled = true;
    await assertOwned();
    await atomicWriteFile(paths.configPath, yaml.dump(config, { noRefs: true }), 0o600);
    return { configPath: paths.configPath, harness, mode, settings, trusted: false, message: 'Review the config and run cdeck runner trust.' };
  });
}
