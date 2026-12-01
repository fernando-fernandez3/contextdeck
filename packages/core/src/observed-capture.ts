import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import { assertCanonicalOwnedDirectory, enrolledSessionExternalRef, localHash, readLocalProject, withLocalProjectLock, type LocalProject } from './local-projects.js';
import { resolveContextDeckHome, type ResolveWorkspaceOptions } from './workspace.js';
import { SecurityError, ValidationError, ConflictError } from './errors.js';
import { extractAndCommitSemanticCapture, type SemanticCaptureTransport } from './semantic-capture.js';
import type { ContextDeckStore } from './store.js';
import type { CaptureBatch } from './capture-domain.js';

const Id = z.string().regex(/^[A-Za-z0-9_-]{1,160}$/);
const ObservationSchema = z.object({
  version: z.literal(1), contract: z.enum(['codex-hooks-v1', 'cursor-hooks-v1', 'claude-hooks-v1']),
  projectRoot: z.string(), deckDir: z.string(), board: z.string(), bindingRevision: z.string().uuid(),
  harness: z.enum(['codex', 'cursor', 'claude-code']), profile: z.string(), profileRoot: z.string(), accountHash: z.string().optional(),
  session: Id, turn: Id, event: z.enum(['prompt', 'response', 'stop']),
  text: z.string().max(16000).optional(), terminal: z.enum(['completed', 'ignored']).optional(),
}).strict();
type Observation = z.infer<typeof ObservationSchema>;
type StoredObservation = { id: string; value: Observation };
const filename = /^[a-f0-9]{64}\.json$/;
const turnPattern = /^[a-f0-9]{64}$/;
const ArchiveSchema = z.object({
  version: z.literal(1), source: z.string().regex(turnPattern), deckDir: z.string(), board: z.string(),
  status: z.enum(['processed', 'ignored']), evidenceHash: z.string().regex(turnPattern), at: z.string().datetime(),
}).strict();
const home = (options: ResolveWorkspaceOptions) => path.join(resolveContextDeckHome(options), 'observations');
const archivePath = (root: string, deckDir: string, key: string) => path.join(root, 'archive', localHash(deckDir), key.slice(0, 2), key);
const evidenceHash = (entries: StoredObservation[]) => localHash(JSON.stringify(entries.map(e => e.id).sort()));
const sourceKey = (o: Observation) => localHash(JSON.stringify([o.projectRoot, o.deckDir, o.board, o.harness, o.profile, o.profileRoot, o.accountHash ?? null, o.session]));
const turnKey = (o: Observation) => localHash(JSON.stringify([sourceKey(o), o.turn]));
async function privateDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  assertCanonicalOwnedDirectory(dir);
  if ((await fs.lstat(dir)).mode & 0o077) throw new SecurityError('Observation directory must be private (mode 0700).');
}
async function writePrivate(file: string, text: string, _mode = 0o600): Promise<void> {
  if (Buffer.byteLength(text) > 32768) throw new ValidationError('Observation record exceeds its encoded limit.');
  await privateDir(path.dirname(file));
  const temporary = `${file}.${randomUUID()}.tmp`;
  const handle = await fs.open(temporary, 'wx', 0o600);
  try {
    await handle.writeFile(text); await handle.sync(); await handle.close();
    await fs.rename(temporary, file);
    const directory = await fs.open(path.dirname(file), constants.O_RDONLY);
    try { await directory.sync(); } finally { await directory.close(); }
  } finally { await handle.close(); await fs.rm(temporary, { force: true }); }
}
async function diagnostic(root: string, binding: LocalProject, profile: string, event: string, reason: string): Promise<void> {
  const base = path.join(root, 'diagnostics'); await privateDir(base);
  const directory = path.join(base, localHash(binding.deckDir)); await privateDir(directory);
  await writePrivate(path.join(directory, `${localHash(JSON.stringify([binding.projectRoot, profile, event]))}.json`), JSON.stringify({ status: 'blocked', reason: reason.slice(0, 500), at: new Date().toISOString() }));
}
async function names(dir: string, limit = 4000, pattern = filename): Promise<string[]> {
  const handle = await fs.opendir(dir).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return null; throw e; });
  if (!handle) return [];
  const result: string[] = [];
  for await (const entry of handle) {
    if (pattern.test(entry.name)) result.push(entry.name);
    if (result.length > limit) throw new ValidationError('Observation retention limit reached. Export retained evidence before enrolling more sessions.');
  }
  return result.sort();
}
async function readPrivate(file: string): Promise<string> {
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.mode & 0o077 || stat.size > 32768 || (process.getuid && stat.uid !== process.getuid())) throw new SecurityError('Observation file is not a bounded private owner file.');
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await handle.stat();
    if (opened.ino !== stat.ino || opened.dev !== stat.dev) throw new SecurityError('Observation file changed while opening.');
    const buffer = Buffer.alloc(32769);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > 32768) throw new SecurityError('Observation file exceeds its bound.');
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally { await handle.close(); }
}

