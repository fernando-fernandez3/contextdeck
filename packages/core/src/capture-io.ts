import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { findLocalProject, readLocalProject, withLocalProjectLock, localHash, enrolledSessionExternalRef, assertCanonicalOwnedDirectory, type LocalProject } from './local-projects.js';
import { resolveContextDeckHome, type ResolveWorkspaceOptions } from './workspace.js';
import { atomicWriteFile } from './txn.js';
import { SecurityError } from './errors.js';
import { nativeCaptureLimitation } from './capture-capabilities.js';
import type { CaptureMessage } from './capture-domain.js';
import type { ContextDeckStore } from './store.js';
import { nativeInitialState, parseNativeRecords, finalizeNativeTurns } from './native-parser.js';
import { readNativeIncrement } from './native-reader.js';
import { verifyNativeExecutable } from './native-policy.js';
import { spoolObservedHook, processObservedCaptureQueue } from './observed-capture.js';
import { processSessionLineage } from './session-lineage.js';

const HookEventSchema = z.object({
  bindingRevision: z.string(), projectRoot: z.string(), deckDir: z.string(), board: z.string(),
  harness: z.enum(['claude-code', 'codex', 'cursor']), profile: z.string(), session: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  event: z.enum(['prompt', 'stop']), transcriptPath: z.string().max(2000),
  prompt: z.string().max(16000).optional(), generation: z.string().max(160).optional(),
  accountHash: z.string().optional(),
  promptId: z.string().max(160).optional(), turnId: z.string().max(160).optional(), branch: z.string().max(160).optional(), continuation: z.boolean().optional(),
  nativeLaunchId: z.string().uuid().optional(),
}).strict();
type HookEvent = z.infer<typeof HookEventSchema>;
const spoolDir = (options: ResolveWorkspaceOptions) => path.join(resolveContextDeckHome(options), 'capture-spool');

async function boundedNames(directory: string): Promise<string[]> {
  const dir = await fs.opendir(directory).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error; });
  if (!dir) return [];
  const names: string[] = [];
  for await (const entry of dir) { names.push(entry.name); if (names.length >= 2000) break; }
  return names;
}

export async function readCaptureFile(file: string, root: string, maxBytes = 4 * 1024 * 1024, prefixOnly = false): Promise<{ text: string; identity: string }> {
  assertCanonicalOwnedDirectory(root);
  const absolute = path.resolve(file);
  if (!absolute.startsWith(root + path.sep) || await fs.realpath(path.dirname(absolute)) !== path.dirname(absolute)) throw new SecurityError('Transcript is outside its bound profile or crosses a symlink.');
  const st = await fs.lstat(absolute);
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || (!prefixOnly && st.size > maxBytes) || (process.getuid && st.uid !== process.getuid())) throw new SecurityError('Unsafe or oversized transcript source.');
  const handle = await fs.open(absolute, fsSync.constants.O_RDONLY | fsSync.constants.O_NOFOLLOW | fsSync.constants.O_NONBLOCK);
  try {
    const opened = await handle.stat();
    if (opened.ino !== st.ino || opened.dev !== st.dev || !opened.isFile() || (!prefixOnly && opened.size > maxBytes)) throw new SecurityError('Transcript changed while opening.');
    const buffer = Buffer.alloc(maxBytes + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (!prefixOnly && bytesRead > maxBytes) throw new SecurityError('Transcript read limit exceeded.');
    const after = await fs.lstat(absolute);
    if (after.ino !== opened.ino || after.dev !== opened.dev || await fs.realpath(path.dirname(absolute)) !== path.dirname(absolute)) throw new SecurityError('Transcript source changed while reading.');
    return { text: buffer.subarray(0, bytesRead).toString('utf8'), identity: localHash(`${opened.dev}:${opened.ino}:${opened.birthtimeMs}`) };
  } finally { await handle.close(); }
}

