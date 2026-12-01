import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import * as capture from '../src/capture-domain.js';
import { ContextDeckStore } from '../src/store.js';
import { saveLocalProject, localHash } from '../src/local-projects.js';
import { processCaptureQueue, spoolCaptureHook, retryAbandonedCapture } from '../src/capture-io.js';
vi.mock('../src/native-policy.js', () => ({ verifyNativeExecutable: async () => {} }));
const roots: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true }); });
async function setup() {
 const root = await fs.mkdtemp(path.join(os.tmpdir(), 'native-queue-')); roots.push(root);
 const project = path.join(root, 'project'), profile = path.join(root, 'profile'), home = path.join(root, 'authority'), deck = path.join(root, 'deck');
 for (const p of [project, profile, home, deck, path.join(home, 'native-launches')]) await fs.mkdir(p, { recursive: true, mode: 0o700 });
 await fs.writeFile(path.join(profile, 'hooks.json'), '{}');
 const native = { enrollmentId: crypto.randomUUID(), epoch: crypto.randomUUID(), profileRoot: profile, binary: '/synthetic', model: 'gpt-6-astra', reasoning: 'high', hooksHash: localHash('{}') };
 const launchId = crypto.randomUUID(); const env = { CONTEXTDECK_HOME: home, CONTEXTDECK_NATIVE_LAUNCH: launchId };
 const binding = await saveLocalProject({ projectRoot: project, deckDir: deck, board: 'main', zeroFootprint: true, profiles: [{ harness: 'codex', id: 'test', transcriptRoot: profile, native }] }, { env });
 await fs.writeFile(path.join(home, 'native-launches', launchId + '.json'), JSON.stringify({ launchId, ...native, bindingRevision: binding.revision, project, profile, permissionProfile: {}, startedAt: Date.now() - 1000 }));
 const store = new ContextDeckStore({ deckDir: deck, projectRoot: project, env }); await store.createBoard({ slug: 'main', title: 'Synthetic' });
 const transcript = path.join(profile, 'thread.jsonl');
 const payload = { cwd: project, session_id: 'thread', turn_id: 'turn', prompt: 'Use SQLite.', transcript_path: transcript, stop_hook_active: false };
 const lines = [
  { type: 'session_meta', payload: { id: 'thread', cwd: project, source: 'cli', cli_version: '0.164.0' } },
  { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn', turn_attribution: { turn_id: 'turn', root_turn_id: 'turn', turn_trigger: 'user' } } },
  { type: 'turn_context', payload: { turn_id: 'turn', cwd: project, approval_policy: 'never', permission_profile: {} } },
  { type: 'response_item', payload: { type: 'message', id: 'msg1', role: 'user', content: [{ type: 'input_text', text: payload.prompt }], internal_chat_message_metadata_passthrough: { turn_id: 'turn', content_item_kinds: ['user.text'], content_item_metadata: [{ provenance: { type: 'user' } }] } } },
  { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn' } },
 ].map((r, ordinal) => JSON.stringify({ ...r, ordinal }) + '\n');
 const spool = (event: string, patch = {}) => spoolCaptureHook('codex', 'test', event, { ...payload, ...patch, hook_event_name: event }, { env });
 return { root, home, store, env, transcript, lines, spool, binding, native, project, profile };
}
it('lost Stop schedules from the prompt, retries late completion and commits without another human message', async () => {
 const f = await setup(); await fs.writeFile(f.transcript, f.lines.slice(0, 4).join(''), { mode: 0o600 });
 await f.spool('UserPromptSubmit');
 await processCaptureQueue(f.store, { env: f.env, nowMs: 1000 });
 const names = (await fs.readdir(path.join(f.home, 'capture-spool'))).filter(n => n.endsWith('.status'));
 expect(names).toHaveLength(1);
 await fs.appendFile(f.transcript, f.lines[4]);
 expect((await processCaptureQueue(f.store, { env: f.env, nowMs: 100000 })).processed).toBe(1);
 expect((await f.store.listDecisions('main'))[0].status).toBe('accepted');
 expect((await fs.readdir(path.join(f.home, 'capture-spool'))).filter(n => n.endsWith('.json'))).toEqual([]);
});
it('duplicate identical delivery variants dedupe before finalization, including full queue replay', async () => {
 const f = await setup(); await fs.writeFile(f.transcript, f.lines.join(''), { mode: 0o600 });
 await f.spool('UserPromptSubmit'); await f.spool('UserPromptSubmit', { generation_id: 'delivery-variant' }); await f.spool('Stop');
 await processCaptureQueue(f.store, { env: f.env });
 expect(await f.store.listDecisions('main')).toHaveLength(1);
 await f.spool('UserPromptSubmit'); await f.spool('Stop'); await processCaptureQueue(f.store, { env: f.env });
 expect(await f.store.listDecisions('main')).toHaveLength(1);
});
it('999 abandoned prompt-only sessions reclaim capacity with evidence before the next normal turn', async () => {
 const f = await setup(); await fs.writeFile(f.transcript, f.lines.join(''), { mode: 0o600 });
 const initial = await f.spool('UserPromptSubmit');
 const dir = path.join(f.home, 'capture-spool'); const raw = JSON.parse(await fs.readFile(path.join(dir, initial.id + '.json'), 'utf8'));
 await fs.unlink(path.join(dir, initial.id + '.json'));
 // Durable hook records from 999 interrupted sessions at the last retry. None
 // has a Stop; every uncommitted witness must survive terminal disposition.
 for (let i = 0; i < 999; i++) {
  const entry = { ...raw, session: 'interrupted' + i, transcriptPath: path.join(f.root, 'profile', `missing${i}.jsonl`) };
  const name = localHash(JSON.stringify(entry)) + '.json';
  await fs.writeFile(path.join(dir, name), JSON.stringify(entry), { mode: 0o600 });
  await fs.writeFile(path.join(dir, name + '.status'), JSON.stringify({ status: 'pending', attempts: 31 }), { mode: 0o600 });
 }
 await f.spool('UserPromptSubmit');
 await expect(f.spool('Stop')).rejects.toThrow(/full/);
 for (let i = 0; i < 51; i++) await processCaptureQueue(f.store, { env: f.env, nowMs: Date.now() + 100000 });
 expect(await f.store.listDecisions('main')).toHaveLength(1);
 expect((await fs.readdir(dir)).filter(n => n.endsWith('.json'))).toHaveLength(0);
 const archived = await fs.readdir(path.join(f.home, 'capture-abandoned'));
 expect(archived).toHaveLength(999);
 const record = JSON.parse(await fs.readFile(path.join(f.home, 'capture-abandoned', archived[0]), 'utf8'));
 expect(record).toMatchObject({ status: 'abandoned', event: { prompt: 'Use SQLite.' } });
 expect((await f.spool('Stop')).status).toBe('spooled');
}, 60000);
it('late prompt delivery completes already observed terminal records, without a new native turn', async () => {
 const f = await setup(); await fs.writeFile(f.transcript, f.lines.join(''), { mode: 0o600 });
 await f.spool('Stop'); await processCaptureQueue(f.store, { env: f.env, nowMs: 1000 });
 expect(await f.store.listDecisions('main')).toHaveLength(0);
 await f.spool('UserPromptSubmit'); await processCaptureQueue(f.store, { env: f.env, nowMs: 100000 });
 expect(await f.store.listDecisions('main')).toHaveLength(1);
});
it('retains original human authority across a hook continuation and visibly abandons ambiguous steering', async () => {
 for (const origin of ['harness', 'user']) {
  const f = await setup(); const extra = JSON.parse(f.lines[3]); extra.ordinal = 4; extra.payload.id = 'msg2'; extra.payload.content[0].text = 'Use PostgreSQL.'; extra.payload.internal_chat_message_metadata_passthrough.content_item_metadata[0].provenance.type = origin;
  const end = JSON.parse(f.lines[4]); end.ordinal = 5;
  await fs.writeFile(f.transcript, f.lines.slice(0, 4).join('') + JSON.stringify(extra) + '\n' + JSON.stringify(end) + '\n', { mode: 0o600 });
  await f.spool('UserPromptSubmit'); await f.spool('Stop'); await processCaptureQueue(f.store, { env: f.env });
  const decisions = await f.store.listDecisions('main');
  if (origin === 'harness') { expect(decisions).toHaveLength(1); expect(decisions[0].title).toContain('SQLite'); }
  else { expect(decisions).toHaveLength(0); const retained = await fs.readdir(path.join(f.home, 'capture-abandoned')); expect(JSON.parse(await fs.readFile(path.join(f.home, 'capture-abandoned', retained[0]), 'utf8')).reason).toContain('steering'); }
 }
});
it('quarantines obsolete binding epochs, retains evidence for retry and never crosses a re-enrollment', async () => {
 const f = await setup(); await fs.writeFile(f.transcript, f.lines.join(''), { mode: 0o600 }); await f.spool('UserPromptSubmit');
 await saveLocalProject({ ...f.binding, profiles: f.binding.profiles.map(p => ({ ...p, native: { ...f.native, epoch: crypto.randomUUID() } })) }, { env: f.env });
 await processCaptureQueue(f.store, { env: f.env }); expect(await f.store.listDecisions('main')).toHaveLength(0);
 expect(await retryAbandonedCapture({ env: f.env })).toBe(1);
 await processCaptureQueue(f.store, { env: f.env }); expect(await f.store.listDecisions('main')).toHaveLength(0);
 expect(await fs.readdir(path.join(f.home, 'capture-abandoned'))).toHaveLength(1);
});

it('full queue restart and extractor/parser upgrade cannot reinterpret retired ignored text', async () => {
 const f = await setup(); const human = JSON.parse(f.lines[3]); human.payload.content[0].text = 'Thanks.';
 await fs.writeFile(f.transcript, f.lines.slice(0, 3).join('') + JSON.stringify(human) + '\n' + f.lines[4], { mode: 0o600 });
 await f.spool('UserPromptSubmit', { prompt: 'Thanks.' }); await f.spool('Stop');
 await processCaptureQueue(f.store, { env: f.env }); expect(await f.store.listDecisions('main')).toHaveLength(0);
 expect((await fs.readdir(path.join(f.home, 'capture-spool'))).filter(n => n.endsWith('.json'))).toHaveLength(0);
 vi.spyOn(capture, 'extractCaptureCandidates').mockReturnValue([{ title: 'Use SQLite', kind: 'decision', messageId: 'msg1', authority: true, evidence: [{ messageId: 'msg1', role: 'user', origin: 'human', sha256: 'a'.repeat(64), start: 0, end: 7 }] }]);
 const restarted = new ContextDeckStore({ deckDir: f.store.deckDir, projectRoot: f.project, env: f.env });
 const commit = restarted.commitCapture.bind(restarted);
 vi.spyOn(restarted, 'commitCapture').mockImplementation((board, batch, validate) => commit(board, { ...batch, parserVersion: 'synthetic-upgrade-v2' }, validate));
 await f.spool('UserPromptSubmit', { prompt: 'Thanks.', generation_id: 'new-delivery' }); await f.spool('Stop', { generation_id: 'new-delivery' });
 await processCaptureQueue(restarted, { env: f.env });
 expect(await restarted.listDecisions('main')).toHaveLength(0);
 expect((await fs.readdir(path.join(f.home, 'capture-spool'))).filter(n => n.endsWith('.json'))).toHaveLength(0);
});
