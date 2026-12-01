import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { ContextDeckStore, extractCaptureCandidates, parseCaptureTranscript, saveLocalProject, resolveWorkspace, spoolCaptureHook, processCaptureQueue, readCaptureFile, type CaptureMessage } from '../src/index.js';
// Synthetic adapter fixtures only. Production capability remains fail-closed.
vi.mock('../src/capture-capabilities.js', () => ({ nativeCaptureLimitation: () => null }));
const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true }); });
async function fixture() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'continuous-capture-')); dirs.push(dir);
  const repo = path.join(dir, 'repo'); const profile = path.join(dir, 'profile'); const deckDir = path.join(dir, 'deck');
  for (const d of [repo, profile, deckDir]) await fs.mkdir(d);
  const env = { ...process.env, CONTEXTDECK_HOME: path.join(dir, 'home') };
  const store = new ContextDeckStore({ deckDir, projectRoot: repo, env });
  await store.createBoard({ slug: 'main', title: 'Main', setAsDefault: true });
  await saveLocalProject({ projectRoot: repo, deckDir, board: 'main', zeroFootprint: true, profiles: [{ harness: 'claude-code', id: 'test', transcriptRoot: profile }] }, { env });
  return { dir, repo, profile, store, env };
}
it('keeps capture receipts auditable without reporting bookkeeping as unseen changes', async () => {
  const { store } = await fixture();
  await store.ingestHumanText('main', 'request_noise_01', 'Thanks for the explanation.');
  const empty = await store.getCatchUp('main', { readerId: 'reader_capture' });
  expect(empty.unseenCount).toBe(0);
  expect(empty.hasUnseen).toBe(false);
  const decision = (await store.ingestHumanText('main', 'request_noise_02', 'Use SQLite.')).decisions[0];
  const changes = await store.getCatchUp('main', { readerId: 'reader_capture' });
  expect(changes.decisionsChanged.map(change => change.decisionId)).toEqual([decision.id]);
  expect(changes.unseenCount).toBe(1);
  expect(changes.otherChanges.some(change => change.kind === 'capture.received')).toBe(false);
  expect((await store.getSnapshot('main')).events.filter(event => event.kind === 'capture.received')).toHaveLength(2);
});
it('distinguishes real commitments from identical assistant/tool/synthetic/quoted/hypothetical content', () => {
  const human: CaptureMessage = { id: 'a', role: 'user', origin: 'human', text: 'Use SQLite for storage.', branch: 'main' };
  expect(extractCaptureCandidates([human])).toHaveLength(1);
  for (const patch of [{ role: 'assistant', origin: 'assistant' }, { role: 'tool', origin: 'tool' }, { origin: 'synthetic' }, { origin: 'unknown' }, { text: '> Use SQLite for storage.' }, { text: 'If we decide later, use SQLite.' }, { text: '"Use SQLite for storage."' }, { text: 'user: Use SQLite for storage.' }, { text: 'Use SQLite, she said.' }, { text: 'Use SQLite is one option.' }, { text: 'Use SQLite for now but choose Postgres later.' }, { text: 'Decision needs approval from legal.' }]) {
    expect(extractCaptureCandidates([{ ...human, ...patch } as CaptureMessage])).toEqual([]);
  }
  expect(extractCaptureCandidates([{ ...human, text: 'Decision: use SQLite for storage.' }])).toHaveLength(1);
  const proposal = { ...human, id: 'b', role: 'assistant' as const, origin: 'assistant' as const, text: 'I recommend Use SQLite for storage.' };
  const approval = { ...human, id: 'c', text: 'Yes, do that.' };
  const contextual = extractCaptureCandidates([proposal, approval]);
  expect(contextual[0].evidence.map(e => e.messageId)).toEqual(['c', 'b']);
  expect(extractCaptureCandidates([{ ...proposal, text: 'The user approved SQLite.' }])).toEqual([]);
});
it('requires exact human hook witnesses, rejects malformed ranges and handles partial tails', () => {
  const line = JSON.stringify({ type: 'user', sessionId: 'session01', uuid: 'message01', message: { content: 'Use SQLite.' } });
  expect(extractCaptureCandidates(parseCaptureTranscript('claude-code', line + '\n', 'session01', []))).toEqual([]);
  expect(extractCaptureCandidates(parseCaptureTranscript('claude-code', line + '\n{"partial"', 'session01', ['Use SQLite.']))).toHaveLength(0);
  expect(() => parseCaptureTranscript('claude-code', line + '\ninvalid\n', 'session01', [])).toThrow('Malformed');
  expect(() => parseCaptureTranscript('claude-code', line + '\n', 'other', [])).toThrow('session mismatch');
});
it('commits receipts and decisions together, honors current toggle, replays without resurrecting undo', async () => {
  const { store } = await fixture();
  await store.updateBoard('main', { automaticallyAcceptCapturedDecisions: false });
  const [first, second] = await Promise.all([store.ingestHumanText('main', 'request0001', 'Use SQLite.'), store.ingestHumanText('main', 'request0001', 'Use SQLite.')]);
  expect([first.replay, second.replay].sort()).toEqual([false, true]);
  const d = (first.decisions[0] ?? second.decisions[0]); expect(d.status).toBe('proposed');
  expect(d.provenance?.evidence[0].origin).toBe('human');
  await store.undoDecision('main', d.id, 1);
  await store.updateBoard('main', { automaticallyAcceptCapturedDecisions: true });
  expect((await store.ingestHumanText('main', 'request0001', 'Use SQLite.')).replay).toBe(true);
  expect((await store.getSnapshot('main')).decisions[0].status).toBe('rejected');
  await expect(store.ingestHumanText('main', 'request0001', 'Use Postgres.')).rejects.toThrow('rewritten');
});
it('resolves questions into accepted decisions and retains evidence', async () => {
  const { store } = await fixture();
  const question = (await store.ingestHumanText('main', 'request0002', 'Which database should we use?')).questions[0];
  const decision = (await store.ingestHumanText('main', 'request0003', 'Use SQLite.')).decisions[0];
  const resolved = await store.resolveOpenQuestion('main', question.id, 1, decision.id);
  expect(resolved.resolutionDecisionId).toBe(decision.id); expect(resolved.provenance).toEqual(question.provenance);
});
it('routes mapped projects without touching their filesystem and processes witnessed Stop input', async () => {
  const { repo, profile, env, store } = await fixture();
  const before = await fs.readdir(repo);
  expect(resolveWorkspace({ cwd: repo, env }).deckDir).toBe(store.deckDir);
  const transcript = path.join(profile, 'session01.jsonl');
  const payload = { cwd: repo, session_id: 'session01', prompt_id: 'native-prompt-01', stop_hook_active: false, transcript_path: transcript, prompt: 'Use SQLite.' };
  await spoolCaptureHook('claude-code', 'test', 'UserPromptSubmit', { ...payload, hook_event_name: 'UserPromptSubmit' }, { env });
  await fs.writeFile(transcript, JSON.stringify({ type: 'user', cwd: repo, sessionId: 'session01', message: { content: payload.prompt } }) + '\n');
  await spoolCaptureHook('claude-code', 'test', 'Stop', { ...payload, hook_event_name: 'Stop' }, { env });
  expect(await processCaptureQueue(store, { env })).toEqual({ processed: 1, blocked: 0 });
  expect((await store.getSnapshot('main')).decisions[0].status).toBe('accepted');
  expect(await fs.readdir(repo)).toEqual(before);
});
it('rejects profile escapes, symlinks, replaced binding and ambiguous roots', async () => {
  const { repo, profile, dir, env, store } = await fixture();
  const external = path.join(dir, 'outside.jsonl'); await fs.writeFile(external, '{}\n');
  await fs.symlink(external, path.join(profile, 'escape.jsonl'));
  await expect(readCaptureFile(path.join(profile, 'escape.jsonl'), profile)).rejects.toThrow();
  await expect(readCaptureFile(external, profile)).rejects.toThrow();
  expect(await spoolCaptureHook('cursor', 'test', 'stop', { hook_event_name: 'stop', workspace_roots: [repo, profile] }, { env })).toEqual({ status: 'ignored' });
  const payload = { cwd: repo, session_id: 'session01', transcript_path: path.join(profile, 'session01.jsonl'), hook_event_name: 'Stop' };
  await spoolCaptureHook('claude-code', 'test', 'Stop', payload, { env });
  await saveLocalProject({ projectRoot: repo, deckDir: store.deckDir, board: 'main', zeroFootprint: true, profiles: [] }, { env });
  expect(await processCaptureQueue(store, { env })).toEqual({ processed: 0, blocked: 1 });
});
it('accepts late human evidence without duplicating prior receipts or resetting message identity', async () => {
  const { store } = await fixture();
  const batch = { stream: 'late', sourceIdentity: 'source01', parserVersion: 'v1', harness: 'claude-code', profile: 'test', session: 'session01', messages: [{ id: 'message01', role: 'user' as const, origin: 'unknown' as const, text: 'Use SQLite.', branch: 'main' }] };
  expect((await store.commitCapture('main', batch)).decisions).toHaveLength(0);
  const evidenced = { ...batch, parserVersion: 'v2', messages: [{ ...batch.messages[0], origin: 'human' as const }] };
  expect((await store.commitCapture('main', evidenced)).decisions).toHaveLength(1);
  expect((await store.commitCapture('main', evidenced)).replay).toBe(true);
});
it('keeps two clones and linked worktrees separately bound and rejects account collisions', async () => {
  const { repo, profile, dir, env, store } = await fixture();
  const other = path.join(dir, 'other'); const nested = path.join(repo, 'nested');
  await fs.mkdir(other); await fs.mkdir(nested); await fs.writeFile(path.join(nested, '.git'), 'gitdir: fixture');
  expect(() => resolveWorkspace({ cwd: nested, env })).toThrow();
  expect(await spoolCaptureHook('claude-code', 'test', 'Stop', { cwd: other, session_id: 'session01', transcript_path: path.join(profile, 'session01.jsonl'), hook_event_name: 'Stop' }, { env })).toEqual({ status: 'ignored' });
  const { localHash } = await import('../src/local-projects.js');
  await saveLocalProject({ projectRoot: repo, deckDir: store.deckDir, board: 'main', zeroFootprint: true, profiles: [{ harness: 'cursor', id: 'test', transcriptRoot: profile, accountHash: localHash('fixture@example.invalid') }] }, { env });
  await expect(spoolCaptureHook('cursor', 'test', 'stop', { workspace_roots: [repo], conversation_id: 'session01', transcript_path: path.join(profile, 'session01.jsonl'), hook_event_name: 'stop', user_email: 'other@example.invalid' }, { env })).rejects.toThrow('account');
  expect(await spoolCaptureHook('cursor', 'test', 'stop', { workspace_roots: [repo], conversation_id: 'session01', transcript_path: null, hook_event_name: 'stop', user_email: 'fixture@example.invalid' }, { env })).toEqual({ status: 'ignored' });
});
it('rejects oversized, FIFO, parent-link and replacement sources without consuming input', async () => {
  const { profile, dir, store } = await fixture();
  const file = path.join(profile, 'source.jsonl'); await fs.writeFile(file, 'x'.repeat(100));
  await expect(readCaptureFile(file, profile, 50)).rejects.toThrow('oversized');
  const { execFileSync } = await import('node:child_process');
  const fifo = path.join(profile, 'pipe'); execFileSync('/usr/bin/mkfifo', [fifo]);
  await expect(readCaptureFile(fifo, profile)).rejects.toThrow('Unsafe');
  await fs.symlink(dir, path.join(profile, 'linked'));
  await expect(readCaptureFile(path.join(profile, 'linked', 'data'), profile)).rejects.toThrow('symlink');
  const batch = { stream: 'replace', sourceIdentity: 'source01', parserVersion: 'v1', harness: 'codex', profile: 'test', session: 'session01', messages: [{ id: 'a', role: 'user' as const, origin: 'human' as const, text: 'Use SQLite.', branch: 'main' }] };
  await store.commitCapture('main', batch);
  await expect(store.commitCapture('main', { ...batch, sourceIdentity: 'source02' })).rejects.toThrow('replaced');
  await expect(store.commitCapture('main', { ...batch, messages: [] })).rejects.toThrow('truncated');
  expect((await store.listDecisions('main')).length).toBe(1);
});
it('recognizes documented Codex envelopes and reports unknown Cursor serialization', () => {
  const raw = [ { type: 'session_meta', payload: { id: 'session01' } }, { type: 'event_msg', payload: { type: 'user_message', message: 'Use SQLite.' } }, { type: 'event_msg', payload: { type: 'user_message', message: 'Use Redis.', source: 'hook' } } ].map(record => JSON.stringify(record)).join('\n') + '\n';
  expect(extractCaptureCandidates(parseCaptureTranscript('codex', raw, 'session01', ['Use SQLite.', 'Use Redis.']))).toHaveLength(0);
  expect(() => parseCaptureTranscript('cursor', 'user: Use SQLite.\n', 'session01', ['Use SQLite.'])).toThrow();
});
it('exposes explicit replacement conflicts and revalidates setting changes inside the transaction', async () => {
  const { store } = await fixture();
  const a = (await store.ingestHumanText('main', 'commit-first', 'Use SQLite.')).decisions[0];
  const b = (await store.ingestHumanText('main', 'commit-second', 'Use Postgres instead of SQLite.')).decisions[0];
  expect(b.supersedes).toBe(a.id); expect(b.status).toBe('accepted');
  const conflicting = (await store.ingestHumanText('main', 'commit-third', 'Use MySQL instead of SQLite.')).decisions[0];
  expect(conflicting.status).toBe('proposed'); expect(conflicting.conflictsWith).toContain(b.id);
  await store.updateBoard('main', { automaticallyAcceptCapturedDecisions: false });
  expect((await store.ingestHumanText('main', 'commit-fourth', 'Use WAL.')).decisions[0].status).toBe('proposed');
});