/** Normalize only public hook fields. Unknown extra fields cannot establish human
 * authorship. Transcript paths are deliberately never opened by this adapter. */
function normalize(binding: LocalProject, profileId: string, event: string, payload: Record<string, unknown>): Observation | null {
  const matches = binding.profiles.filter(p => p.id === profileId);
  if (matches.length !== 1) throw new SecurityError('Observation profile ID is ambiguous. Enroll distinct profile IDs.');
  const profile = matches[0];
  if (!profile?.observation) return null;
  const harness = profile.harness;
  const cursor = harness === 'cursor';
  const expectedContract = cursor ? 'cursor-hooks-v1' : harness === 'codex' ? 'codex-hooks-v1' : 'claude-hooks-v1';
  if (profile.native || profile.observation.contract !== expectedContract) throw new SecurityError('Observation enrollment contract does not match its harness.');
  const events = cursor ? ['beforeSubmitPrompt', 'afterAgentResponse', 'stop'] : ['UserPromptSubmit', 'Stop'];
  if (!events.includes(event) || payload.hook_event_name !== event) return null;
  // Known noninteractive sources are not supported by this observation contract.
  if (payload.is_background_agent === true || payload.agent_id || payload.agent_type || payload.is_synthetic === true || payload.source === 'tool' || payload.source === 'hook') return null;
  if (profile.accountHash && (typeof payload.user_email !== 'string' || localHash(payload.user_email) !== profile.accountHash)) throw new SecurityError('Observation account scope does not match enrollment.');
  const turnField = cursor ? 'generation_id' : harness === 'codex' ? 'turn_id' : 'prompt_id';
  const turn = payload[turnField];
  if (!Id.safeParse(turn).success) throw new ValidationError(`Unsupported hook contract: a stable ${turnField} is required. Check the installed client hook schema.`);
  const kind = event === events[0] ? 'prompt' : event === 'afterAgentResponse' ? 'response' : 'stop';
  const text = kind === 'prompt' ? payload.prompt : kind === 'response' ? payload.text : cursor ? undefined : payload.last_assistant_message;
  if (kind !== 'stop' && (typeof text !== 'string' || !text.trim() || text.length > 16000)) throw new ValidationError('Unsupported hook contract: bounded prompt/response text is required.');
  let terminal: Observation['terminal'];
  if (kind === 'stop') {
    if (cursor) {
      if (!['completed', 'aborted', 'error'].includes(String(payload.status)) || !Number.isSafeInteger(payload.loop_count) || Number(payload.loop_count) < 0) throw new ValidationError('Unsupported Cursor stop contract: status and loop_count are required.');
      terminal = payload.status === 'completed' && payload.loop_count === 0 ? 'completed' : 'ignored';
    } else {
      if (typeof payload.stop_hook_active !== 'boolean') throw new ValidationError('Unsupported stop contract: stop_hook_active is required.');
      terminal = payload.stop_hook_active ? 'ignored' : 'completed';
      if (terminal === 'completed' && (typeof text !== 'string' || !text.trim() || text.length > 16000)) throw new ValidationError('Unsupported stop contract: last_assistant_message is required.');
    }
  }
  return ObservationSchema.parse({ version: 1, contract: profile.observation.contract, projectRoot: binding.projectRoot, deckDir: binding.deckDir, board: binding.board,
    bindingRevision: binding.revision, harness, profile: profile.id, profileRoot: profile.transcriptRoot, ...(profile.accountHash ? { accountHash: profile.accountHash } : {}),
    session: cursor ? payload.conversation_id : payload.session_id, turn, event: kind, ...(typeof text === 'string' ? { text } : {}), ...(terminal ? { terminal } : {}),
  });
}

