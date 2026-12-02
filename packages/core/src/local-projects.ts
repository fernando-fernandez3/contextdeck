import crypto from 'node:crypto';
import lockfile from 'proper-lockfile';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { SecurityError } from './errors.js';
import { resolveContextDeckHome, type ResolveWorkspaceOptions, type ResolvedWorkspace } from './workspace.js';
import { atomicWriteFile } from './txn.js';
import { BoardSlugSchema } from './schemas.js';

export const CaptureProfileSchema = z.object({
  harness: z.enum(['claude-code', 'codex', 'cursor', 'grok-build']),
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
  transcriptRoot: z.string().min(1),
  accountHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  lifecycle: z.object({ contract: z.literal('grok-build-hooks-v1') }).strict().optional(),
  // Public hooks are observations, independent of the protected native execution lane.
  // This enrollment does not attest that every submitted prompt came from a human.
  observation: z.object({
    contract: z.enum(['codex-hooks-v1', 'cursor-hooks-v1', 'claude-hooks-v1']),
    history: z.object({ contract: z.literal('codex-app-server-v2'), binary: z.string(), codexHome: z.string() }).strict().optional(),
  }).strict().optional(),
  native: z.object({ enrollmentId: z.string().uuid(), epoch: z.string().uuid(), profileRoot: z.string(), binary: z.string(), model: z.string(), reasoning: z.string(), hooksHash: z.string().regex(/^[a-f0-9]{64}$/).optional() }).strict().optional(),
}).strict();
export const LocalProjectSchema = z.object({
  projectRoot: z.string(), deckDir: z.string(), board: BoardSlugSchema,
  zeroFootprint: z.boolean(), revision: z.string().uuid(),
  profiles: z.array(CaptureProfileSchema).max(10).default([]),
}).strict();
export type LocalProject = z.infer<typeof LocalProjectSchema>;
export const localHash = (value: string) => crypto.createHash('sha256').update(value).digest('hex');

/** Shared capture/delivery identity. Keep the existing enrolled-hook format so
 * updates reuse live sessions. Enrollment revision separates deliberate rebindings. */
export function enrolledSessionExternalRef(binding: Pick<LocalProject, 'projectRoot' | 'deckDir' | 'board' | 'revision'>, harness: string, profile: string, session: string): string {
  return `${harness}:enrolled:${localHash(JSON.stringify([binding.projectRoot, binding.deckDir, binding.board, binding.revision, profile, session]))}`;
}