it('recovers capture entities, receipt and events together at journal fault boundaries', async () => {
 for (const stage of ['after-rename-1', 'after-renames', 'after-event', 'after-board-commit']) {
  const { store } = await fixture();
  process.env.CONTEXTDECK_FAULT = stage;
  try { await expect(store.ingestHumanText('main', 'crash-receipt', 'Use SQLite.')).rejects.toThrow(/fault/i); }
  finally { delete process.env.CONTEXTDECK_FAULT; }
  const replay = await store.ingestHumanText('main', 'crash-receipt', 'Use SQLite.');
  expect(replay.replay).toBe(true);
  const snapshot = await store.getSnapshot('main'); expect(snapshot.decisions).toHaveLength(1);
  expect(snapshot.events.filter(e => e.kind === 'capture.received')).toHaveLength(1);
 }
});
it('keeps verified Cursor discovery evidence after successful capture consumption', async () => {
 const { repo, profile, env, store } = await fixture();
 await saveLocalProject({ projectRoot: repo, deckDir: store.deckDir, board: 'main', zeroFootprint: true, profiles: [{ harness: 'cursor', id: 'cursor-fixture', transcriptRoot: profile }] }, { env });
 const transcript = path.join(profile, 'cursor.jsonl');
 const common = { workspace_roots: [repo], conversation_id: 'cursor-session', generation_id: 'turn-one', transcript_path: transcript, prompt: 'Use SQLite.' };
 await fs.writeFile(transcript, JSON.stringify({ conversation_id: 'cursor-session', role: 'user', content: common.prompt }) + '\n');
 await spoolCaptureHook('cursor', 'cursor-fixture', 'beforeSubmitPrompt', { ...common, hook_event_name: 'beforeSubmitPrompt' }, { env });
 await spoolCaptureHook('cursor', 'cursor-fixture', 'stop', { ...common, hook_event_name: 'stop' }, { env });
 expect((await processCaptureQueue(store, { env })).blocked).toBe(1);
 expect(await store.listDecisions('main')).toEqual([]);
 const { discoverCaptureSessions } = await import('../src/index.js');
 expect((await discoverCaptureSessions(repo, { env })).map(session => session.nativeId)).toEqual(['cursor-session']);
});
it('proposes a conflicting commitment about the same explicit topic without replacing its authority', async () => {
 const { store } = await fixture();
 const accepted = (await store.ingestHumanText('main', 'topic-first', 'Use SQLite for storage.')).decisions[0];
 const conflict = (await store.ingestHumanText('main', 'topic-second', 'Use Postgres for storage.')).decisions[0];
 expect(conflict.status).toBe('proposed'); expect(conflict.conflictsWith).toEqual([accepted.id]);
 expect((await store.listDecisions('main')).find(d => d.id === accepted.id)?.status).toBe('accepted');
});