/** Passive bounded write only. Local profile enrollment authenticates routing, not
 * remote authorship. The later semantic adapter must retain unknown user origin. */
export async function spoolObservedHook(binding: LocalProject, profile: string, event: string, payload: Record<string, unknown>, options: ResolveWorkspaceOptions = {}): Promise<{ status: 'spooled' | 'ignored'; id?: string }> {
  const root = home(options); await privateDir(root);
  const eventRoot = path.join(root, 'events'); await privateDir(eventRoot);
  const boardEvents = path.join(eventRoot, localHash(binding.deckDir)); await privateDir(boardEvents);
  let value: Observation | null;
  try {
    value = normalize(binding, profile, event, payload);
    if (value && Buffer.byteLength(JSON.stringify(value)) > 32768) throw new ValidationError('Observation exceeds the 32 KiB encoded witness limit.');
  }
  catch (error) {
    // Do not serialize the payload, account address, or arbitrary validation input.
    const reason = error instanceof ValidationError || error instanceof SecurityError ? error.message : 'Unsupported observation payload schema.';
    await diagnostic(root, binding, profile, event, reason);
    throw error;
  }
  if (!value) return { status: 'ignored' };
  const data = JSON.stringify(value), id = localHash(data);
  const events = path.join(boardEvents, turnKey(value)), file = path.join(events, `${id}.json`);
  // A separate short spool mutex bounds concurrent writers. It is never held
  // during extraction or a board transaction and never changes project files.
  try { return await withLocalProjectLock(events, options, () => withLocalProjectLock(root, options, async () => {
  const archived = archivePath(root, value.deckDir, turnKey(value));
  if (await fs.lstat(archived).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return null; throw e; })) {
    const { entries } = await readArchive(archived, turnKey(value), value.deckDir);
    if (await fs.lstat(events).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return null; throw e; })) throw new ConflictError('Observation exists in both active and archived storage. Review retained evidence.');
    if (entries.some(entry => entry.id === id)) return { status: 'spooled' as const, id };
    // A closed archive cannot acquire new meaning. Preserve late callbacks for
    // inspection without changing its original witnesses or consumption identity.
    const late = path.join(archived, 'late'); await privateDir(late);
    const retained = await names(late, 8);
    if (!retained.includes(`${id}.json`)) {
      if (retained.length + entries.length >= 8) throw new ValidationError('Archived observation witness retention limit reached. Review its retained late evidence.');
      await writePrivate(path.join(late, `${id}.json`), data);
    }
    throw new ValidationError(`Archived observation ${turnKey(value)} received a different callback. Late evidence is retained for review; no new capture was queued.`);
  }
  if ((await names(boardEvents, 1000, turnPattern)).length >= 1000 && !(await fs.lstat(events).catch(() => null))) throw new ValidationError('Observation turn retention limit reached. Process pending turns, then run capture archive --dir <project> to retain completed evidence outside the active queue.');
  await privateDir(events);
  const existing = await fs.lstat(file).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return null; throw e; });
  if (existing) {
    if (await readPrivate(file) !== data) throw new SecurityError('Observation identity collision or changed evidence.');
    return { status: 'spooled' as const, id };
  }
  if ((await names(events, 8)).length >= 8) throw new ValidationError('Observation retention limit reached. Export retained evidence before enrolling more sessions.');
  // Atomic rename publishes a whole witness; identical concurrent events have the
  // same bytes. No partial JSON file is ever interpreted as terminal evidence.
  await writePrivate(file, data, 0o600);
  return { status: 'spooled' as const, id };
  })); } catch (error) {
    await diagnostic(root, binding, profile, event, error instanceof ValidationError ? error.message : 'Observation could not be persisted. Check private directory permissions and available space; source was not consumed.').catch(() => {});
    throw error;
  }
}

