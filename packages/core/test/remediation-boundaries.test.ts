import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { afterEach, expect, it } from 'vitest';
import { ContextDeckStore, daemonDefinition, manageDaemon } from '../src/index.js';
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true }); });
async function fixture() { const root = await fs.mkdtemp(path.join(os.tmpdir(), 'remediation-')); roots.push(root); const store = new ContextDeckStore(root); await store.createBoard({ slug: 'main', title: 'Main' }); return { root, store }; }
it('keeps automatic costly jobs nonclaimable at the first worker interleaving, then permits an explicit request', async () => {
 const { store } = await fixture();
 for (const kind of ['video', 'audio', 'custom'] as const) {
  const media = await store.addMedia('main', { title: kind, kind });
  const { job } = await store.createRefreshJob('main', { artifactType: 'media', artifactId: media.id }, { type: 'system', label: 'auto-backfill' });
  expect(job.status).toBe('blocked');
  await expect(store.claimJob('main', { jobId: job.id, claimedBy: 'interleaving-worker' })).rejects.toThrow();
  const notice = (await store.getCoverageNotices('main')).find(n => n.artifactId === media.id)!;
  const requested = await store.createRefreshJob('main', { artifactType: 'media', artifactId: media.id, evaluationId: notice.evaluationId }, { type: 'human' });
  expect(requested.job.status).toBe('queued');
  expect(await store.claimJob('main', { jobId: job.id, claimedBy: 'authorized-worker' })).not.toBeNull();
 }
});
it('binds untagged and differently tagged supersession chains into both confirmation and refresh context', async () => {
 const { store } = await fixture();
 const a = await store.recordDecision('main', { title: 'A', tags: ['storage'] });
 const art = await store.upsertDiagram('main', { title: 'A view', content: 'graph TD; A-->B', basedOnDecisions: [a.id] });
 const b = await store.recordDecision('main', { title: 'B', supersedes: a.id, expectedSupersedesVersion: a.version ?? 1 });
 const first = (await store.getCoverageNotices('main'))[0];
 await store.acknowledgeCoverage('main', 'diagram', art.id, first.evaluationId);
 const c = await store.recordDecision('main', { title: 'C', supersedes: b.id, expectedSupersedesVersion: b.version ?? 1, tags: ['other'] });
 const second = (await store.getCoverageNotices('main'))[0]; expect(second.state).toBe('outdated'); expect(second.decisionIds).toContain(c.id);
 await store.recordDecision('main', { title: 'D', supersedes: c.id, expectedSupersedesVersion: c.version ?? 1, tags: ['other'] });
 await expect(store.acknowledgeCoverage('main', 'diagram', art.id, second.evaluationId)).rejects.toThrow('changed');
 await expect(store.acknowledgeCoverage('main', 'diagram', art.id, first.evaluationId)).rejects.toThrow('changed');
 await expect(store.createRefreshJob('main', { artifactType: 'diagram', artifactId: art.id, evaluationId: first.evaluationId })).rejects.toThrow('changed');
});
it('stamps successful diagram publication with exact coverage and retains explicit scope', async () => {
 const { store } = await fixture();
 const a = await store.recordDecision('main', { title: 'A', tags: ['storage'] });
 const art = await store.upsertDiagram('main', { title: 'View', content: 'graph TD; A-->B', basedOnDecisions: [a.id] });
 await store.acknowledgeCoverage('main', 'diagram', art.id, (await store.getCoverageNotices('main'))[0].evaluationId, ['storage', 'durability']);
 const notice = (await store.getCoverageNotices('main'))[0];
 const { job } = await store.createRefreshJob('main', { artifactType: 'diagram', artifactId: art.id, evaluationId: notice.evaluationId });
 const claim = await store.claimJob('main', { jobId: job.id, claimedBy: 'fixture' });
 const updated = await store.upsertDiagram('main', { id: art.id, title: art.title, content: 'graph TD; A-->C', jobId: job.id, leaseToken: claim!.leaseToken });
 expect(updated.coverage?.scopeTags).toEqual(['storage', 'durability']);
 expect(await store.getCoverageNotices('main')).toEqual([]);
});
it('requires correction and supersession target observations and groups compensated graph nodes', async () => {
 const { store } = await fixture();
 const a = await store.recordDecision('main', { title: 'A' });
 const proposed = await store.recordDecision('main', { title: 'B', status: 'proposed', supersedes: a.id, expectedSupersedesVersion: a.version ?? 1 });
 await expect(store.updateDecision('main', a.id, { title: 'Unobserved' })).rejects.toThrow();
 await store.updateDecision('main', a.id, { title: 'A corrected', expectedVersion: 1 });
 await expect(store.updateDecision('main', proposed.id, { status: 'accepted', expectedVersion: 1, expectedSupersedesVersion: 1 })).rejects.toThrow('target changed');
 const b = await store.updateDecision('main', proposed.id, { status: 'accepted', expectedVersion: 1, expectedSupersedesVersion: 2 });
 const before = await store.getCatchUp('main'); await store.ackReaderCursor('main', before.toRevision, { historyIdentity: before.historyIdentity });
 await store.undoDecision('main', b.id, b.version ?? 1);
 const changes = (await store.getCatchUp('main')).decisionsChanged;
 expect(changes.map(d => d.decisionId).sort()).toEqual([a.id, b.id].sort());
 expect(changes.find(d => d.decisionId === a.id)?.status).toBe('accepted');
});
it('passes only validated manager bus connection variables to systemctl, never to service execution', async () => {
 const { root, store } = await fixture(); const runtime = path.join(root, 'runtime'); await fs.mkdir(runtime, { mode: 0o700 });
 const entry = path.join(root, 'cli.js'); await fs.writeFile(entry, '// fixture');
 const managerEnv = { XDG_RUNTIME_DIR: runtime, DBUS_SESSION_BUS_ADDRESS: `unix:path=${runtime}/bus`, OPENAI_API_KEY: 'forbidden', LD_PRELOAD: '/forbidden' };
 const calls: NodeJS.ProcessEnv[] = [];
 const options = { home: root, deckDir: store.deckDir, entry, node: await fs.realpath(process.execPath), platform: 'linux', managerEnv, execute: async (_argv: string[], env: NodeJS.ProcessEnv) => { calls.push(env); return { ok: true, stdout: '', stderr: '' }; } };
 await manageDaemon('install', options); await manageDaemon('start', options); await manageDaemon('status', options); await manageDaemon('stop', options); await manageDaemon('uninstall', options);
 expect(calls.length).toBeGreaterThan(3);
 for (const env of calls) { expect(env.XDG_RUNTIME_DIR).toBe(runtime); expect(env.DBUS_SESSION_BUS_ADDRESS).toBe(managerEnv.DBUS_SESSION_BUS_ADDRESS); expect(env.OPENAI_API_KEY).toBeUndefined(); expect(env.LD_PRELOAD).toBeUndefined(); }
 expect(daemonDefinition(options).content).not.toContain('DBUS'); expect(daemonDefinition(options).content).not.toContain('XDG_RUNTIME');
 await expect(manageDaemon('status', { ...options, managerEnv: { ...managerEnv, DBUS_SESSION_BUS_ADDRESS: 'tcp:host=evil' } })).rejects.toThrow('bus');
});
it('clears claim-bound coverage for text, binary media and quizzes while preserving scope', async () => {
 const { store, root } = await fixture();
 const a = await store.recordDecision('main', { title: 'Storage policy', tags: ['storage'] });
 for (const kind of ['doc', 'video', 'audio'] as const) {
  const source = path.join(root, `${kind}.bin`); await fs.writeFile(source, `${kind} version one`);
  const item = await store.addMedia('main', { title: kind, kind, ...(kind === 'doc' ? { content: 'Version one' } : { sourceFilePath: source }), basedOnDecisions: [a.id] });
  let notice = (await store.getCoverageNotices('main')).find(n => n.artifactId === item.id)!;
  await store.acknowledgeCoverage('main', 'media', item.id, notice.evaluationId, ['storage', 'durability']);
  notice = (await store.getCoverageNotices('main')).find(n => n.artifactId === item.id)!;
  const { job } = await store.createRefreshJob('main', { artifactType: 'media', artifactId: item.id, evaluationId: notice.evaluationId });
  const claim = await store.claimJob('main', { jobId: job.id, claimedBy: 'fixture' });
  await fs.writeFile(source, `${kind} version two`);
  const updated = await store.updateMedia('main', item.id, { ...(kind === 'doc' ? { content: 'Version two' } : { sourceFilePath: source }), jobId: job.id, leaseToken: claim!.leaseToken });
  expect(updated.coverage?.scopeTags).toEqual(['storage', 'durability']);
  expect((await store.getCoverageNotices('main')).some(n => n.artifactId === item.id)).toBe(false);
 }
 const question = { id: 'q1', prompt: 'Storage policy?', type: 'true_false' as const, correctAnswer: 'true', explanation: 'Current policy', relatedDecisionIds: [a.id] };
 const quiz = await store.createQuiz('main', { title: 'Quiz', questions: [question], basedOnDecisions: [a.id] });
 const notice = (await store.getCoverageNotices('main')).find(n => n.artifactId === quiz.id)!;
 await store.acknowledgeCoverage('main', 'quiz', quiz.id, notice.evaluationId, ['storage', 'durability']);
 const { job } = await store.createRefreshJob('main', { artifactType: 'quiz', artifactId: quiz.id });
 const claim = await store.claimJob('main', { jobId: job.id, claimedBy: 'fixture' });
 const updated = await store.updateQuiz('main', quiz.id, { questions: [{ ...question, prompt: 'Updated storage policy?' }], jobId: job.id, leaseToken: claim!.leaseToken });
 expect(updated.coverage?.scopeTags).toEqual(['storage', 'durability']);
 expect((await store.getCoverageNotices('main')).some(n => n.artifactId === quiz.id)).toBe(false);
 const captured = (await store.ingestHumanText('main', 'captured-scope', 'Use WAL for storage.')).decisions[0];
 expect(captured.status).toBe('accepted'); expect(captured.tags).toEqual(['storage']);
 expect((await store.getCoverageNotices('main')).find(n => n.artifactId === quiz.id)?.decisionIds).toContain(captured.id);
});

