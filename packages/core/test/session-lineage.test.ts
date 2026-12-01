import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { CodexLineageSession, type CodexLineage } from '../src/codex-lineage.js';
import { ContextDeckStore } from '../src/store.js';
import { configureObservationHistory, enrolledSessionExternalRef, saveLocalProject } from '../src/local-projects.js';
import { processSessionLineage, sessionLineageStatus, spoolSessionLineage } from '../src/session-lineage.js';
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true }); });
const metadata = (id: string, extra = {}) => ({ id, sessionId: id, cwd: '/synthetic', cliVersion: '0.172.0', parentThreadId: null, forkedFromId: null, source: 'cli', ...extra });
function inspect(child = metadata('child', { forkedFromId: 'parent' }), parent = metadata('parent'), changed?: object) {
  const s = new CodexLineageSession({ session: 'child', projectRoot: '/synthetic', codexHome: '/profile' });
  const sent: any[] = [];
  const results = [{ codexHome: '/profile', platformFamily: 'unix', platformOs: 'macos', userAgent: 'fixture' }, { thread: child }, ...(child.forkedFromId || child.parentThreadId ? [{ thread: parent }] : []), { thread: changed ?? child }, ...(child.forkedFromId || child.parentThreadId ? [{ thread: parent }] : [])];
  results.forEach((result, i) => s.accept(JSON.stringify({ id: i + 1, result }) + '\n', line => sent.push(line ? JSON.parse(line) : null)));
  return { result: s.result(), sent };
}
it('verifies fork, root and subagent metadata twice using only exact thread/read calls', () => {
  const { result, sent } = inspect(); expect(result.relationship).toBe('fork'); expect(result.parent?.id).toBe('parent');
  expect(sent.filter(x => x?.method === 'thread/read').map(x => x.params)).toEqual(['child', 'parent', 'child', 'parent'].map(threadId => ({ threadId, includeTurns: false })));
  expect(inspect(metadata('child')).result.relationship).toBe('root');
  expect(inspect(metadata('child', { sessionId: 'parent', parentThreadId: 'parent', source: { subAgent: { thread_spawn: { depth: 1, parent_thread_id: 'parent' } } } })).result.relationship).toBe('subagent');
});
it.each(['project', 'self', 'ambiguous', 'source', 'schema', 'changed'] as const)('rejects %s lineage without inferring a parent', kind => {
  const child = metadata('child', { forkedFromId: 'parent' });
  if (kind === 'self') child.forkedFromId = 'child' as any;
  if (kind === 'ambiguous') child.parentThreadId = 'parent' as any;
  if (kind === 'source') child.source = { subAgent: { thread_spawn: { depth: 1, parent_thread_id: 'other' } } } as any;
  if (kind === 'schema') delete (child as any).forkedFromId;
  expect(() => inspect(child, metadata('parent', kind === 'project' ? { cwd: '/another' } : {}), kind === 'changed' ? { ...child, cliVersion: '0.173.0' } : undefined)).toThrow();
});
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cdeck-lineage-')); roots.push(root);
  const project = path.join(root, 'project'), profile = path.join(root, 'profile'), deckDir = path.join(root, 'deck');
  for (const dir of [project, profile, deckDir]) await fs.mkdir(dir, { mode: 0o700 });
  const env = { ...process.env, CONTEXTDECK_HOME: path.join(root, 'home') };
  const store = new ContextDeckStore({ deckDir, projectRoot: project }); await store.createBoard({ slug: 'main', title: 'Synthetic' });
  const history = { contract: 'codex-app-server-v2' as const, binary: '/fixture/codex', codexHome: profile };
  const binding = await saveLocalProject({ projectRoot: project, deckDir, board: 'main', zeroFootprint: true, profiles: [{ harness: 'codex', id: 'test', transcriptRoot: profile, observation: { contract: 'codex-hooks-v1', history } }] }, { env });
  const ref = (id: string) => enrolledSessionExternalRef(binding, 'codex', 'test', id);
  const register = (id: string) => store.upsertHookSession({ board: 'main', externalRef: ref(id), harness: 'codex', defaultTitle: id, cwd: project, deferCursorCommit: true });
  const evidence = { contract: 'codex-app-server-v2', thread: metadata('child', { cwd: project, forkedFromId: 'parent' }), parent: metadata('parent', { cwd: project }), relationship: 'fork' } as CodexLineage;
  return { root, project, env, store, history, binding, ref, register, evidence };
}
it('retries a missing enrolled parent, links without inference, preserves cursors and deduplicates reopen', async () => {
  const f = await fixture(); const child = await f.register('child'); let calls = 0;
  await spoolSessionLineage(f.binding, 'test', 'child', { env: f.env });
  const options = { env: f.env, now: 1000, reader: async () => { calls++; return f.evidence; } };
  await processSessionLineage(f.store, options);
  expect((await sessionLineageStatus(f.store.deckDir, options))[0].status).toBe('pending');
  const parent = await f.register('parent');
  const before = await fs.readFile(path.join(f.store.runtimeDir, 'cursors', child.session.id + '.json')).catch(() => null);
  await processSessionLineage(f.store, { ...options, now: 62000 });
  const linked = await f.store.findSessionByExternalRef(f.ref('child'));
  expect(linked).toMatchObject({ parentSessionId: parent.session.id, branchReason: 'Codex fork from verified enrolled thread' });
  expect(await fs.readFile(path.join(f.store.runtimeDir, 'cursors', child.session.id + '.json')).catch(() => null)).toEqual(before);
  const rev = (await f.store.getSnapshot('main')).config.revision;
  await spoolSessionLineage(f.binding, 'test', 'child', options); await processSessionLineage(f.store, { ...options, now: 200000 });
  expect(calls).toBe(2); expect((await f.store.getSnapshot('main')).config.revision).toBe(rev);
  expect(await fs.readdir(f.project)).toEqual([]); expect(await f.store.listDecisions('main')).toEqual([]);
});
it('rejects conflicting parents and cycles atomically', async () => {
  const f = await fixture(); await f.register('parent'); await f.register('child'); await f.register('other');
  await f.store.reconcileSessionLineage('main', { childRef: f.ref('child'), parentRef: f.ref('parent'), relationship: 'fork' });
  await expect(f.store.reconcileSessionLineage('main', { childRef: f.ref('child'), parentRef: f.ref('other'), relationship: 'fork' })).rejects.toThrow('conflicts');
  await expect(f.store.reconcileSessionLineage('main', { childRef: f.ref('parent'), parentRef: f.ref('child'), relationship: 'fork' })).rejects.toThrow('cycle');
});
it('rejects a changed reader at commit even when enrollment revision is unchanged', async () => {
  const f = await fixture(); await f.register('parent'); const c = await f.register('child');
  await spoolSessionLineage(f.binding, 'test', 'child', { env: f.env });
  await processSessionLineage(f.store, { env: f.env, reader: async () => {
    await configureObservationHistory(f.project, 'test', { ...f.history, binary: '/different/codex' }, { env: f.env, expectedRevision: f.binding.revision }); return f.evidence;
  } });
  expect((await f.store.findSessionByExternalRef(f.ref('child')))?.parentSessionId).toBeNull();
  expect((await sessionLineageStatus(f.store.deckDir, { env: f.env }))[0].status).toBe('blocked');
});