async function readTurn(directory: string, key: string, deckDir: string): Promise<StoredObservation[]> {
  await privateDir(directory);
  const values: StoredObservation[] = [];
  for (const name of await names(directory, 8)) {
    const raw = await readPrivate(path.join(directory, name));
    const value = ObservationSchema.parse(JSON.parse(raw));
    if (localHash(raw) + '.json' !== name || turnKey(value) !== key || value.deckDir !== deckDir) throw new SecurityError('Observation evidence identity changed.');
    values.push({ id: name.slice(0, -5), value });
  }
  return values;
}
async function readArchive(directory: string, key: string, deckDir: string) {
  await privateDir(directory);
  const manifest = ArchiveSchema.parse(JSON.parse(await readPrivate(path.join(directory, 'archive.json'))));
  const entries = await readTurn(directory, key, deckDir);
  if (!entries.length || manifest.source !== key || manifest.deckDir !== deckDir || entries.some(e => e.value.board !== manifest.board) || manifest.evidenceHash !== evidenceHash(entries)) throw new SecurityError('Archived observation evidence does not match its manifest. Review retained files.');
  const normalized = batchFor(entries);
  if (normalized.state !== (manifest.status === 'processed' ? 'complete' : 'ignored')) throw new SecurityError('Archived observation disposition does not match its witnesses.');
  return { manifest, entries, normalized };
}
function verifyBinding(value: Observation, options: ResolveWorkspaceOptions): void {
  const binding = readLocalProject(value.projectRoot, options);
  const profile = binding?.profiles.find(p => p.id === value.profile && p.harness === value.harness);
  if (!binding || binding.revision !== value.bindingRevision || binding.deckDir !== value.deckDir || binding.board !== value.board || profile?.transcriptRoot !== value.profileRoot || profile?.accountHash !== value.accountHash || profile?.observation?.contract !== value.contract || profile.native) throw new SecurityError('Observation enrollment changed. Re-enroll deliberately; retained source is not consumed.');
  assertCanonicalOwnedDirectory(value.profileRoot);
}
function batchFor(entries: StoredObservation[]): { state: 'pending' | 'ignored' | 'complete'; batch?: CaptureBatch } {
  const value = entries[0].value;
  const one = (event: Observation['event']) => {
    const matches = entries.filter(e => e.value.event === event);
    if (matches.length > 1) throw new SecurityError('Conflicting observations for one native turn. Retained evidence needs review.');
    return matches[0]?.value;
  };
  const prompt = one('prompt'), response = one('response'), stop = one('stop');
  if (stop?.terminal === 'ignored') return { state: 'ignored' };
  if (!prompt || !stop || (value.harness === 'cursor' && !response)) return { state: 'pending' };
  const metadata = value.harness === 'cursor' ? { generationId: value.turn } : value.harness === 'codex' ? { turnId: value.turn } : { promptId: value.turn };
  // Per-turn streams intentionally promise no cross-turn chronology. Hash filenames,
  // arrival times and model output cannot prove which earlier response was approved.
  // A future native chronology adapter must supply an evidenced antecedent explicitly.
  const stream = `observed-v1:${turnKey(value)}`;
  return { state: 'complete', batch: { stream, sourceIdentity: sourceKey(value), harness: value.harness, profile: value.profile, session: value.session, parserVersion: value.contract,
    sessionExternalRef: enrolledSessionExternalRef({ ...value, revision: value.bindingRevision }, value.harness, value.profile, value.session),
    messages: [
      { id: localHash(`${value.turn}:user`), role: 'user', origin: 'unknown', text: prompt.text!, branch: value.session, ...metadata },
      { id: localHash(`${value.turn}:assistant`), role: 'assistant', origin: 'assistant', text: response?.text ?? stop.text!, branch: value.session, ...metadata },
    ],
  } };
}

/** Explicit workspace-scoped retention recovery. Archives retain all witnesses;
 * they never expire receipts or grant human origin to observed messages. */
