import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import lockfile from 'proper-lockfile';
import { assertCanonicalOwnedDirectory, enrolledSessionExternalRef, localHash, readLocalProject, withLocalProjectLock, type LocalProject } from './local-projects.js';
import { resolveContextDeckHome, type ResolveWorkspaceOptions } from './workspace.js';
import { atomicWriteFile } from './txn.js';
import { SecurityError, ValidationError, ConflictError } from './errors.js';
import { CodexLineageSchema, readCodexLineage } from './codex-lineage.js';
import type { ContextDeckStore } from './store.js';

const Request = z.object({
  projectRoot: z.string(), deckDir: z.string(), board: z.string(), revision: z.string().uuid(),
  profile: z.string(), session: z.string().regex(/^[A-Za-z0-9_-]{1,160}$/),
  profileHash: z.string(),
}).strict();
const State = z.object({ request: Request, status: z.enum(['pending', 'linked', 'root', 'blocked', 'obsolete']),
  reason: z.string(), retryAt: z.number(), attempts: z.number().int().min(0).optional(), evidence: CodexLineageSchema.optional() }).strict();
type Request = z.infer<typeof Request>;
const directory = (deckDir: string, options: ResolveWorkspaceOptions) => path.join(resolveContextDeckHome(options), 'session-lineage', localHash(deckDir));
async function privateDir(dir: string) {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 }); assertCanonicalOwnedDirectory(dir);
  if ((await fs.stat(dir)).mode & 0o077) throw new SecurityError('Lineage directory must be private.');
}
async function names(dir: string) {
  const entries: string[] = [];
  const handle = await fs.opendir(dir).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return null; throw e; });
  if (handle) for await (const e of handle) {
    if (/^[a-f0-9]{64}\.json$/.test(e.name)) entries.push(e.name);
    if (entries.length > 1000) throw new ValidationError('Session lineage retention limit reached. Review retained session metadata.');
  }
  return entries.sort();
}
async function read(file: string) {
  const handle = await fs.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.nlink !== 1 || st.mode & 0o077 || st.size > 32768 || (process.getuid && st.uid !== process.getuid())) throw new SecurityError('Unsafe lineage metadata file.');
    const buffer = Buffer.alloc(32769), { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > 32768) throw new SecurityError('Oversized lineage metadata file.');
    const state = State.parse(JSON.parse(buffer.subarray(0, bytesRead).toString('utf8')));
    if (path.basename(file) !== localHash(JSON.stringify(state.request)) + '.json') throw new SecurityError('Lineage identity changed.');
    return state;
  } finally { await handle.close(); }
}
function bindingFor(request: Request, options: ResolveWorkspaceOptions) {
  const binding = readLocalProject(request.projectRoot, options);
  const profile = binding?.profiles.find(p => p.harness === 'codex' && p.id === request.profile);
  if (!binding || binding.deckDir !== request.deckDir || binding.board !== request.board || binding.revision !== request.revision || !profile?.observation?.history || localHash(JSON.stringify(profile)) !== request.profileHash) return null;
  return { binding, history: profile.observation.history };
}
async function withQueueLock<T>(dir: string, action: () => Promise<T>): Promise<T> {
  const release = await lockfile.lock(dir, { realpath: false, stale: 15000, update: 5000, retries: { retries: 50, minTimeout: 20, maxTimeout: 100 } });
  try { return await action(); } finally { await release(); }
}

/** Fast metadata-only spool. Hook payload parents never enter this request. */
export async function spoolSessionLineage(binding: LocalProject, profileId: string, session: string, options: ResolveWorkspaceOptions = {}) {
  const profile = binding.profiles.find(p => p.harness === 'codex' && p.id === profileId);
  if (!profile?.observation?.history) return;
  const request = Request.parse({ projectRoot: binding.projectRoot, deckDir: binding.deckDir, board: binding.board, revision: binding.revision, profile: profileId, session, profileHash: localHash(JSON.stringify(profile)) });
  const dir = directory(binding.deckDir, options); await privateDir(dir);
  const file = path.join(dir, localHash(JSON.stringify(request)) + '.json');
  // Existing status/evidence is never overwritten by a later prompt or reopen.
  if (await fs.lstat(file).catch(() => null)) return;
  const release = await lockfile.lock(dir, { realpath: false, stale: 15000, retries: 0 });
  try {
    if (await fs.lstat(file).catch(() => null)) return;
    if ((await names(dir)).length >= 1000) throw new ValidationError('Session lineage retention limit reached.');
    await atomicWriteFile(file, JSON.stringify({ request, status: 'pending', reason: 'Waiting for public session metadata.', retryAt: 0 }), 0o600);
  } finally { await release(); }
}