it('retains a corrupt record without blocking other sessions and schedules oldest due requests fairly', async () => {
  const f = await fixture(); const calls: string[] = [];
  for (let i = 0; i < 6; i++) await spoolSessionLineage(f.binding, 'test', 'session' + i, { env: f.env });
  const base = path.join(f.env.CONTEXTDECK_HOME, 'session-lineage'); const dir = path.join(base, (await fs.readdir(base))[0]);
  await fs.writeFile(path.join(dir, '0'.repeat(64) + '.json'), '{partial', { mode: 0o600 });
  const reader = async (input: { session: string }) => { calls.push(input.session); throw Error('synthetic unavailable reader'); };
  await processSessionLineage(f.store, { env: f.env, reader, now: 1000 }); expect(calls).toHaveLength(4);
  const first = new Set(calls);
  await processSessionLineage(f.store, { env: f.env, reader, now: 62000 });
  expect(first.has(calls[4])).toBe(false); expect(first.has(calls[5])).toBe(false);
  expect(new Set(calls).size).toBe(6);
  expect((await sessionLineageStatus(f.store.deckDir, { env: f.env })).some(s => s.reason.includes('Unreadable retained'))).toBe(true);
});

it('backs off repeated blocked lineage failures', async () => {
  const f = await fixture(); let calls = 0;
  await spoolSessionLineage(f.binding, 'test', 'failing', { env: f.env });
  const reader = async () => { calls++; throw new Error('unavailable'); };
  await processSessionLineage(f.store, { env: f.env, reader, now: 1000 });
  expect(calls).toBe(1);
  // First retry is due at 60s (1000 + 60000 = 61000).
  await processSessionLineage(f.store, { env: f.env, reader, now: 62000 });
  expect(calls).toBe(2);
  // Second failure doubles backoff to 120s (62000 + 120000 = 182000), so 125000 is skipped.
  await processSessionLineage(f.store, { env: f.env, reader, now: 125000 });
  expect(calls).toBe(2);
  await processSessionLineage(f.store, { env: f.env, reader, now: 185000 });
  expect(calls).toBe(3);
});