export async function archiveObservedCapture(store: ContextDeckStore, options: ResolveWorkspaceOptions & { turn?: string } = {}) {
  if (options.turn !== undefined && !turnPattern.test(options.turn)) throw new ValidationError('Select the 64-character source hash shown by capture status.');
  const root = home(options); await privateDir(root);
  return withLocalProjectLock(path.join(root, `processor-${localHash(store.deckDir)}`), options, async () => {
    const events = path.join(root, 'events', localHash(store.deckDir)); await privateDir(events);
    const statuses = path.join(root, 'status', localHash(store.deckDir)); await privateDir(statuses);
    const result = { archived: 0, recovered: 0, skipped: 0, blocked: 0, issues: [] as { source: string; reason: string }[] };
    // Stale statuses can outnumber active slots after a rename interruption and
    // subsequent callbacks. Stream them instead of imposing the active bound.
    async function* keys() {
      if (options.turn) { yield options.turn; return; }
      const activeKeys = new Set(await names(events, 1000, turnPattern));
      yield* activeKeys;
      const directory = await fs.opendir(statuses);
      for await (const entry of directory) {
        if (filename.test(entry.name) && !activeKeys.has(entry.name.slice(0, -5))) yield entry.name.slice(0, -5);
      }
    }
    for await (const key of keys()) {
      const active = path.join(events, key), destination = archivePath(root, store.deckDir, key), statusFile = path.join(statuses, `${key}.json`);
      try {
        const activeStat = await fs.lstat(active).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return null; throw e; });
        if (!activeStat) {
          // An interrupted rename may leave only the redundant operational status.
          // No witness or canonical receipt is removed during recovery.
          if (!await fs.lstat(destination).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return null; throw e; })) { result.skipped++; continue; }
          await withLocalProjectLock(active, options, async () => {
            const { manifest } = await readArchive(destination, key, store.deckDir);
            const saved = await readPrivate(statusFile).then(raw => JSON.parse(raw)).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return null; throw e; });
            if (saved && (saved.source !== key || saved.status !== manifest.status || saved.evidenceHash !== manifest.evidenceHash)) throw new ConflictError('Active status differs from archived disposition. Review retained evidence.');
            if (saved) { await fs.unlink(statusFile); await syncDirectory(statuses); result.recovered++; }
          });
          continue;
        }
        const initial = await readTurn(active, key, store.deckDir);
        if (!initial.length) { result.skipped++; continue; }
        await withLocalProjectLock(initial[0].value.projectRoot, options, () => withLocalProjectLock(active, options, async () => {
          const entries = await readTurn(active, key, store.deckDir), digest = evidenceHash(entries);
          for (const entry of entries) verifyBinding(entry.value, options);
          const saved = await readPrivate(statusFile).then(raw => JSON.parse(raw)).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return null; throw e; });
          if (!saved || !['processed', 'ignored'].includes(saved.status)) { result.skipped++; return; }
          if (saved.source !== key || saved.evidenceHash !== digest) throw new ConflictError('Observation status does not match retained evidence. Process or review this turn first.');
          const normalized = batchFor(entries), value = entries[0].value;
          if (normalized.state !== (saved.status === 'processed' ? 'complete' : 'ignored')) throw new ConflictError('Observation is not eligible for terminal archival.');
          const batch = normalized.batch ?? { stream: `observed-v1:${key}`, sourceIdentity: sourceKey(value), harness: value.harness, profile: value.profile, session: value.session, parserVersion: value.contract, messages: [] };
          await store.withCaptureArchiveGuard(value.board, batch, saved.status, () => withLocalProjectLock(root, options, async () => {
            // Persist every new directory link before moving the only active copy.
            let parent = root;
            for (const segment of ['archive', localHash(store.deckDir), key.slice(0, 2)]) {
              await privateDir(path.join(parent, segment));
              await syncDirectory(parent);
              parent = path.join(parent, segment);
            }
            if (await fs.lstat(destination).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return null; throw e; })) throw new ConflictError('Observation archive already exists. Both copies are retained for review.');
            await writePrivate(path.join(active, 'archive.json'), JSON.stringify(ArchiveSchema.parse({ version: 1, source: key, deckDir: store.deckDir, board: value.board, status: saved.status, evidenceHash: digest, at: new Date().toISOString() })));
            await fs.rename(active, destination);
            await syncDirectory(path.dirname(destination)); await syncDirectory(events);
            await fs.unlink(statusFile); await syncDirectory(statuses);
          }));
          result.archived++;
        }));
      } catch (error) {
        result.blocked++;
        if (result.issues.length < 20) result.issues.push({ source: key, reason: observationError(error) });
      }
    }
    return result;
  });
}
async function syncDirectory(directory: string) {
  const handle = await fs.open(directory, constants.O_RDONLY);
  try { await handle.sync(); } finally { await handle.close(); }
}

