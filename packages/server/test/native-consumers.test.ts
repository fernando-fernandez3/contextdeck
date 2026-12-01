import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ failure: '' }));
// Synthetic transport only. Normal trust resolution, dispatch, jobs and publication
// execute unchanged. No live native binary or provider is admitted by this test.
vi.mock('../../core/src/native-policy.js', () => ({ verifyNativeExecutable: async () => {}, nativePolicyArgs: () => [] }));
vi.mock('../../core/src/native-config.js', () => ({ preflightNative: async () => ({ layers: [] }) }));
vi.mock('../../core/src/native-boundary.js', () => ({ verifyNativeBoundary: async () => {} }));
vi.mock('../../core/src/process.js', async original => ({ ...await original<any>(), executeSupervisedCommand: async (p: any) => {
 let prompt = '';
 const send = (text: string | null) => { if (text) { const r = JSON.parse(text); if (r.method === 'turn/start') prompt = r.params.input[0].text; } };
 const emit = (e: object) => p.onStdout(JSON.stringify(e) + '\n', send);
 const base = { stdout: '', stderr: '', code: 0, signal: null, ok: true, terminated: true, timedOut: false, aborted: false, stdoutTruncated: false, stderrTruncated: false };
 if (!p.onStdout) {
  // The reviewed exec predecessor returned these events directly to consumers.
  const text = p.stdin.includes('Current Mermaid:') ? 'flowchart TD\n    Human --> SQLite' : p.stdin.includes('Current Content:') ? '# Storage\n\nThe project uses SQLite for local storage.' : 'The project chose SQLite.';
  return { ...base, stdout: [{type:'thread.started',thread_id:'synthetic'},{type:'turn.started'},{type:'item.completed',item:{id:'answer',type:'agent_message',text}},{type:'turn.completed',usage:{input_tokens:1,cached_input_tokens:0,output_tokens:1}}].map(x=>JSON.stringify(x)).join('\n')+'\n' };
 }

 try {
  emit({ id: 1, result: {} }); emit({ id: 2, result: { thread: { id: 'synthetic', ephemeral: true }, model: 'gpt-6-astra', modelProvider: 'openai' } }); emit({ id: 3, result: { turn: { id: 'turn' } } });
  const text = state.failure === 'oversized' ? 'x'.repeat(190001) : prompt.includes('Current Mermaid:') ? 'flowchart TD\n    Human --> SQLite' : prompt.includes('Current Content:') ? '# Storage\n\nThe project uses SQLite for local storage.' : 'The project chose SQLite.';
  emit({ method: 'item/completed', params: { threadId: 'synthetic', turnId: 'turn', item: { id: 'comment', type: 'agentMessage', phase: 'commentary', text: 'PRIVATE TOOL EVENT MUST NOT PUBLISH' } } });
  if (state.failure !== 'commentary') emit({ method: 'item/completed', params: { threadId: 'synthetic', turnId: 'turn', item: { id: 'answer', type: 'agentMessage', phase: 'final_answer', text } } });
  if (state.failure !== 'incomplete') emit({ method: 'turn/completed', params: { threadId: 'synthetic', turn: { id: 'turn', status: state.failure === 'interrupted' ? 'interrupted' : 'completed' } } });
  return { ...base, stdoutTruncated: state.failure === 'truncated' };
 } catch { return { ...base, ok: false, aborted: true }; }
} }));
vi.mock('@contextdeck/core', async original => ({ ...await original<any>(), verifyNativeExecutable: async () => {}, runNativeEphemeral: (await import('../../core/src/native-runner.js')).runNativeEphemeral }));
import { ContextDeckStore, saveBoardBinding, trustRunnerConfig } from '@contextdeck/core';
import { dispatchAnnotationToLocalRunner } from '../src/runner.js';
import { runSeamlessBackfill } from '../src/backfill.js';
const roots: string[] = [];
afterEach(async () => { state.failure = ''; for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true }); });
async function setup() {
 const root = await fs.mkdtemp(path.join(os.tmpdir(), 'native-consumer-')); roots.push(root);
 const home = path.join(root, 'authority'), project = path.join(root, 'project'), deckDir = path.join(root, 'deck'), scratchRoot = path.join(home, 'native-runs');
 for (const p of [home, project, deckDir, scratchRoot]) await fs.mkdir(p, { recursive: true, mode: 0o700 });
 const env = { HOME: root, CONTEXTDECK_HOME: home, PATH: process.env.PATH };
 const authFile = path.join(home, 'auth.json');
 await fs.writeFile(authFile, JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: `e30.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')}.synthetic`, id_token: 'synthetic', account_id: 'test', refresh_token: 'must-not-copy' } }), { mode: 0o600 });
 await fs.writeFile(path.join(home, 'runners.yaml'), JSON.stringify({ enabled: true, defaultHarness: 'codex', runners: { codex: { binary: process.execPath, native: { authFile, scratchRoot }, modes: { question: { model: 'gpt-6-astra', reasoning: 'high' }, backfill: { model: 'gpt-6-astra', reasoning: 'high' } } } } }), { mode: 0o600 });
 await trustRunnerConfig({ env });
 const store = new ContextDeckStore({ deckDir, projectRoot: project, env }); await store.createBoard({ slug: 'main', title: 'Synthetic' });
 await saveBoardBinding({ boardSlug: 'main', projectPath: project, deckDir, env });
 const old = await store.recordDecision('main', { title: 'Use PostgreSQL.' });
 const doc = await store.addMedia('main', { kind: 'doc', title: 'Storage', content: '# Storage\n\nThe project uses PostgreSQL.', basedOnDecisions: [old.id] });
 const diagram = await store.upsertDiagram('main', { kind: 'mermaid', title: 'Flow', content: 'flowchart TD\n    Human --> PostgreSQL', basedOnDecisions: [old.id] });
 await store.recordDecision('main', { title: 'Use SQLite.', supersedes: old.id, expectedSupersedesVersion: old.version ?? 1 });
 const annotation = await store.createAnnotation('main', { kind: 'question', lens: 'brief', prompt: 'Which database?' });
 return { store, env, annotation, doc, diagram };
}
it('normal annotation, document and Mermaid consumers publish only validated final content and complete jobs', async () => {
 const f = await setup();
 await dispatchAnnotationToLocalRunner({ ...f, boardSlug: 'main', annotationId: f.annotation.id, broadcast: () => {} });
 expect.soft((await f.store.listAnnotations('main'))[0]).toMatchObject({ status: 'answered', response: 'The project chose SQLite.' });
 const tasks: Promise<unknown>[] = [];
 await runSeamlessBackfill({ ...f, boardSlug: 'main', triggerReason: 'synthetic', broadcast: () => {}, onTrackTask: task => tasks.push(task) }); await Promise.all(tasks);
 expect.soft((await f.store.listMedia('main'))[0].content).toBe('# Storage\n\nThe project uses SQLite for local storage.');
 expect.soft((await f.store.listDiagrams('main'))[0].content).toBe('flowchart TD\n    Human --> SQLite');
 expect((await f.store.listJobs('main')).filter(j => j.artifactId === f.doc.id || j.artifactId === f.diagram.id).every(j => j.status === 'done')).toBe(true);
});
it.each(['commentary', 'interrupted', 'incomplete', 'truncated', 'oversized'])('normal consumers refuse %s stream publication', async failure => {
 const f = await setup(); state.failure = failure;
 await dispatchAnnotationToLocalRunner({ ...f, boardSlug: 'main', annotationId: f.annotation.id, broadcast: () => {} });
 expect((await f.store.listAnnotations('main'))[0].status).toBe('error');
 const tasks: Promise<unknown>[] = [];
 await runSeamlessBackfill({ ...f, boardSlug: 'main', triggerReason: 'synthetic', broadcast: () => {}, onTrackTask: task => tasks.push(task) }); await Promise.all(tasks);
 expect((await f.store.listMedia('main'))[0].content).toBe(f.doc.content);
 expect((await f.store.listDiagrams('main'))[0].content).toBe(f.diagram.content);
 expect((await f.store.listJobs('main')).some(j => j.status === 'done')).toBe(false);
});