it('durably spools a distinct session during metadata reads and serializes two processors', async () => {
  const f = await fixture(); await f.register('child'); await f.register('parent');
  await spoolSessionLineage(f.binding, 'test', 'child', { env: f.env });
  const calls: string[] = [];
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(r => { entered = r; }), gate = new Promise<void>(r => { release = r; });
  const options = { env: f.env, now: 1000, reader: async ({ session }: { session: string }) => {
    calls.push(session);
    if (session === 'child') { entered(); await gate; return f.evidence; }
    return { ...f.evidence, thread: metadata(session, { cwd: f.project }), parent: null, relationship: 'root' as const };
  } };
  const running = processSessionLineage(f.store, options);
  let second: Promise<void> | undefined;
  await started;
  try {
    await expect(spoolSessionLineage(f.binding, 'test', 'new-session', { env: f.env })).resolves.toBeUndefined();
    expect(await sessionLineageStatus(f.store.deckDir, options)).toContainEqual(expect.objectContaining({ session: 'new-session', status: 'pending' }));
    second = processSessionLineage(f.store, options);
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(calls).toEqual(['child']);
  } finally { release(); await running; await second; }
  expect(calls).toEqual(['child', 'new-session']);
  expect(await sessionLineageStatus(f.store.deckDir, options)).toEqual(expect.arrayContaining([
    expect.objectContaining({ session: 'child', status: 'linked' }),
    expect.objectContaining({ session: 'new-session' }),
  ]));
  expect((await f.store.findSessionByExternalRef(f.ref('child')))?.parentSessionId).toBe((await f.store.findSessionByExternalRef(f.ref('parent')))?.id);
});

it('does not reconcile or overwrite a lineage record replaced during metadata inspection', async () => {
  const f = await fixture(); await f.register('child'); await f.register('parent');
  await spoolSessionLineage(f.binding, 'test', 'child', { env: f.env });
  const base = path.join(f.env.CONTEXTDECK_HOME, 'session-lineage');
  const dir = path.join(base, (await fs.readdir(base))[0]);
  const file = path.join(dir, (await fs.readdir(dir)).find(n => n.endsWith('.json'))!);
  const original = JSON.parse(await fs.readFile(file, 'utf8'));
  const replacement = JSON.stringify({ ...original, status: 'obsolete', reason: 'Newer queue state', retryAt: 999999 });
  await processSessionLineage(f.store, { env: f.env, reader: async () => {
    await fs.writeFile(file, replacement); return f.evidence;
  } });
  expect((await f.store.findSessionByExternalRef(f.ref('child')))?.parentSessionId).toBeNull();
  expect(await fs.readFile(file, 'utf8')).toBe(replacement);
});