/** A shared content-only pipeline for observed hooks. No grammar fallback and no
 * receipt is consumed until a selected semantic transport and store commit succeed. */
type ProcessOptions = ResolveWorkspaceOptions & { transport?: SemanticCaptureTransport; signal?: AbortSignal };
export async function processObservedCaptureQueue(store: ContextDeckStore, options: ProcessOptions = {}) {
  const root = home(options); await privateDir(root);
  // Serialize processors, not hook writers. No duplicate subscription request or
  // stale failure can overwrite another processor's successful receipt/status.
  return withLocalProjectLock(path.join(root, `processor-${localHash(store.deckDir)}`), options, () => processObservedUnlocked(store, options));
}
async function processObservedUnlocked(store: ContextDeckStore, options: ProcessOptions) {
  const root = home(options); await privateDir(root);
  const eventRoot = path.join(root, 'events'); await privateDir(eventRoot);
  const boardEvents = path.join(eventRoot, localHash(store.deckDir)); await privateDir(boardEvents);
  const keys = await names(boardEvents, 1000, /^[a-f0-9]{64}$/);
  const statusRoot = path.join(root, 'status'); await privateDir(statusRoot);
  const directory = path.join(statusRoot, localHash(store.deckDir)); await privateDir(directory);
  const result = { processed: 0, pending: 0, blocked: 0, ignored: 0 };
  const progress = path.join(root, 'progress'); await privateDir(progress);
  const progressFile = path.join(progress, `${localHash(store.deckDir)}.json`);
  const last = await readPrivate(progressFile).then(raw => JSON.parse(raw).last as string).catch(() => '');
  const found = keys.findIndex(k => k > last), start = found < 0 ? 0 : found;
  const selected = [...keys.slice(start), ...keys.slice(0, start)].slice(0, 20);
  for (const key of selected) {
    options.signal?.throwIfAborted();
    const turnDir = path.join(boardEvents, key);
    let digest = 'unreadable';
    const statusFile = path.join(directory, `${key}.json`);
    const status = async (state: keyof typeof result, reason: string) => {
      result[state]++;
      await writePrivate(statusFile, JSON.stringify({ status: state, reason, source: key, evidenceHash: digest, at: new Date().toISOString() }), 0o600);
    };
    try {
      const entries = await readTurn(turnDir, key, store.deckDir);
      if (!entries.length) continue;
      digest = localHash(JSON.stringify(entries.map(e => e.id).sort()));
      const prior = await fs.lstat(statusFile).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return null; throw e; });
      const saved = prior ? JSON.parse(await readPrivate(statusFile)) : null;
      if (saved?.status === 'blocked' && saved.evidenceHash === digest) { result.blocked++; continue; }
      for (const e of entries) verifyBinding(e.value, options);
      const normalized = batchFor(entries);
      if (normalized.state === 'ignored') { await status('ignored', 'Cancelled, failed or continued turn retained without decision extraction.'); continue; }
      if (normalized.state === 'pending') { await status('pending', 'Waiting for correlated prompt, final response and terminal hook.'); continue; }
      const batch = normalized.batch!;
      const revalidate = async () => {
        options.signal?.throwIfAborted();
        for (const e of entries) verifyBinding(e.value, options);
        const current = await readTurn(turnDir, key, store.deckDir);
        if (localHash(JSON.stringify(current.map(e => e.id).sort())) !== digest) throw new SecurityError('Observation evidence changed during extraction. Retry after reviewing the retained turn.');
      };
      const commitGuard = <T>(commit: () => Promise<T>) => withLocalProjectLock(entries[0].value.projectRoot, options, () => withLocalProjectLock(turnDir, options, commit));
      const consumed = await store.semanticCaptureConsumedCount(entries[0].value.board, batch.stream);
      if (consumed === batch.messages.length && saved?.status === 'processed' && saved.evidenceHash === digest) { result.processed++; continue; }
      if (consumed > 0) {
        // Store revalidates the full committed prefix even after crash/restart/undo.
        const { semanticCaptureInput, semanticInputHash } = await import('./semantic-capture.js');
        const input = semanticCaptureInput(batch, []);
        await commitGuard(() => store.commitSemanticCapture(entries[0].value.board, batch, { input, inputHash: semanticInputHash(input), extractorVersion: 'observation-replay-v1', output: { schemaVersion: 1, candidates: [] } }, revalidate));
        await status('processed', 'Already committed; evidence and receipt agree.'); continue;
      }
      if (!options.transport) { await status('pending', 'Select and verify a subscription semantic transport. Observations are retained; no decisions consumed.'); continue; }
      const selectedTransport = options.transport;
      const safeTransport: SemanticCaptureTransport = { ...selectedTransport, extract: async request => {
        try { return await selectedTransport.extract(request); } catch { throw new Error('Selected transport failed.'); }
      } };
      await extractAndCommitSemanticCapture(store, entries[0].value.board, batch, safeTransport, { signal: options.signal, revalidate, commitGuard });
      await status('processed', 'Committed with source origin preserved. Generic hook observations cannot attest human authorship.');
    } catch (error) {
      options.signal?.throwIfAborted();
      await status('blocked', observationError(error));
    }
  }
  if (selected.length) await writePrivate(progressFile, JSON.stringify({ last: selected.at(-1) }));
  return result;
}