/** Runs independently of semantic extraction and never acknowledges delivery. */
export async function processSessionLineage(store: ContextDeckStore, options: ResolveWorkspaceOptions & { signal?: AbortSignal; reader?: typeof readCodexLineage; now?: number } = {}) {
  const dir = directory(store.deckDir, options); await privateDir(dir);
  // Serialize readers across processes without excluding hook producers during
  // external metadata reads or board transactions.
  const sentinel = path.join(dir, 'processor.sentinel');
  const handle = await fs.open(sentinel, fs.constants.O_CREAT | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW, 0o600); await handle.close();
  const release = await lockfile.lock(sentinel, { realpath: false, stale: 15000, update: 5000, retries: { retries: 50, minTimeout: 20, maxTimeout: 100 } });
  try {
    const due: { file: string; state: z.infer<typeof State> }[] = [];
    const now = options.now ?? Date.now();
    await withQueueLock(dir, async () => {
      for (const name of await names(dir)) {
        const file = path.join(dir, name);
        // Retain malformed entries for inspection; one bad file cannot stop others.
        const state = await read(file).catch(() => null);
        if (state && ['pending', 'blocked'].includes(state.status) && state.retryAt <= now) due.push({ file, state });
      }
    });
    // Oldest due first remains fair even when several readers time out.
    due.sort((a, b) => a.state.retryAt - b.state.retryAt || a.file.localeCompare(b.file));
    for (const { file, state } of due.slice(0, 4)) {
      options.signal?.throwIfAborted();
      const original = JSON.stringify(state);
      const unchanged = async () => JSON.stringify(await read(file).catch(() => null)) === original;
      try {
        if (state.request.deckDir !== store.deckDir) throw new SecurityError('Lineage workspace changed.');
        const selected = bindingFor(state.request, options);
        if (!selected) { state.status = 'obsolete'; state.reason = 'Enrollment or selected metadata reader changed.'; delete state.attempts; }
        else {
          const evidence = CodexLineageSchema.parse(await (options.reader ?? readCodexLineage)({ ...selected.history, projectRoot: state.request.projectRoot, session: state.request.session, signal: options.signal, env: options.env }));
          if (evidence.thread.id !== state.request.session || evidence.thread.cwd !== state.request.projectRoot || (evidence.parent && evidence.parent.cwd !== state.request.projectRoot)) throw new SecurityError('Lineage metadata does not match the enrolled project.');
          await withLocalProjectLock(state.request.projectRoot, options, async () => {
            options.signal?.throwIfAborted();
            if (!bindingFor(state.request, options)) throw new ConflictError('Enrollment or selected reader changed during lineage inspection.');
            if (!await unchanged()) throw new ConflictError('Lineage request changed during inspection.');
            const ref = (id: string) => enrolledSessionExternalRef(selected.binding, 'codex', state.request.profile, id);
            const result = await store.reconcileSessionLineage(state.request.board, { childRef: ref(state.request.session), parentRef: evidence.parent ? ref(evidence.parent.id) : null, relationship: evidence.relationship });
            state.status = result; state.reason = result === 'pending' ? 'Waiting for both source sessions to register in this enrolled board and profile.' : 'Public Codex metadata verified; source authorship and delivery cursors are unchanged.';
            state.evidence = evidence;
            delete state.attempts;
          });
        }
      } catch (error) {
        options.signal?.throwIfAborted();
        state.status = 'blocked'; state.reason = error instanceof ValidationError || error instanceof SecurityError || error instanceof ConflictError ? error.message : 'Public lineage inspection failed. Check the enrolled Codex executable/profile and installed schema.';
        state.attempts = (state.attempts ?? 0) + 1;
      }
      const backoffMs = state.status === 'blocked' ? 60000 * 2 ** Math.min((state.attempts ?? 1) - 1, 6) : 60000;
      state.retryAt = (options.now ?? Date.now()) + backoffMs;
      await withQueueLock(dir, async () => {
        // A removed, replaced, or newer record belongs to its writer. Never
        // recreate it or publish results from an obsolete snapshot over it.
        if (await unchanged()) await atomicWriteFile(file, JSON.stringify(state), 0o600);
      });
    }
  } finally { await release(); }
}
export async function sessionLineageStatus(deckDir: string, options: ResolveWorkspaceOptions = {}) {
  const dir = directory(deckDir, options);
  return Promise.all((await names(dir)).map(async name => { try { const s = await read(path.join(dir, name)); return { session: s.request.session, profile: s.request.profile, status: s.status, reason: s.reason }; } catch { return { source: name.slice(0, -5), status: 'blocked', reason: 'Unreadable retained lineage metadata. Inspect this private record; other sessions continue processing.' }; } }));
}