it('retries a late source and late witness without another Stop, retires nondecisions and dedupes receipts', async () => {
 const { repo, profile, env, store } = await fixture();
 const transcript = path.join(profile, 'late.jsonl');
 const payload = { cwd: repo, session_id: 'late-session', prompt_id: 'late-prompt', transcript_path: transcript, stop_hook_active: false };
 await spoolCaptureHook('claude-code', 'test', 'Stop', { ...payload, hook_event_name: 'Stop' }, { env });
 expect(await processCaptureQueue(store, { env, nowMs: 0 })).toEqual({ processed: 0, blocked: 0 });
 await spoolCaptureHook('claude-code', 'test', 'UserPromptSubmit', { ...payload, hook_event_name: 'UserPromptSubmit', prompt: 'Thanks for explaining.' }, { env });
 await fs.writeFile(transcript, '{"sessionId":');
 expect(await processCaptureQueue(store, { env, nowMs: 1000 })).toEqual({ processed: 0, blocked: 0 });
 await fs.writeFile(transcript, JSON.stringify({ sessionId: 'late-session', cwd: repo }) + '\n');
 expect(await processCaptureQueue(store, { env, nowMs: 3000 })).toEqual({ processed: 1, blocked: 0 });
 expect(await fs.readdir(path.join(env.CONTEXTDECK_HOME, 'capture-spool'))).toEqual([]);
 await spoolCaptureHook('claude-code', 'test', 'Stop', { ...payload, hook_event_name: 'Stop' }, { env });
 expect(await fs.readdir(path.join(env.CONTEXTDECK_HOME, 'capture-spool'))).toEqual([]);
 expect(await store.listDecisions('main')).toEqual([]);
});
it('corroborates native project metadata and rejects continuation authority', async () => {
 const { repo, profile, env, store, dir } = await fixture();
 const transcript = path.join(profile, 'routing.jsonl');
 const payload = { cwd: repo, session_id: 'route-session', prompt_id: 'route-prompt', transcript_path: transcript, stop_hook_active: false, prompt: 'Use SQLite.' };
 await fs.writeFile(transcript, JSON.stringify({ type: 'user', sessionId: 'route-session', cwd: dir, message: { content: payload.prompt } }) + '\n');
 for (const hook_event_name of ['UserPromptSubmit', 'Stop']) await spoolCaptureHook('claude-code', 'test', hook_event_name, { ...payload, hook_event_name }, { env });
 expect((await processCaptureQueue(store, { env })).blocked).toBe(1);
 expect(await store.listDecisions('main')).toEqual([]);
 await fs.writeFile(transcript, JSON.stringify({ sessionId: 'route-session', cwd: repo }) + '\n');
 for (const hook_event_name of ['UserPromptSubmit', 'Stop']) await spoolCaptureHook('claude-code', 'test', hook_event_name, { ...payload, prompt_id: 'continuation', stop_hook_active: true, hook_event_name }, { env });
 await processCaptureQueue(store, { env });
 expect(await store.listDecisions('main')).toEqual([]);
});
it('processes over 1000 ordinary turns without retaining prompt witnesses', async () => {
 const { repo, profile, env, store } = await fixture();
 const transcript = path.join(profile, 'long.jsonl');
 await fs.writeFile(transcript, JSON.stringify({ sessionId: 'long-session', cwd: repo }) + '\n' + ' '.repeat(5 * 1024 * 1024));
 for (let i = 0; i < 1001; i++) {
  const payload = { cwd: repo, session_id: 'long-session', prompt_id: `prompt-${i}`, transcript_path: transcript, stop_hook_active: false, prompt: `Thanks for explanation ${i}.` };
  for (const hook_event_name of ['UserPromptSubmit', 'Stop']) await spoolCaptureHook('claude-code', 'test', hook_event_name, { ...payload, hook_event_name }, { env });
  expect((await processCaptureQueue(store, { env })).processed).toBe(1);
 }
 expect(await fs.readdir(path.join(env.CONTEXTDECK_HOME, 'capture-spool'))).toEqual([]);
 expect(await store.listDecisions('main')).toEqual([]);
}, 180000);