function observationError(error: unknown): string {
  if (error instanceof SecurityError || error instanceof ValidationError || error instanceof ConflictError) return error.message.slice(0, 500);
  return 'Observation processing failed validation or extraction. Review the selected transport and retained source, then run capture retry.';
}

type StatusOptions = ResolveWorkspaceOptions & { deckDir?: string };
async function statusDirectories(root: string, kind: string, options: StatusOptions): Promise<string[]> {
  const base = path.join(root, kind); await privateDir(base);
  const scopes = options.deckDir ? [localHash(options.deckDir)] : await names(base, 1000, /^[a-f0-9]{64}$/);
  return scopes.map(scope => path.join(base, scope));
}
export async function observationStatus(options: StatusOptions = {}) {
  const root = home(options); await privateDir(root);
  const result: unknown[] = [];
  for (const kind of ['diagnostics', 'status']) for (const directory of await statusDirectories(root, kind, options)) {
    try {
      await privateDir(directory);
      for (const file of await names(directory, 1000)) {
        if (result.length >= 200) return [...result, { status: 'pending', reason: 'Showing the first 200 statuses. Select a workspace with capture status --dir; retained files contain the full record.' }];
        try { result.push(JSON.parse(await readPrivate(path.join(directory, file)))); }
        catch { result.push({ status: 'blocked', source: file.slice(0, -5), reason: 'Unreadable observation status. Run capture retry to recover processing status; source evidence is unchanged.' }); }
      }
    } catch { result.push({ status: 'blocked', source: path.basename(directory), reason: 'Observation status directory is unavailable. Check its ownership, mode and retention count.' }); }
  }
  return result;
}

/** Explicit retry releases blocked processing statuses, never observation evidence
 * or the canonical store's consumption receipts. */
export async function retryObservedCapture(options: StatusOptions = {}): Promise<number> {
  const root = home(options); await privateDir(root);
  let restored = 0;
  for (const directory of await statusDirectories(root, 'status', options)) {
    await privateDir(directory);
    // A retry cannot clear a status while its processor is publishing one.
    await withLocalProjectLock(path.join(root, `processor-${path.basename(directory)}`), options, async () => {
      for (const file of await names(directory, 1000)) {
        const status = await readPrivate(path.join(directory, file)).then(raw => JSON.parse(raw).status).catch(() => 'unreadable');
        if (!['blocked', 'unreadable'].includes(status)) continue;
        await fs.unlink(path.join(directory, file)); restored++;
      }
    });
  }
  return restored;
}