it('rebases queued replacement references to the graph observed at claim after undo', async () => {
 const { store } = await fixture(); const a = await store.recordDecision('main', { title: 'A' });
 const art = await store.upsertDiagram('main', { title: 'View', content: 'graph TD; A-->B', basedOnDecisions: [a.id] });
 const b = await store.recordDecision('main', { title: 'B', supersedes: a.id, expectedSupersedesVersion: a.version ?? 1 });
 const { job } = await store.createRefreshJob('main', { artifactType: 'diagram', artifactId: art.id });
 expect(job.decisionsNow).toEqual([b.id]);
 await store.undoDecision('main', b.id, b.version ?? 1);
 const claim = await store.claimJob('main', { jobId: job.id, claimedBy: 'fixture' });
 expect(claim!.decisionsNow).toEqual([a.id]);
});

it('does not trust legacy numeric reader cursors or missing event history after rollback', async () => {
 const { store } = await fixture(); await store.recordDecision('main', { title: 'Current' });
 const report = await store.getCatchUp('main', { readerId: 'reader_fixture' });
 await store.ackReaderCursor('main', report.toRevision, { readerId: 'reader_fixture', historyIdentity: report.historyIdentity });
 const file = path.join(store.runtimeDir, 'readers', 'reader_fixture.yaml');
 await fs.writeFile(file, (await fs.readFile(file, 'utf8')).replace(/^\s+historyIdentity:.*\n/m, ''));
 expect((await store.getCatchUp('main', { readerId: 'reader_fixture' })).hasUnseen).toBe(true);
 const eventsFile = path.join(store.deckDir, 'boards/main/events.jsonl');
 const lines = (await fs.readFile(eventsFile, 'utf8')).trim().split('\n');
 await fs.writeFile(eventsFile, lines.slice(0, -1).join('\n') + '\n');
 await expect(store.getCatchUp('main', { readerId: 'reader_fixture' })).rejects.toThrow('incomplete');
});

it('surfaces incompatible negative commitments while allowing compatible scoped choices', async () => {
 const { store } = await fixture();
 const positive = (await store.ingestHumanText('main', 'positive-scope', 'Use Redis for caching.')).decisions[0];
 const negative = (await store.ingestHumanText('main', 'negative-scope', 'We will not use Redis for caching.')).decisions[0];
 expect(negative.status).toBe('proposed'); expect(negative.conflictsWith).toEqual([positive.id]);
 const compatible = (await store.ingestHumanText('main', 'compatible-scope', 'We will not use Memcached for caching.')).decisions[0];
 expect(compatible.status).toBe('accepted'); expect(compatible.title).toContain('not use');
});