function mappingPath(projectRoot: string, options: ResolveWorkspaceOptions): string {
  return path.join(resolveContextDeckHome(options), 'projects', `${localHash(projectRoot)}.json`);
}
export function assertCanonicalOwnedDirectory(dir: string): string {
  const resolved = path.resolve(dir);
  const st = fs.lstatSync(resolved);
  if (!st.isDirectory()) {
    throw new SecurityError(`Project or profile directory identity changed: "${resolved}" is not a directory.`);
  }
  if (st.isSymbolicLink()) {
    throw new SecurityError(`Project or profile directory identity changed: "${resolved}" is a symlink.`);
  }
  const real = fs.realpathSync(resolved);
  if (real !== resolved) {
    throw new SecurityError(
      `Project or profile directory identity changed: "${resolved}" crosses a symlink (resolves to "${real}"). Use the canonical path directly (on macOS, /tmp is a symlink to /private/tmp).`,
    );
  }
  if (process.getuid && st.uid !== process.getuid()) {
    throw new SecurityError(`Project or profile directory identity changed: "${resolved}" is not owned by the current user.`);
  }
  return resolved;
}
export function readLocalProject(projectRoot: string, options: ResolveWorkspaceOptions = {}): LocalProject | null {
  const file = mappingPath(path.resolve(projectRoot), options);
  if (!fs.existsSync(file)) return null;
  const st = fs.lstatSync(file);
  if (!st.isFile() || st.isSymbolicLink() || st.size > 32768 || (process.getuid && st.uid !== process.getuid()) || (st.mode & 0o077)) throw new SecurityError('Unsafe project binding file.');
  const parsed = LocalProjectSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8')));
  if (parsed.projectRoot !== path.resolve(projectRoot)) throw new SecurityError('Project binding identity mismatch.');
  assertCanonicalOwnedDirectory(parsed.projectRoot);
  assertCanonicalOwnedDirectory(parsed.deckDir);
  return parsed;
}
export function findLocalProject(start: string, options: ResolveWorkspaceOptions = {}): LocalProject | null {
  let cursor = path.resolve(start);
  if (!fs.existsSync(cursor)) return null;
  cursor = fs.realpathSync(cursor);
  // Never silently cross a nested repo or linked worktree into an ancestor binding.
  while (true) {
    const found = readLocalProject(cursor, options);
    if (found) return found;
    if (fs.existsSync(path.join(cursor, '.git'))) return null;
    const parent = path.dirname(cursor);
    if (parent === cursor) return null;
    cursor = parent;
  }
}
export function resolveLocalProject(start: string, options: ResolveWorkspaceOptions = {}): ResolvedWorkspace | null {
  const found = findLocalProject(start, options);
  return found ? { deckDir: found.deckDir, projectRoot: found.projectRoot, defaultBoard: found.board, mode: 'global', zeroFootprint: found.zeroFootprint } : null;
}
export async function withLocalProjectLock<T>(projectRoot: string, options: ResolveWorkspaceOptions, action: () => Promise<T>): Promise<T> {
  const file = mappingPath(path.resolve(projectRoot), options) + '.sentinel';
  await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  assertCanonicalOwnedDirectory(path.dirname(file));
  const handle = await fsp.open(file, fs.constants.O_CREAT | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW, 0o600); await handle.close();
  const release = await lockfile.lock(file, { realpath: false, stale: 15000, update: 5000, retries: { retries: 50, minTimeout: 20, maxTimeout: 100 } });
  try { return await action(); } finally { await release(); }
}
export async function saveLocalProject(input: Omit<LocalProject, 'revision'>, options: ResolveWorkspaceOptions = {}): Promise<LocalProject> {
  const projectRoot = assertCanonicalOwnedDirectory(await fsp.realpath(input.projectRoot));
  const deckDir = assertCanonicalOwnedDirectory(await fsp.realpath(input.deckDir));
  if (input.zeroFootprint && (deckDir === projectRoot || deckDir.startsWith(projectRoot + path.sep))) throw new SecurityError('Zero-footprint workspace must be outside the project.');
  for (const profile of input.profiles) assertCanonicalOwnedDirectory(profile.transcriptRoot);
  for (const profile of input.profiles) {
    const contract = { codex: 'codex-hooks-v1', cursor: 'cursor-hooks-v1', 'claude-code': 'claude-hooks-v1', 'grok-build': undefined }[profile.harness];
    if (profile.harness === 'grok-build' ? !profile.lifecycle || profile.observation || profile.native || profile.accountHash : profile.lifecycle) throw new SecurityError('Grok Build requires lifecycle-only enrollment; capture and account attestation are unsupported.');
    if (profile.observation && (profile.observation.contract !== contract || profile.native)) throw new SecurityError('Observation contract must match the harness and cannot replace a protected native enrollment.');
    if (profile.observation?.history) {
      if (profile.harness !== 'codex' || !path.isAbsolute(profile.observation.history.binary)) throw new SecurityError('Public history requires an explicitly selected absolute Codex executable.');
      assertCanonicalOwnedDirectory(profile.observation.history.codexHome);
    }
  }
  const record = LocalProjectSchema.parse({ ...input, projectRoot, deckDir, revision: crypto.randomUUID() });
  return withLocalProjectLock(projectRoot, options, async () => {
  const previous = readLocalProject(projectRoot, options);
  if (record.profiles.some(p => p.observation && previous?.profiles.some(old => old.id === p.id && old.native))) throw new SecurityError('Use a separate observation profile ID; protected native enrollment cannot be replaced.');
  const file = mappingPath(projectRoot, options);
  await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  assertCanonicalOwnedDirectory(path.dirname(file));
  await atomicWriteFile(file, JSON.stringify(record) + '\n', 0o600);
  return record;
  });
}
export async function removeLocalProject(projectRoot: string, options: ResolveWorkspaceOptions = {}): Promise<void> {
  await withLocalProjectLock(projectRoot, options, async () => {
    const existing = readLocalProject(projectRoot, options);
    if (existing) await fsp.unlink(mappingPath(existing.projectRoot, options));
  });
}

/** History inspection changes the reader, never the captured source identity.
 * This narrow operation cannot change project/profile/account/board routing. */
export async function configureObservationHistory(projectRoot: string, profileId: string, history: NonNullable<NonNullable<LocalProject['profiles'][number]['observation']>['history']>, options: ResolveWorkspaceOptions & { expectedRevision: string }): Promise<LocalProject> {
  if (!path.isAbsolute(history.binary)) throw new SecurityError('Select an absolute Codex executable.');
  assertCanonicalOwnedDirectory(history.codexHome);
  return withLocalProjectLock(projectRoot, options, async () => {
    const previous = readLocalProject(projectRoot, options);
    if (!previous || previous.revision !== options.expectedRevision) throw new SecurityError('Enrollment changed while configuring history. Reload before retrying.');
    const profiles = previous.profiles.filter(p => p.id === profileId);
    if (profiles.length !== 1 || profiles[0].harness !== 'codex' || profiles[0].native || profiles[0].observation?.contract !== 'codex-hooks-v1') throw new SecurityError('History requires an existing ordinary Codex observation profile.');
    const record = LocalProjectSchema.parse({ ...previous, profiles: previous.profiles.map(p => p.id === profileId ? { ...p, observation: { ...p.observation, history } } : p) });
    await atomicWriteFile(mappingPath(projectRoot, options), JSON.stringify(record) + '\n', 0o600);
    return record;
  });
}