it.each(['blocked', 'backoff'])('does not let 20 %s Stop entries starve later eligible capture', async state => {
  const { repo, profile, env, store } = await fixture();
  const transcript = path.join(profile, 'fairness.jsonl');
  await fs.writeFile(transcript, JSON.stringify({ sessionId: 'fairness', cwd: repo }) + '\n');
  for (let i = 0; i < 21; i++) {
    const payload = { cwd: repo, session_id: 'fairness', prompt_id: `prompt-${i}`, stop_hook_active: false, transcript_path: transcript, prompt: 'Use SQLite.' };
    await spoolCaptureHook('claude-code', 'test', 'UserPromptSubmit', { ...payload, hook_event_name: 'UserPromptSubmit' }, { env });
    await spoolCaptureHook('claude-code', 'test', 'Stop', { ...payload, hook_event_name: 'Stop' }, { env });
  }
  // Preserve actual directory enumeration order; the last Stop must survive the work budget.
  const spool = path.join(env.CONTEXTDECK_HOME, 'capture-spool');
  const stops: string[] = [];
  for await (const file of await fs.opendir(spool)) {
    if (JSON.parse(await fs.readFile(path.join(spool, file.name), 'utf8')).event === 'stop') stops.push(file.name);
  }
  for (const name of stops.slice(0, 20)) await fs.writeFile(path.join(spool, `${name}.status`), JSON.stringify(state === 'blocked' ? { status: 'blocked' } : { status: 'pending', nextAt: Date.now() + 60000 }));
  expect((await processCaptureQueue(store, { env })).processed).toBe(1);
  expect((await store.getSnapshot('main')).decisions).toHaveLength(1);
  expect(await fs.readdir(path.join(env.CONTEXTDECK_HOME, 'capture-receipts'))).toHaveLength(2);
  expect((await processCaptureQueue(store, { env })).processed).toBe(0);
});