/** Hook work is limited to a bounded owner-only event write. It never opens transcripts or runs models. */
export async function spoolCaptureHook(harness: string, profileId: string, event: string, payload: Record<string, unknown>, options: ResolveWorkspaceOptions = {}): Promise<{ status: 'spooled' | 'ignored'; id?: string }> {
  const isCursor = harness === 'cursor';
  const promptEvent = isCursor ? 'beforeSubmitPrompt' : 'UserPromptSubmit';
  const stopEvent = isCursor ? 'stop' : 'Stop';
  if (![promptEvent, stopEvent, ...(isCursor ? ['afterAgentResponse'] : [])].includes(event) || payload.hook_event_name !== event || payload.is_background_agent === true) return { status: 'ignored' };
  const roots = isCursor ? payload.workspace_roots : [payload.cwd];
  if (!Array.isArray(roots) || roots.length !== 1 || typeof roots[0] !== 'string') return { status: 'ignored' };
  const binding = findLocalProject(roots[0], options);
  if (!binding) return { status: 'ignored' };
  const profile = binding.profiles.find(p => p.harness === harness && p.id === profileId);
  if (!profile) return { status: 'ignored' };
  if (profile.observation) return spoolObservedHook(binding, profile.id, event, payload, options);
  if (event === 'afterAgentResponse') return { status: 'ignored' };
  const nativeLaunchId = (options.env ?? process.env).CONTEXTDECK_NATIVE_LAUNCH;
  if (harness === 'codex' && (!profile.native || !nativeLaunchId || payload.agent_id || payload.agent_type)) return { status: 'ignored' };
  if (profile.accountHash && (typeof payload.user_email !== 'string' || localHash(payload.user_email) !== profile.accountHash)) throw new SecurityError('Capture account scope does not match.');
  if (typeof payload.transcript_path !== 'string') return { status: 'ignored' };
  const entry = HookEventSchema.parse({
    bindingRevision: binding.revision, projectRoot: binding.projectRoot, deckDir: binding.deckDir, board: binding.board,
    harness, profile: profile.id, session: isCursor ? payload.conversation_id : payload.session_id,
    event: event === promptEvent ? 'prompt' : 'stop', transcriptPath: payload.transcript_path,
    ...(event === promptEvent ? { prompt: payload.prompt } : {}),
    ...(typeof payload.prompt_id === 'string' ? { promptId: payload.prompt_id } : {}),
    ...(typeof payload.turn_id === 'string' ? { turnId: payload.turn_id } : {}),
    ...(typeof payload.branch_id === 'string' ? { branch: payload.branch_id } : {}),
    ...(event === stopEvent ? { continuation: payload.stop_hook_active !== false || Number(payload.loop_count ?? 0) > 0 } : {}),
    ...(typeof payload.generation_id === 'string' ? { generation: payload.generation_id } : {}),
    ...(profile.accountHash ? { accountHash: profile.accountHash } : {}),
    ...(harness === 'codex' ? { nativeLaunchId } : {}),
  });
  if (entry.event === 'prompt' && !entry.prompt) return { status: 'ignored' };
  const directory = spoolDir(options);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  assertCanonicalOwnedDirectory(directory);
  const id = localHash(JSON.stringify(entry));
  const receipt = path.join(resolveContextDeckHome(options), 'capture-receipts', `${id}.json`);
  if (fsSync.existsSync(path.join(directory, `${id}.json`)) || fsSync.existsSync(receipt)) return { status: 'spooled', id };
  const entries = await boundedNames(directory);
  if (entries.filter(n => n.endsWith('.json')).length >= 1000) {
    await atomicWriteFile(path.join(directory, 'overflow.status'), JSON.stringify({ status: 'blocked', reason: 'Capture spool is full. Process pending events or explicitly retry blocked ranges.' }), 0o600);
    throw new Error('Capture spool is full. Run cdeck capture process and inspect capture status.');
  }
  await fs.rm(path.join(directory, 'overflow.status'), { force: true });
  try {
    const handle = await fs.open(path.join(directory, `${id}.json`), 'wx', 0o600);
    try { await handle.writeFile(JSON.stringify(entry)); await handle.sync(); } finally { await handle.close(); }
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  if (isCursor) {
    // Discovery survives spool consumption. This private registration contains references only,
    // never the human prompt, and remains scoped to the approved binding revision and profile.
    const registry = path.join(resolveContextDeckHome(options), 'capture-sessions');
    await fs.mkdir(registry, { recursive: true, mode: 0o700 }); assertCanonicalOwnedDirectory(registry);
    const registrationId = localHash(`${binding.revision}:${entry.profile}:${entry.session}`);
    const destination = path.join(registry, `${registrationId}.json`);
    if (!fsSync.existsSync(destination)) {
      if ((await boundedNames(registry)).length >= 1000) throw new Error('Capture session registry is full. Review old registrations.');
      try { const handle = await fs.open(destination, 'wx', 0o600); try { await handle.writeFile(JSON.stringify({ ...entry, prompt: undefined, event: 'stop' })); await handle.sync(); } finally { await handle.close(); } }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    }
  }
  return { status: 'spooled', id };
}

/** Native Claude hooks carry prompt_id through Stop. Transcript text is never used to
 * identify a human turn. The source header independently corroborates project/session.
 * Other serializers remain unsupported until their origin contract can be verified. */
export async function processCaptureQueue(store: ContextDeckStore, options: ResolveWorkspaceOptions & { nowMs?: number; signal?: AbortSignal } = {}): Promise<{ processed: number; blocked: number; observationError?: string; lineageError?: string }> {
  // Metadata routing is independent of subscription consent and semantic receipts.
  let lineageError: string | undefined;
  await processSessionLineage(store, options).catch(() => { options.signal?.throwIfAborted(); lineageError = 'Session lineage storage is unavailable. Check capture status --dir and private directory permissions.'; });
  let observationError: string | undefined;
  const observed = await processObservedCaptureQueue(store, options).catch(() => {
    options.signal?.throwIfAborted();
    observationError = 'Ordinary observation storage is unavailable. Check capture status and private directory permissions. Protected capture was processed separately.';
    return { processed: 0, blocked: 1 };
  });
  const directory = spoolDir(options);
  const receipts = path.join(resolveContextDeckHome(options), 'capture-receipts');
  await fs.mkdir(receipts, { recursive: true, mode: 0o700 }); assertCanonicalOwnedDirectory(receipts);
  const now = options.nowMs ?? Date.now();
  const entries: { name: string; value: HookEvent }[] = [];
  for (const name of (await boundedNames(directory)).filter(n => /^[a-f0-9]{64}\.json$/.test(n))) {
    const raw = await readCaptureFile(path.join(directory, name), directory, 32768).catch(() => null);
    if (!raw) continue;
    try { const value = HookEventSchema.parse(JSON.parse(raw.text)); if (value.deckDir === store.deckDir) entries.push({ name, value }); }
    catch { await atomicWriteFile(path.join(directory, `${name}.status`), JSON.stringify({ status: 'blocked', reason: 'Invalid capture event' }), 0o600); }
  }
  let processed = observed.processed; let blocked = observed.blocked;
  const sameTurn = (a: HookEvent, b: HookEvent) => a.bindingRevision === b.bindingRevision && a.harness === b.harness && a.profile === b.profile && a.session === b.session && a.transcriptPath === b.transcriptPath && a.promptId === b.promptId && a.turnId === b.turnId && a.generation === b.generation && a.branch === b.branch;
  const retire = async (entry: { name: string; value: HookEvent }) => {
    // Durable discovery/receipt identity is separate from transient witnesses. No prompt text.
    await atomicWriteFile(path.join(receipts, entry.name), JSON.stringify({ session: entry.value.session, promptId: entry.value.promptId, processedAt: now }) + '\n', 0o600);
    await fs.rm(path.join(directory, entry.name), { force: true });
    await fs.rm(path.join(directory, `${entry.name}.status`), { force: true });
  };
  const abandoned = path.join(resolveContextDeckHome(options), 'capture-abandoned');
  let retainedCount: number | undefined;
  const abandon = async (entry: { name: string; value: HookEvent }, reason: string, attempts: number) => {
    await fs.mkdir(abandoned, { recursive: true, mode: 0o700 }); assertCanonicalOwnedDirectory(abandoned);
    retainedCount ??= (await fs.readdir(abandoned)).filter(n => n.endsWith('.json')).length;
    if (retainedCount >= 10000 && !fsSync.existsSync(path.join(abandoned, entry.name))) {
      await atomicWriteFile(path.join(directory, entry.name + '.status'), JSON.stringify({ status: 'blocked', reason: 'Retained capture evidence limit reached (10000). Export and review retained evidence before retrying.', attempts, at: now }) + '\n', 0o600);
      return;
    }
    if (!fsSync.existsSync(path.join(abandoned, entry.name))) retainedCount++;
    // Retain the full uncommitted witness privately, separate from active capacity.
    // No automatic evidence GC: an explicit retry can restore this exact event.
    await atomicWriteFile(path.join(abandoned, entry.name), JSON.stringify({ version: 1, status: 'abandoned', reason, attempts, at: now, event: entry.value }) + '\n', 0o600);
    await atomicWriteFile(path.join(receipts, entry.name), JSON.stringify({ status: 'abandoned', session: entry.value.session, retainedEvidence: entry.name, at: now }) + '\n', 0o600);
    await fs.rm(path.join(directory, entry.name), { force: true });
    await fs.rm(path.join(directory, `${entry.name}.status`), { force: true });
  };
  let attempted = 0;
  for (const entry of entries.filter(e => e.value.event === 'stop' || e.value.harness === 'codex')) {
    const { name, value } = entry;
    if (!fsSync.existsSync(path.join(directory, name))) continue;
    const statusFile = path.join(directory, `${name}.status`);
    const status = JSON.parse(await fs.readFile(statusFile, 'utf8').catch(() => '{}'));
    if (status.status === 'blocked') { blocked++; if (value.harness === 'codex') await abandon(entry, status.reason ?? 'Previously blocked native range', status.attempts ?? 0); continue; }
    if (status.nextAt > now) continue;
    if (attempted >= 20) break;
    attempted++;
    try {
      await withLocalProjectLock(value.projectRoot, options, async () => {
        const binding = readLocalProject(value.projectRoot, options);
        if (!binding || binding.revision !== value.bindingRevision || binding.deckDir !== store.deckDir || binding.board !== value.board) throw new SecurityError('Capture binding changed after enqueue.');
        const profile = binding.profiles.find(p => p.harness === value.harness && p.id === value.profile);
        if (!profile || profile.accountHash !== value.accountHash) throw new SecurityError('Capture profile changed.');
        if (value.harness === 'codex') {
          const native = profile.native;
          if (!native || !value.nativeLaunchId || !value.turnId) throw new SecurityError('Codex capture requires protected enrollment and a native launch.');
          const launchRoot = path.join(resolveContextDeckHome(options), 'native-launches');
          const launch = JSON.parse((await readCaptureFile(path.join(launchRoot, `${value.nativeLaunchId}.json`), launchRoot, 32768)).text);
          if (launch.launchId !== value.nativeLaunchId || launch.enrollmentId !== native.enrollmentId || launch.epoch !== native.epoch || launch.bindingRevision !== binding.revision || launch.project !== binding.projectRoot || launch.profile !== native.profileRoot || launch.binary !== native.binary || launch.hooksHash !== native.hooksHash) throw new SecurityError('Native enrollment or authority epoch changed.');
          await verifyNativeExecutable(native.binary);
          const hooks = await readCaptureFile(path.join(native.profileRoot, 'hooks.json'), native.profileRoot, 32768);
          if (localHash(hooks.text) !== native.hooksHash) throw new SecurityError('Native observer changed after enrollment.');
          const st = await fs.stat(value.transcriptPath);
          if (st.birthtimeMs < launch.startedAt) throw new SecurityError('Resumed or imported native source is unsupported.');
          const stream = `native:${native.enrollmentId}:${binding.projectRoot}:${store.deckDir}:${value.session}`;
          const previous = await store.readNativeCaptureState(value.board, stream) ?? nativeInitialState();
          const source = await readNativeIncrement(value.transcriptPath, profile.transcriptRoot, previous);
          let next = parseNativeRecords(previous, source.chunk, { session: value.session, project: binding.projectRoot, permissionProfile: launch.permissionProfile });
          const related = entries.filter(e => e.value.harness === 'codex' && e.value.nativeLaunchId === value.nativeLaunchId && e.value.session === value.session && e.value.transcriptPath === value.transcriptPath && e.value.bindingRevision === value.bindingRevision);
          const witnesses = [...new Map(related.filter(e => e.value.event === 'prompt').map(e => [JSON.stringify([e.value.turnId, e.value.prompt]), { turnId: e.value.turnId!, prompt: e.value.prompt! }])).values()];
          next = finalizeNativeTurns(next, witnesses);
          Object.assign(next, { offset: source.offset, prefixHash: source.prefixHash, sourceIdentity: source.sourceIdentity });
          await store.commitCapture(value.board, { stream, sourceIdentity: source.sourceIdentity, harness: 'codex', profile: native.enrollmentId, session: value.session, sessionExternalRef: enrolledSessionExternalRef(binding, 'codex', value.profile, value.session), parserVersion: 'codex-0.164-v1', finalizedNative: true, messages: next.messages, nativeState: next }, async () => {
            await readNativeIncrement(value.transcriptPath, profile.transcriptRoot, next, true);
            if (localHash((await readCaptureFile(path.join(native.profileRoot, 'hooks.json'), native.profileRoot, 32768)).text) !== native.hooksHash) throw new SecurityError('Native observer changed before commit.');
          });
          for (const item of related.filter(e => next.terminalIds.includes(e.value.turnId!))) await retire(item);
          if (!next.terminalIds.includes(value.turnId)) throw new Error('Waiting for complete native records and matching prompt witness.');
          return;
        }
        const limitation = nativeCaptureLimitation(value.harness);
        if (limitation) throw new SecurityError(limitation);
        if (value.harness !== 'claude-code') throw new SecurityError(`Unsupported ${value.harness} native origin contract. Use portable ingest; discovery remains available.`);
        if (!value.promptId) throw new SecurityError('Unsupported hook without native prompt_id. Use portable ingest.');
        const related = entries.filter(e => sameTurn(e.value, value));
        if (related.some(e => e.value.event === 'stop' && e.value.continuation)) {
          for (const item of related) await retire(item);
          return;
        }
        const prompts = related.filter(e => e.value.event === 'prompt');
        if (!prompts.length) throw new Error('Waiting for the matching native prompt witness.');
        if (prompts.length !== 1) throw new SecurityError('Ambiguous native prompt identity.');
        // Read a bounded header, so long sessions do not permanently stop capture at 4 MiB.
        const source = await readCaptureFile(value.transcriptPath, profile.transcriptRoot, 65536, true);
        const records = source.text.slice(0, source.text.lastIndexOf('\n') + 1).split('\n').filter(Boolean).map(line => JSON.parse(line));
        const metadata = records.find(r => r.sessionId && r.cwd);
        if (!metadata) throw new Error('Waiting for complete native source session/project metadata.');
        if (metadata.sessionId !== value.session || typeof metadata.cwd !== 'string' || await fs.realpath(metadata.cwd) !== binding.projectRoot) throw new SecurityError('Native source project/session mismatch.');
        if (profile.accountHash) throw new SecurityError('Native source account metadata contract is unverified. Use portable ingest.');
        const prompt = prompts[0].value;
        const message: CaptureMessage = { id: value.promptId, promptId: value.promptId, ...(value.turnId ? { turnId: value.turnId } : {}), ...(value.generation ? { generationId: value.generation } : {}), role: 'user', origin: 'human', text: prompt.prompt!, branch: value.branch ?? value.promptId };
        // One native prompt per stream: replay identity survives witness GC and parser upgrades.
        await store.commitCapture(value.board, { stream: localHash(`${store.deckDir}:${value.projectRoot}:${profile.transcriptRoot}:${value.harness}:${value.profile}:${value.accountHash ?? ''}:${value.session}:${message.branch}:${message.id}`), sourceIdentity: source.identity, harness: value.harness, profile: value.profile, session: value.session, parserVersion: 'claude-hook-prompt-v2', messages: [message] }, async () => {
          const current = await readCaptureFile(value.transcriptPath, profile.transcriptRoot, 65536, true);
          if (current.identity !== source.identity || !current.text.startsWith(source.text)) throw new SecurityError('Transcript changed before capture commit.');
        });
        for (const item of related) await retire(item);
      });
      processed++;
    } catch (error) {
      const attempts = (status.attempts ?? 0) + 1;
      const terminal = error instanceof SecurityError || attempts >= (value.harness === 'codex' ? 32 : 12);
      if (terminal) blocked++;
      if (terminal && value.harness === 'codex') {
        await abandon(entry, error instanceof Error ? error.message : 'Native capture failed', attempts);
        continue;
      }
      await atomicWriteFile(statusFile, JSON.stringify({ status: terminal ? 'blocked' : 'pending', attempts, nextAt: now + Math.min(30_000, 250 * 2 ** attempts), reason: error instanceof Error ? error.message : 'Capture failed', at: now }) + '\n', 0o600);
    }
  }
  return { processed, blocked, ...(observationError ? { observationError } : {}), ...(lineageError ? { lineageError } : {}) };
}

export async function discoverCaptureSessions(projectRoot: string, options: ResolveWorkspaceOptions = {}) {
  const binding = readLocalProject(projectRoot, options);
  if (!binding) return [];
  const directory = path.join(resolveContextDeckHome(options), 'capture-sessions'); const result: Array<{ nativeId: string; harness: 'cursor'; createdAt: string }> = [];
  const names = await boundedNames(directory).catch(() => []);
  for (const name of names.filter(n => /^[a-f0-9]{64}\.json$/.test(n)).slice(0, 1000)) {
    const source = await readCaptureFile(path.join(directory, name), directory, 32768);
    const value = HookEventSchema.parse(JSON.parse(source.text));
    if (value.harness !== 'cursor' || value.projectRoot !== binding.projectRoot || value.bindingRevision !== binding.revision || !binding.profiles.some(p => p.id === value.profile && p.harness === 'cursor' && p.accountHash === value.accountHash)) continue;
    const stat = await fs.stat(path.join(directory, name));
    if (!result.some(r => r.nativeId === value.session)) result.push({ nativeId: value.session, harness: 'cursor', createdAt: stat.birthtime.toISOString() });
  }
  return result;
}

/** Explicit recovery of retained terminal evidence; never fabricates a new prompt. */
export async function retryAbandonedCapture(options: ResolveWorkspaceOptions = {}): Promise<number> {
  const home = resolveContextDeckHome(options); const directory = spoolDir(options);
  const abandoned = path.join(home, 'capture-abandoned');
  await fs.mkdir(directory, { recursive: true, mode: 0o700 }); assertCanonicalOwnedDirectory(directory);
  let restored = 0;
  for (const name of (await boundedNames(abandoned)).filter(n => /^[a-f0-9]{64}\.json$/.test(n))) {
    if ((await boundedNames(directory)).filter(n => n.endsWith('.json')).length >= 1000) break;
    if (fsSync.existsSync(path.join(directory, name))) continue;
    const receipt = JSON.parse(await fs.readFile(path.join(home, 'capture-receipts', name), 'utf8').catch(() => '{}'));
    if (receipt.status !== 'abandoned') continue;
    const archive = JSON.parse((await readCaptureFile(path.join(abandoned, name), abandoned, 65536)).text);
    const event = HookEventSchema.parse(archive.event);
    if (localHash(JSON.stringify(event)) + '.json' !== name) throw new SecurityError('Retained capture evidence identity changed.');
    await atomicWriteFile(path.join(directory, name), JSON.stringify(event) + '\n', 0o600);
    await fs.rm(path.join(directory, name + '.status'), { force: true }); restored++;
  }
  return restored;
}
