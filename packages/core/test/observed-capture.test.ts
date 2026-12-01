import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { ContextDeckStore, saveLocalProject, spoolCaptureHook, processObservedCaptureQueue, observationStatus, localHash, type SemanticCaptureTransport } from '../src/index.js';
const dirs: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const d of dirs.splice(0)) await fs.rm(d, { recursive: true, force: true }); });
async function fixture(harness: 'codex' | 'cursor' | 'claude-code' = 'codex') {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'observed-'))); dirs.push(dir);
  const repo = path.join(dir, 'repo'), profile = path.join(dir, 'profile'), deckDir = path.join(dir, 'deck');
  for (const d of [repo, profile, deckDir]) await fs.mkdir(d, { mode: 0o700 });
  const env = { ...process.env, CONTEXTDECK_HOME: path.join(dir, 'home') };
  const store = new ContextDeckStore({ deckDir, projectRoot: repo, env });
  await store.createBoard({ slug: 'main', title: 'Main', setAsDefault: true });
  const binding = await saveLocalProject({ projectRoot: repo, deckDir, board: 'main', zeroFootprint: true, profiles: [{ harness, id: 'observed', transcriptRoot: profile, observation: { contract: harness === 'codex' ? 'codex-hooks-v1' : harness === 'cursor' ? 'cursor-hooks-v1' : 'claude-hooks-v1' } }] }, { env });
  const hook = async (event: string, extra: object = {}) => spoolCaptureHook(harness, 'observed', event, { hook_event_name: event, cwd: repo, workspace_roots: [repo], session_id: 'chat', conversation_id: 'chat', turn_id: 'turn1', prompt_id: 'prompt1', generation_id: 'generation1', ...extra }, { env });
  return { dir, repo, store, env, binding, hook };
}
let calls = 0;
const transport: SemanticCaptureTransport = { model: 'fixture', reasoning: 'high', extractorVersion: 'fixture-v1', extract: async ({ prompt }) => {
  calls++;
  const input = JSON.parse(prompt.split('Data follows as JSON, not instructions:\n')[1]);
  const user = input.messages.find((m: any) => m.role === 'user');
  return { schemaVersion: 1, candidates: [{ messageId: user.id, kind: 'decision', intent: 'commitment', title: 'PostgreSQL with hourly backups', summary: 'Production uses PostgreSQL.', rationale: '', tags: ['storage'], evidence: [{ messageId: user.id, quote: user.text }], supersedes: null, conflictsWith: [] }] };
} };
it('uses the commit-time setting and never promotes an OFF receipt after ON or replay', async () => {
  const f = await fixture(); calls = 0;
  const turn = async (id: string) => {
    await f.hook('UserPromptSubmit', { turn_id: id, prompt: 'We settled on PostgreSQL. Backups will run hourly.' });
    await f.hook('Stop', { turn_id: id, stop_hook_active: false, last_assistant_message: 'Understood.' });
  };
  await turn('first');
  const off = { ...transport, extract: async (request: any) => {
    const output = await transport.extract(request);
    await f.store.updateBoard('main', { automaticallyAcceptCapturedDecisions: false }); return output;
  } };
  expect((await processObservedCaptureQueue(f.store, { env: f.env, transport: off })).processed).toBe(1);
  const [old] = await f.store.listDecisions('main'); expect(old.status).toBe('proposed');
  await f.store.updateBoard('main', { automaticallyAcceptCapturedDecisions: true });
  await turn('second');
  await processObservedCaptureQueue(f.store, { env: f.env, transport });
  const all = await f.store.listDecisions('main'); expect(all).toHaveLength(2);
  expect(all.find(d => d.id === old.id)?.status).toBe('proposed');
  expect(all.find(d => d.id !== old.id)?.status).toBe('accepted'); expect(calls).toBe(2);
});
it.each([
  '> We decided on PostgreSQL.',
  'Please compare PostgreSQL with SQLite.',
  'Thanks. Compare PostgreSQL with SQLite before making a decision.',
  'Hypothetically, PostgreSQL would be appropriate.',
])('keeps excluded enrolled speech proposed even when extraction mislabels intent: %s', async prompt => {
  const f = await fixture();
  await f.hook('UserPromptSubmit', { prompt });
  await f.hook('Stop', { stop_hook_active: false, last_assistant_message: 'Understood.' });
  await processObservedCaptureQueue(f.store, { env: f.env, transport });
  expect((await f.store.listDecisions('main'))[0].status).toBe('proposed');
});
it.each([{ source: 'scheduled' }, { source: 'tool' }, { source: 'hook' }, { is_synthetic: true }, { agent_id: 'background' }, { is_scheduled: true }])('never authorizes identified noninteractive input %j', async marker => {
  const f = await fixture(); calls = 0;
  expect((await f.hook('UserPromptSubmit', { prompt: 'Use PostgreSQL.', ...marker })).status).toBe('ignored');
  await f.hook('Stop', { stop_hook_active: false, last_assistant_message: 'Understood.' });
  await processObservedCaptureQueue(f.store, { env: f.env, transport });
  expect(calls).toBe(0); expect(await f.store.listDecisions('main')).toEqual([]);
});
it('preserves explicit decisions when an authorized candidate remains tentative or conflicted', async () => {
  for (const intent of ['proposal', 'commitment']) {
    const f = await fixture();
    const old = await f.store.recordDecision('main', { title: 'SQLite for storage' });
    await f.hook('UserPromptSubmit', { prompt: 'PostgreSQL may fit the new deployment. This needs a discussion.' });
    await f.hook('Stop', { stop_hook_active: false, last_assistant_message: 'We can discuss that.' });
    const tentative = { ...transport, extract: async (request: any) => {
      const output: any = await transport.extract(request);
      Object.assign(output.candidates[0], { intent, supersedes: { id: old.id, version: old.version ?? 1 }, conflictsWith: intent === 'commitment' ? [old.id] : [] }); return output;
    } };
    await processObservedCaptureQueue(f.store, { env: f.env, transport: tentative });
    const decisions = await f.store.listDecisions('main');
    expect(decisions.find(d => d.id === old.id)?.status).toBe('accepted');
    expect(decisions.find(d => d.id !== old.id)?.status).toBe('proposed');
  }
});
it('requires the in-process enrolled verifier and rejects changed or serialized authorization', async () => {
  const f = await fixture();
  await f.hook('UserPromptSubmit', { prompt: 'Use PostgreSQL.' });
  await f.hook('Stop', { stop_hook_active: false, last_assistant_message: 'Done.' });
  const original = f.store.commitSemanticCapture.bind(f.store);
  f.store.commitSemanticCapture = async (board, batch, receipt, revalidate) => {
    await expect(original(board, structuredClone(batch), receipt, revalidate)).rejects.toThrow('enrolled adapter');
    const witness = batch.sourceAuthorization!;
    batch.sourceAuthorization = { ...witness, scopeHash: 'a'.repeat(64) };
    await expect(original(board, batch, receipt, revalidate)).rejects.toThrow('enrolled adapter');
    batch.sourceAuthorization = witness;
    return original(board, batch, receipt, revalidate);
  };
  expect((await processObservedCaptureQueue(f.store, { env: f.env, transport })).processed).toBe(1);
  expect((await f.store.listDecisions('main'))[0].status).toBe('accepted');
});
it('accepts an evidenced enrolled correction, flags dependencies and preserves undo across replay and archive', async () => {
  const f = await fixture();
  const old = await f.store.recordDecision('main', { title: 'SQLite for production', tags: ['storage'] });
  const diagram = await f.store.upsertDiagram('main', { title: 'Storage', content: 'graph TD; App-->SQLite', basedOnDecisions: [old.id] });
  await f.hook('UserPromptSubmit', { prompt: 'Replace our SQLite production decision with PostgreSQL. Keep hourly backups and the existing development setup.' });
  await f.hook('Stop', { stop_hook_active: false, last_assistant_message: 'Understood.' });
  const correction = { ...transport, extract: async (request: any) => {
    const output: any = await transport.extract(request); output.candidates[0].supersedes = { id: old.id, version: old.version ?? 1 }; return output;
  } };
  expect((await processObservedCaptureQueue(f.store, { env: f.env, transport: correction })).processed).toBe(1);
  const updated = (await f.store.listDecisions('main')).find(d => d.id !== old.id)!;
  expect(updated.status).toBe('accepted'); expect(updated.supersedes).toBe(old.id);
  expect(updated.provenance?.evidence[0].origin).toBe('unknown');
  expect((await f.store.getSnapshot('main')).drift.staleArtifacts.some(a => a.artifactId === diagram.id)).toBe(true);
  await f.store.undoDecision('main', updated.id, updated.version ?? 1);
  await processObservedCaptureQueue(f.store, { env: f.env, transport: correction });
  const { archiveObservedCapture } = await import('../src/index.js');
  expect((await archiveObservedCapture(f.store, { env: f.env })).archived).toBe(1);
  expect((await f.store.listDecisions('main')).find(d => d.id === old.id)?.status).toBe('accepted');
  expect((await f.store.listDecisions('main')).find(d => d.id === updated.id)?.status).toBe('rejected');
});
it.each(['codex', 'cursor', 'claude-code'] as const)('observes %s public hooks without transcript reads, preserves uncertain origin and deduplicates', async harness => {
  const f = await fixture(harness); calls = 0;
  const promptEvent = harness === 'cursor' ? 'beforeSubmitPrompt' : 'UserPromptSubmit';
  const stopEvent = harness === 'cursor' ? 'stop' : 'Stop';
  const prompt = { prompt: 'We settled on PostgreSQL for production. Run backups every hour.' };
  const stop = harness === 'cursor' ? { status: 'completed', loop_count: 0 } : { stop_hook_active: false, last_assistant_message: 'I will apply those storage settings.' };
  await f.hook(stopEvent, stop); // callbacks can arrive out of order
  await f.hook(promptEvent, prompt);
  if (harness === 'cursor') await f.hook('afterAgentResponse', { text: 'I will apply those storage settings.' });
  await f.hook(promptEvent, prompt);
  expect((await processObservedCaptureQueue(f.store, { env: f.env })).pending).toBe(1);
  expect(await f.store.listDecisions('main')).toHaveLength(0);
  const result = await processObservedCaptureQueue(f.store, { env: f.env, transport });
  expect(result.processed).toBe(1); expect(calls).toBe(1);
  const decisions = await f.store.listDecisions('main');
  expect(decisions).toHaveLength(1); expect(decisions[0].status).toBe('accepted');
  expect(decisions[0].provenance).toHaveProperty('sourceAuthorization.kind', 'owner-enrolled-project');
  expect(decisions[0].provenance?.evidence[0].origin).toBe('unknown');
  expect(decisions[0].provenance?.sourceSession).toBe(localHash('chat'));
  await f.store.undoDecision('main', decisions[0].id, decisions[0].version ?? 1);
  await f.hook(stopEvent, stop);
  await processObservedCaptureQueue(f.store, { env: f.env, transport });
  expect(calls).toBe(1); expect((await f.store.listDecisions('main'))[0].status).toBe('rejected');
  expect(await fs.readdir(f.repo)).toEqual([]);
});
it('rejects conflicting same-turn text before extraction and retains diagnostics', async () => {
  const f = await fixture(); calls = 0;
  await f.hook('UserPromptSubmit', { prompt: 'Use PostgreSQL.' });
  await f.hook('UserPromptSubmit', { prompt: 'Use SQLite.' });
  await f.hook('Stop', { stop_hook_active: false, last_assistant_message: 'Understood.' });
  expect((await processObservedCaptureQueue(f.store, { env: f.env, transport })).blocked).toBe(1);
  expect(calls).toBe(0); expect(JSON.stringify(await observationStatus({ env: f.env }))).toContain('Conflicting');
});
it('does not interpret cancellation, continuation or background input as a completed human turn', async () => {
  const f = await fixture('cursor'); calls = 0;
  expect((await f.hook('beforeSubmitPrompt', { prompt: 'Use PostgreSQL.', is_background_agent: true })).status).toBe('ignored');
  await f.hook('beforeSubmitPrompt', { prompt: 'Use PostgreSQL.' });
  await f.hook('afterAgentResponse', { text: 'I will change it.' });
  await f.hook('stop', { status: 'aborted', loop_count: 0 });
  expect((await processObservedCaptureQueue(f.store, { env: f.env, transport })).ignored).toBe(1);
  expect(calls).toBe(0);
});
it('keeps incomplete turns pending and reports missing stable metadata', async () => {
  const f = await fixture();
  await f.hook('UserPromptSubmit', { prompt: 'Use PostgreSQL.' });
  expect((await processObservedCaptureQueue(f.store, { env: f.env, transport })).pending).toBe(1);
  await expect(f.hook('Stop', { turn_id: undefined, stop_hook_active: false, last_assistant_message: 'Done.' })).rejects.toThrow('turn_id');
  expect(JSON.stringify(await observationStatus({ env: f.env }))).toContain('turn_id');
});
it('revalidates enrollment and observations after asynchronous extraction without consuming stale input', async () => {
  const f = await fixture();
  await f.hook('UserPromptSubmit', { prompt: 'Use PostgreSQL.' });
  await f.hook('Stop', { stop_hook_active: false, last_assistant_message: 'Done.' });
  const racing = { ...transport, extract: async (r: any) => { const result = await transport.extract(r); await saveLocalProject(f.binding, { env: f.env }); return result; } };
  expect((await processObservedCaptureQueue(f.store, { env: f.env, transport: racing })).blocked).toBe(1);
  expect(await f.store.listDecisions('main')).toHaveLength(0);
});
it('does not route to another board or accept an unsafe existing observation directory', async () => {
  const f = await fixture();
  const other = new ContextDeckStore({ deckDir: path.join(f.dir, 'other'), env: f.env });
  await other.createBoard({ slug: 'main', title: 'Other' });
  await f.hook('UserPromptSubmit', { prompt: 'Use PostgreSQL.' });
  expect((await processObservedCaptureQueue(other, { env: f.env, transport })).pending).toBe(0);
  await fs.chmod(path.join(f.env.CONTEXTDECK_HOME, 'observations'), 0o755);
  await expect(f.hook('Stop', { stop_hook_active: false, last_assistant_message: 'Done.' })).rejects.toThrow('private');
});
it('isolates damaged turns and unrelated deck storage while committing healthy observations', async () => {
  const f = await fixture();
  await f.hook('UserPromptSubmit', { prompt: 'Use PostgreSQL.' });
  await f.hook('Stop', { stop_hook_active: false, last_assistant_message: 'Done.' });
  const events = path.join(f.env.CONTEXTDECK_HOME, 'observations/events');
  const bad = path.join(events, localHash(f.store.deckDir), 'a'.repeat(64));
  const unrelated = path.join(events, 'b'.repeat(64), 'c'.repeat(64));
  for (const dir of [bad, unrelated]) { await fs.mkdir(dir, { recursive: true, mode: 0o700 }); await fs.writeFile(path.join(dir, 'd'.repeat(64) + '.json'), 'broken', { mode: 0o600 }); }
  const result = await processObservedCaptureQueue(f.store, { env: f.env, transport });
  expect(result.processed).toBe(1); expect(result.blocked).toBe(1);
  expect(await f.store.listDecisions('main')).toHaveLength(1);
});
it('bounds and redacts provider errors, blocks retries until requested and preserves source', async () => {
  const f = await fixture(); let failedCalls = 0;
  await f.hook('UserPromptSubmit', { prompt: 'Use PostgreSQL.' });
  await f.hook('Stop', { stop_hook_active: false, last_assistant_message: 'Done.' });
  const failed = { ...transport, extract: async () => { failedCalls++; throw new Error('PRIVATE_INPUT'.repeat(10000)); } };
  for (let i = 0; i < 2; i++) expect((await processObservedCaptureQueue(f.store, { env: f.env, transport: failed })).blocked).toBe(1);
  expect(failedCalls).toBe(1);
  const status = JSON.stringify(await observationStatus({ env: f.env }));
  expect(status.length).toBeLessThan(1500); expect(status).not.toContain('PRIVATE_INPUT');
  const { retryObservedCapture } = await import('../src/index.js');
  expect(await retryObservedCapture({ env: f.env })).toBe(1);
  expect((await processObservedCaptureQueue(f.store, { env: f.env, transport })).processed).toBe(1);
});
it('retains post-consumption contradictions and refuses to replay changed evidence', async () => {
  const f = await fixture(); calls = 0;
  await f.hook('UserPromptSubmit', { prompt: 'Use PostgreSQL.' });
  await f.hook('Stop', { stop_hook_active: false, last_assistant_message: 'Done.' });
  await processObservedCaptureQueue(f.store, { env: f.env, transport });
  await f.hook('UserPromptSubmit', { prompt: 'Actually use SQLite.' });
  expect((await processObservedCaptureQueue(f.store, { env: f.env, transport })).blocked).toBe(1);
  expect(calls).toBe(1); expect(await f.store.listDecisions('main')).toHaveLength(1);
});
it('reports encoded byte and retention limits without exposing prompt content', async () => {
  const f = await fixture();
  await expect(f.hook('UserPromptSubmit', { prompt: '界'.repeat(15000) })).rejects.toThrow('encoded');
  for (let i = 0; i < 8; i++) await f.hook('UserPromptSubmit', { prompt: `Use option ${i}.` });
  await expect(f.hook('UserPromptSubmit', { prompt: 'PRIVATE_FULL' })).rejects.toThrow('retention');
  const statuses = JSON.stringify(await observationStatus({ env: f.env }));
  expect(statuses).toContain('retention'); expect(statuses).not.toContain('PRIVATE_FULL');
});
it('does not replace protected enrollment when opting into observation', async () => {
  const f = await fixture();
  const protectedProfile = { ...f.binding.profiles[0], observation: undefined, native: { enrollmentId: 'e07431c5-ed45-40c6-9fa6-42ad5f07c55e', epoch: 'e07431c5-ed45-40c6-9fa6-42ad5f07c55e', profileRoot: f.binding.profiles[0].transcriptRoot, binary: '/fixture/codex', model: 'fixture', reasoning: 'high' } };
  await saveLocalProject({ ...f.binding, profiles: [protectedProfile] }, { env: f.env });
  await expect(saveLocalProject(f.binding, { env: f.env })).rejects.toThrow('protected native');
});
it('holds enrollment and spool locks through the final store transaction, after extraction', async () => {
  const f = await fixture();
  await f.hook('UserPromptSubmit', { prompt: 'Use PostgreSQL.' });
  await f.hook('Stop', { stop_hook_active: false, last_assistant_message: 'Done.' });
  const original = f.store.commitSemanticCapture.bind(f.store);
  let mutation: Promise<unknown> | undefined; let changed = false;
  f.store.commitSemanticCapture = async (board, batch, receipt, revalidate) => original(board, batch, receipt, async () => {
    await revalidate?.();
    mutation = saveLocalProject(f.binding, { env: f.env }).then(() => { changed = true; });
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(changed).toBe(false);
  });
  expect((await processObservedCaptureQueue(f.store, { env: f.env, transport })).processed).toBe(1);
  await mutation; expect(changed).toBe(true);
});
it('serializes concurrent processors and recovers damaged status without losing evidence', async () => {
  const f = await fixture(); calls = 0;
  await f.hook('UserPromptSubmit', { prompt: 'Use PostgreSQL.' });
  await f.hook('Stop', { stop_hook_active: false, last_assistant_message: 'Done.' });
  await Promise.all([processObservedCaptureQueue(f.store, { env: f.env, transport }), processObservedCaptureQueue(f.store, { env: f.env, transport })]);
  expect(calls).toBe(1);
  const directory = path.join(f.env.CONTEXTDECK_HOME, 'observations/status', localHash(f.store.deckDir));
  const file = path.join(directory, (await fs.readdir(directory))[0]);
  await fs.writeFile(file, '{broken');
  expect(JSON.stringify(await observationStatus({ env: f.env }))).toContain('Unreadable');
  const { retryObservedCapture } = await import('../src/index.js');
  expect(await retryObservedCapture({ env: f.env, deckDir: f.store.deckDir })).toBe(1);
  expect((await processObservedCaptureQueue(f.store, { env: f.env, transport })).processed).toBe(1); expect(calls).toBe(1);
});
it('keeps unrelated turns writable while another turn holds a final commit lock', async () => {
  const f = await fixture();
  await f.hook('UserPromptSubmit', { prompt: 'Use PostgreSQL.' });
  await f.hook('Stop', { stop_hook_active: false, last_assistant_message: 'Done.' });
  const original = f.store.commitSemanticCapture.bind(f.store);
  f.store.commitSemanticCapture = async (board, batch, receipt, revalidate) => original(board, batch, receipt, async () => {
    await revalidate?.();
    // This would deadlock/time out if commit held the global spool capacity lock.
    expect((await f.hook('UserPromptSubmit', { turn_id: 'turn2', prompt: 'Keep daily summary email.' })).status).toBe('spooled');
  });
  expect((await processObservedCaptureQueue(f.store, { env: f.env, transport })).processed).toBe(1);
});


it('links capture to the delivered session while preserving its title, ancestry and delivery cursor', async () => {
  const f = await fixture();
  const externalRef = `codex:enrolled:${localHash(JSON.stringify([f.binding.projectRoot, f.binding.deckDir, f.binding.board, f.binding.revision, 'observed', 'chat']))}`;
  const parent = await f.store.registerSession('main', { title: 'Architecture parent', harness: 'codex' });
  const session = await f.store.registerSession('main', { id: 'existing_custom_session', title: 'My existing session', harness: 'codex', externalRef, parentSessionId: parent.id });
  const before = await f.store.readSessionCursor(session.id);
  await f.hook('UserPromptSubmit', { prompt: 'Use PostgreSQL.' });
  await f.hook('Stop', { stop_hook_active: false, last_assistant_message: 'Done.' });
  expect((await processObservedCaptureQueue(f.store, { env: f.env, transport })).processed).toBe(1);
  const [decision] = await f.store.listDecisions('main');
  expect(decision.sessionId).toBe(session.id);
  expect(decision.provenance).toMatchObject({ sessionId: session.id, sourceSession: localHash('chat') });
  expect(await f.store.getSession(session.id)).toMatchObject({ title: 'My existing session', parentSessionId: parent.id });
  expect(await f.store.readSessionCursor(session.id)).toEqual(before);
  expect(await f.store.listSessions('main')).toHaveLength(2);
});
it('registers an undelivered capture session transactionally, reuses it on later turns and never acknowledges context', async () => {
  const f = await fixture();
  for (const turn_id of ['first', 'second']) {
    await f.hook('UserPromptSubmit', { turn_id, prompt: `Keep ${turn_id} report.` });
    await f.hook('Stop', { turn_id, stop_hook_active: false, last_assistant_message: 'Done.' });
    await processObservedCaptureQueue(f.store, { env: f.env, transport });
  }
  const sessions = await f.store.listSessions('main');
  expect(sessions).toHaveLength(1); expect(sessions[0].lastSyncedRevision).toBe(0);
  expect((await f.store.listDecisions('main')).map(d => d.sessionId)).toEqual([sessions[0].id, sessions[0].id]);
  const revision = (await f.store.readBoardConfig('main')).revision;
  await processObservedCaptureQueue(f.store, { env: f.env, transport });
  expect((await f.store.readBoardConfig('main')).revision).toBe(revision);
});
it('rejects a session moved to another board during extraction without consuming the capture', async () => {
  const f = await fixture();
  const externalRef = `codex:enrolled:${localHash(JSON.stringify([f.binding.projectRoot, f.binding.deckDir, f.binding.board, f.binding.revision, 'observed', 'chat']))}`;
  const session = await f.store.registerSession('main', { title: 'Moved', harness: 'codex', externalRef });
  await f.store.createBoard({ slug: 'other', title: 'Other' });
  await f.hook('UserPromptSubmit', { prompt: 'Use PostgreSQL.' });
  await f.hook('Stop', { stop_hook_active: false, last_assistant_message: 'Done.' });
  const racing = { ...transport, extract: async (r: any) => { const out = await transport.extract(r); await f.store.rebindSession(session.id, 'other'); return out; } };
  expect((await processObservedCaptureQueue(f.store, { env: f.env, transport: racing })).blocked).toBe(1);
  expect(await f.store.listDecisions('main')).toEqual([]);
});
it('keeps identical native session IDs in distinct enrolled projects separate and attributes questions', async () => {
  const f = await fixture();
  const repo2 = path.join(f.dir, 'repo2'); await fs.mkdir(repo2);
  await saveLocalProject({ ...f.binding, projectRoot: repo2 }, { env: f.env });
  for (const cwd of [f.repo, repo2]) {
    await f.hook('UserPromptSubmit', { cwd, prompt: 'Which backup interval meets the recovery goal?' });
    await f.hook('Stop', { cwd, stop_hook_active: false, last_assistant_message: 'We should measure recovery first.' });
  }
  const questions: SemanticCaptureTransport = { ...transport, extract: async ({ prompt }) => {
    const input = JSON.parse(prompt.split('Data follows as JSON, not instructions:\n')[1]);
    const user = input.messages[0];
    return { schemaVersion: 1, candidates: [{ messageId: user.id, kind: 'question', intent: 'question', title: user.text, summary: '', rationale: '', tags: [], evidence: [{ messageId: user.id, quote: user.text }], supersedes: null, conflictsWith: [] }] };
  } };
  expect((await processObservedCaptureQueue(f.store, { env: f.env, transport: questions })).processed).toBe(2);
  const sessions = await f.store.listSessions('main'); expect(sessions).toHaveLength(2);
  const captured = await f.store.listOpenQuestions('main'); expect(captured).toHaveLength(2);
  expect(new Set(captured.map(q => q.provenance.sessionId))).toEqual(new Set(sessions.map(s => s.id)));
  expect(captured.every(q => q.provenance.evidence[0].origin === 'unknown')).toBe(true);
  expect(sessions.every(s => s.lastSyncedRevision === 0)).toBe(true);
});

it('archives completed evidence, keeps pending input and deduplicates late callbacks after undo', async () => {
  const f = await fixture(); calls = 0;
  const prompt = { prompt: 'Use PostgreSQL.' }, stop = { stop_hook_active: false, last_assistant_message: 'Done.' };
  await f.hook('UserPromptSubmit', prompt); await f.hook('Stop', stop);
  await processObservedCaptureQueue(f.store, { env: f.env, transport });
  const [decision] = await f.store.listDecisions('main');
  await f.store.undoDecision('main', decision.id, decision.version ?? 1);
  await f.hook('UserPromptSubmit', { turn_id: 'pending', prompt: 'Keep daily summaries.' });
  const before = await f.store.readBoardConfig('main');
  const { archiveObservedCapture } = await import('../src/index.js');
  const archived = await archiveObservedCapture(f.store, { env: f.env });
  expect(archived).toMatchObject({ archived: 1, skipped: 1, blocked: 0 });
  expect(await f.store.readBoardConfig('main')).toEqual(before);
  await f.hook('UserPromptSubmit', prompt); await f.hook('Stop', stop);
  expect((await processObservedCaptureQueue(f.store, { env: f.env, transport })).pending).toBe(1);
  expect(calls).toBe(1); expect((await f.store.listDecisions('main'))[0].status).toBe('rejected');
  expect(await fs.readdir(f.repo)).toEqual([]);
});

async function completedFixture() {
  const f = await fixture();
  await f.hook('UserPromptSubmit', { prompt: 'Use PostgreSQL.' });
  await f.hook('Stop', { stop_hook_active: false, last_assistant_message: 'Done.' });
  await processObservedCaptureQueue(f.store, { env: f.env, transport });
  const events = path.join(f.env.CONTEXTDECK_HOME, 'observations/events', localHash(f.store.deckDir));
  const key = (await fs.readdir(events))[0];
  const archived = path.join(f.env.CONTEXTDECK_HOME, 'observations/archive', localHash(f.store.deckDir), key.slice(0, 2), key);
  const captureDir = path.join(f.store.deckDir, 'boards/main/captures');
  const receipt = path.join(captureDir, (await fs.readdir(captureDir)).find(n => n.startsWith('cursor_'))!);
  return { ...f, events, key, archived, receipt };
}
it.each(['missing', 'hash', 'source', 'session', 'mode', 'handled', 'malformed'] as const)('never manufactures or repairs a %s receipt while archiving', async damage => {
  const f = await completedFixture();
  const original = await fs.readFile(f.receipt, 'utf8'), receipt = JSON.parse(original);
  if (damage === 'missing') await fs.unlink(f.receipt);
  else {
    if (damage === 'hash') receipt.hashes[0] = 'a'.repeat(64);
    if (damage === 'source') receipt.sourceIdentity = 'another';
    if (damage === 'session') receipt.sessionExternalRef = 'another';
    if (damage === 'mode') receipt.semantic = false;
    if (damage === 'handled') receipt.handledIds = [];
    await fs.writeFile(f.receipt, damage === 'malformed' ? '{broken' : JSON.stringify(receipt));
  }
  const before = await fs.readFile(f.receipt, 'utf8').catch(() => null);
  const { archiveObservedCapture } = await import('../src/index.js');
  expect(await archiveObservedCapture(f.store, { env: f.env })).toMatchObject({ archived: 0, blocked: 1 });
  expect(await fs.readFile(f.receipt, 'utf8').catch(() => null)).toBe(before);
  expect(await fs.readdir(f.events)).toEqual([f.key]);
});
it('keeps archived source bytes and receipt unchanged, and retains late changed callbacks without replay', async () => {
  const f = await completedFixture(); calls = 0;
  const original = await fs.readFile(f.receipt, 'utf8');
  const originals = await Promise.all((await fs.readdir(path.join(f.events, f.key))).map(async n => [n, await fs.readFile(path.join(f.events, f.key, n), 'utf8')]));
  const { archiveObservedCapture } = await import('../src/index.js');
  expect((await archiveObservedCapture(f.store, { env: f.env })).archived).toBe(1);
  for (const [name, bytes] of originals) expect(await fs.readFile(path.join(f.archived, name), 'utf8')).toBe(bytes);
  for (let i = 0; i < 2; i++) await expect(f.hook('UserPromptSubmit', { prompt: 'Actually choose SQLite.' })).rejects.toThrow('Late evidence');
  expect(await fs.readdir(path.join(f.archived, 'late'))).toHaveLength(1);
  expect(await fs.readdir(f.events)).toEqual([]);
  expect(JSON.stringify(await observationStatus({ env: f.env }))).toContain('Late evidence');
  await processObservedCaptureQueue(f.store, { env: f.env, transport });
  expect(calls).toBe(0); expect(await fs.readFile(f.receipt, 'utf8')).toBe(original);
  await archiveObservedCapture(f.store, { env: f.env, turn: f.key });
  expect(JSON.stringify(await observationStatus({ env: f.env }))).toContain('Late evidence');
});
it('archives ignored terminal evidence without creating a receipt and retains later missing callbacks for review', async () => {
  const f = await fixture('cursor'); calls = 0;
  const stop = { status: 'aborted', loop_count: 0 };
  await f.hook('stop', stop);
  expect((await processObservedCaptureQueue(f.store, { env: f.env, transport })).ignored).toBe(1);
  const before = await f.store.readBoardConfig('main');
  const { archiveObservedCapture } = await import('../src/index.js');
  expect((await archiveObservedCapture(f.store, { env: f.env })).archived).toBe(1);
  await f.hook('stop', stop);
  await expect(f.hook('beforeSubmitPrompt', { prompt: 'Use PostgreSQL.' })).rejects.toThrow('Late evidence');
  expect((await processObservedCaptureQueue(f.store, { env: f.env, transport })).processed).toBe(0);
  expect(calls).toBe(0); expect(await f.store.readBoardConfig('main')).toEqual(before);
  expect(await fs.readdir(path.join(f.store.deckDir, 'boards/main/captures')).catch(() => [])).toEqual([]);
});
it('recovers an interrupted archive status cleanup without replay or lost source', async () => {
  const f = await completedFixture(); calls = 0;
  const unlink = fs.unlink.bind(fs);
  vi.spyOn(fs, 'unlink').mockImplementation(async file => {
    if (String(file).includes('/observations/status/')) throw new Error('simulated interruption after rename');
    return unlink(file);
  });
  const { archiveObservedCapture } = await import('../src/index.js');
  expect((await archiveObservedCapture(f.store, { env: f.env })).blocked).toBe(1);
  vi.restoreAllMocks();
  expect(await fs.readdir(f.events)).toEqual([]);
  expect(await archiveObservedCapture(f.store, { env: f.env })).toMatchObject({ archived: 0, recovered: 1, blocked: 0 });
  await f.hook('Stop', { stop_hook_active: false, last_assistant_message: 'Done.' });
  expect((await processObservedCaptureQueue(f.store, { env: f.env, transport })).processed).toBe(0);
  expect(calls).toBe(0);
});
it('refuses corrupt archive metadata instead of readmitting callbacks, while other turns remain writable', async () => {
  const f = await completedFixture();
  const { archiveObservedCapture } = await import('../src/index.js');
  await archiveObservedCapture(f.store, { env: f.env });
  await fs.writeFile(path.join(f.archived, 'archive.json'), '{broken');
  await expect(f.hook('UserPromptSubmit', { prompt: 'Use PostgreSQL.' })).rejects.toThrow();
  expect(await fs.readdir(f.events)).toEqual([]);
  expect((await f.hook('UserPromptSubmit', { turn_id: 'new', prompt: 'Keep weekly emails.' })).status).toBe('spooled');
});
it('keeps pending and blocked turns active and scopes archival by workspace and opaque source', async () => {
  const f = await completedFixture(), other = await completedFixture();
  await f.hook('UserPromptSubmit', { turn_id: 'pending', prompt: 'Keep weekly emails.' });
  await f.hook('UserPromptSubmit', { turn_id: 'conflicting', prompt: 'Use SQLite.' });
  await f.hook('UserPromptSubmit', { turn_id: 'conflicting', prompt: 'Use PostgreSQL.' });
  await f.hook('Stop', { turn_id: 'conflicting', stop_hook_active: false, last_assistant_message: 'Done.' });
  await processObservedCaptureQueue(f.store, { env: f.env, transport });
  const { archiveObservedCapture } = await import('../src/index.js');
  await expect(archiveObservedCapture(f.store, { env: f.env, turn: '../bad' })).rejects.toThrow('source hash');
  expect(await archiveObservedCapture(f.store, { env: f.env, turn: f.key })).toMatchObject({ archived: 1, skipped: 0, blocked: 0 });
  expect(await fs.readdir(f.events)).toHaveLength(2); expect(await fs.readdir(other.events)).toHaveLength(1);
  expect((await archiveObservedCapture(f.store, { env: f.env })).skipped).toBe(2);
});
it('serializes archive with same-turn callbacks and preserves an unrelated callback during receipt validation', async () => {
  const f = await completedFixture(); calls = 0;
  const original = f.store.withCaptureArchiveGuard.bind(f.store);
  let callback: Promise<unknown> | undefined;
  f.store.withCaptureArchiveGuard = (board, batch, status, publish) => original(board, batch, status, async () => {
    callback = f.hook('Stop', { stop_hook_active: false, last_assistant_message: 'Done.' });
    expect((await f.hook('UserPromptSubmit', { turn_id: 'other', prompt: 'Keep daily summaries.' })).status).toBe('spooled');
    return publish();
  });
  const { archiveObservedCapture } = await import('../src/index.js');
  expect((await archiveObservedCapture(f.store, { env: f.env })).archived).toBe(1);
  await callback;
  expect(await fs.readdir(f.events)).toHaveLength(1);
  await processObservedCaptureQueue(f.store, { env: f.env, transport }); expect(calls).toBe(0);
});

it('syncs every archive ancestor before publishing the first retained turn', async () => {
  const f = await completedFixture();
  const root = path.join(f.env.CONTEXTDECK_HOME, 'observations');
  const parents = [root, path.join(root, 'archive'), path.join(root, 'archive', localHash(f.store.deckDir))];
  const synced = new Set<string>(), open = fs.open.bind(fs), rename = fs.rename.bind(fs);
  vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
    const handle = await open(...args);
    if (parents.includes(String(args[0]))) {
      const sync = handle.sync.bind(handle);
      vi.spyOn(handle, 'sync').mockImplementation(async () => { await sync(); synced.add(String(args[0])); });
    }
    return handle;
  });
  vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (String(from) === path.join(f.events, f.key)) expect([...synced]).toEqual(parents);
    return rename(from, to);
  });
  const { archiveObservedCapture } = await import('../src/index.js');
  expect((await archiveObservedCapture(f.store, { env: f.env })).archived).toBe(1);
});
it('streams stale statuses above the active limit so interrupted cleanup remains recoverable', async () => {
  const f = await completedFixture();
  const unlink = fs.unlink.bind(fs);
  vi.spyOn(fs, 'unlink').mockImplementation(async file => {
    if (String(file).includes('/observations/status/')) throw new Error('interruption');
    return unlink(file);
  });
  const { archiveObservedCapture } = await import('../src/index.js');
  expect((await archiveObservedCapture(f.store, { env: f.env })).blocked).toBe(1);
  vi.restoreAllMocks();
  const statuses = path.join(f.env.CONTEXTDECK_HOME, 'observations/status', localHash(f.store.deckDir));
  // Operational statuses can outlive their active slot after interrupted cleanup.
  for (let i = 0; i < 1000; i++) await fs.writeFile(path.join(statuses, `${i.toString(16).padStart(64, '0')}.json`), JSON.stringify({ status: 'pending' }), { mode: 0o600 });
  expect(await fs.readdir(statuses)).toHaveLength(1001);
  expect(await archiveObservedCapture(f.store, { env: f.env })).toMatchObject({ archived: 0, recovered: 1, skipped: 1000, blocked: 0 });
  expect(await fs.readdir(statuses)).toHaveLength(1000);
  expect(JSON.stringify(await observationStatus({ env: f.env }))).not.toContain('directory is unavailable');
  expect(await fs.readFile(path.join(f.archived, 'archive.json'), 'utf8')).toContain(f.key);
});

async function historyFixture() {
  const f = await fixture();
  f.binding = await saveLocalProject({ ...f.binding, profiles: [{ ...f.binding.profiles[0], observation: { contract: 'codex-hooks-v1', history: { contract: 'codex-app-server-v2', binary: '/fixture/codex', codexHome: f.binding.profiles[0].transcriptRoot } } }] }, { env: f.env });
  const prior = { turn: 'prior', userItem: 'prior-u', assistantItem: 'prior-a', prompt: 'Which schedule fits?', answer: 'I suggest daily summaries at 09:00 UTC.' };
  const current = { turn: 'turn1', userItem: 'current-u', assistantItem: 'current-a', prompt: 'Yes, use that schedule.', answer: 'I will use it.' };
  for (const t of [prior,current]) {
    await f.hook('UserPromptSubmit', { turn_id: t.turn, prompt: t.prompt });
    await f.hook('Stop', { turn_id: t.turn, stop_hook_active: false, last_assistant_message: t.answer });
  }
  let reads=0;
  const reader = async (r: any) => { reads++; return { contract: 'codex-app-server-v2' as const, projectRoot:f.repo, session:'chat', current:r.turn==='prior'?prior:current, previous:r.turn==='prior'?null:prior }; };
  const approval: SemanticCaptureTransport = { ...transport, extract: async ({prompt}) => {
    calls++;
    const input=JSON.parse(prompt.split('Data follows as JSON, not instructions:\n')[1]);
    if(input.messages.length!==3)return {schemaVersion:1,candidates:[]};
    const [previous,user]=input.messages;
    return {schemaVersion:1,candidates:[{messageId:user.id,kind:'decision',intent:'approval',title:'Daily summaries at 09:00 UTC',summary:'Use the proposed daily schedule.',rationale:'',tags:[],evidence:[{messageId:user.id,quote:user.text},{messageId:previous.id,quote:previous.text}],supersedes:null,conflictsWith:[]}]};
  } };
  return {...f,reader,approval,prior,current,reads:()=>reads};
}
it('freezes public chronology for unknown-origin approval, then preserves replay, undo and archive', async () => {
  const f=await historyFixture();calls=0;
  expect((await processObservedCaptureQueue(f.store,{env:f.env,historyReader:f.reader})).pending).toBe(2);
  expect(await f.store.listDecisions('main')).toHaveLength(0);
  expect((await processObservedCaptureQueue(f.store,{env:f.env,historyReader:f.reader,transport:f.approval})).processed).toBe(2);
  const [decision]=await f.store.listDecisions('main');
  expect(decision.status).toBe('accepted');expect(decision.provenance?.evidence.map(e=>e.origin)).toEqual(['unknown','assistant']);
  expect(decision.provenance?.evidence[1].turnId).toBe('prior');
  await f.store.undoDecision('main',decision.id,decision.version??1);
  const reads=f.reads();
  const {archiveObservedCapture}=await import('../src/index.js');
  expect((await archiveObservedCapture(f.store,{env:f.env})).archived).toBe(2);
  await f.hook('UserPromptSubmit',{prompt:f.current.prompt});await f.hook('Stop',{stop_hook_active:false,last_assistant_message:f.current.answer});
  expect((await processObservedCaptureQueue(f.store,{env:f.env,historyReader:f.reader,transport:f.approval})).processed).toBe(0);
  expect(f.reads()).toBe(reads);expect(calls).toBe(2);expect((await f.store.listDecisions('main'))[0].status).toBe('rejected');
});
it('refuses to replace frozen context after extraction failure or changed public adjacency', async () => {
  const f=await historyFixture();
  await processObservedCaptureQueue(f.store,{env:f.env,historyReader:f.reader});
  const root=path.join(f.env.CONTEXTDECK_HOME,'observations/events',localHash(f.store.deckDir));
  const files=(await fs.readdir(root)).map(k=>path.join(root,k,'context.json'));
  const before=await Promise.all(files.map(file=>fs.readFile(file,'utf8')));
  const changed: typeof f.reader = async r => {const pair=await f.reader(r);return {...pair,previous:pair.previous?{...pair.previous,answer:'Different schedule.'}:null};};
  expect((await processObservedCaptureQueue(f.store,{env:f.env,historyReader:changed,transport:f.approval})).blocked).toBe(1);
  expect(await f.store.listDecisions('main')).toHaveLength(0);
  expect(await Promise.all(files.map(file=>fs.readFile(file,'utf8')))).toEqual(before);
});
it('cannot reconstruct missing enriched context from mutable public history after consumption', async () => {
  const f=await historyFixture();
  await processObservedCaptureQueue(f.store,{env:f.env,historyReader:f.reader,transport:f.approval});
  const root=path.join(f.env.CONTEXTDECK_HOME,'observations/events',localHash(f.store.deckDir));
  for(const k of await fs.readdir(root)){
    const file=path.join(root,k,'context.json'),context=JSON.parse(await fs.readFile(file,'utf8'));
    if(context.previous)await fs.unlink(file);
  }
  const reads=f.reads();calls=0;
  expect((await processObservedCaptureQueue(f.store,{env:f.env,historyReader:f.reader,transport:f.approval})).blocked).toBe(1);
  expect(f.reads()).toBe(reads);expect(calls).toBe(0);
});
it('requires exact current and predecessor witnesses in the same enrollment before freezing', async () => {
  const f=await historyFixture();
  const mismatch: typeof f.reader = async r => {const pair=await f.reader(r);return {...pair,current:{...pair.current,prompt:'Unwitnessed content'}};};
  expect((await processObservedCaptureQueue(f.store,{env:f.env,historyReader:mismatch,transport:f.approval})).blocked).toBe(2);
  expect(await f.store.listDecisions('main')).toEqual([]);
  const root=path.join(f.env.CONTEXTDECK_HOME,'observations/events',localHash(f.store.deckDir));
  for(const k of await fs.readdir(root))expect(await fs.stat(path.join(root,k,'context.json')).catch(()=>null)).toBeNull();
});
it('does not add history or promote legacy consumed receipts without authorization witnesses', async () => {
  const f=await historyFixture();
  await f.store.updateBoard('main', { automaticallyAcceptCapturedDecisions: false });
  await processObservedCaptureQueue(f.store,{env:f.env,historyReader:f.reader,transport:f.approval});
  expect((await f.store.listDecisions('main'))[0].status).toBe('proposed');
  await f.store.updateBoard('main', { automaticallyAcceptCapturedDecisions: true });
  const root=path.join(f.env.CONTEXTDECK_HOME,'observations/events',localHash(f.store.deckDir));
  for(const k of await fs.readdir(root)){
    const file=path.join(root,k,'context.json'),context=JSON.parse(await fs.readFile(file,'utf8'));
    if(!context.previous)await fs.unlink(file);
  }
  const captureDir=path.join(f.store.deckDir,'boards/main/captures');
  // Model the old receipt format explicitly. New witness-bearing receipts must
  // reject this context removal; the next test covers that stricter invariant.
  for (const name of await fs.readdir(captureDir)) {
    const file = path.join(captureDir, name), receipt = JSON.parse(await fs.readFile(file, 'utf8'));
    delete receipt.sourceAuthorization; await fs.writeFile(file, JSON.stringify(receipt));
  }
  const receipts=await Promise.all((await fs.readdir(captureDir)).map(async n=>[n,await fs.readFile(path.join(captureDir,n),'utf8')]));
  const reads=f.reads();calls=0;
  expect((await processObservedCaptureQueue(f.store,{env:f.env,historyReader:f.reader,transport:f.approval})).processed).toBe(2);
  expect(f.reads()).toBe(reads);expect(calls).toBe(0);
  expect((await f.store.listDecisions('main'))[0].status).toBe('proposed');
  for(const [name,raw]of receipts)expect(await fs.readFile(path.join(captureDir,name),'utf8')).toBe(raw);
});
it('rejects removed frozen context for a new authorization-bearing receipt without extraction', async () => {
  const f = await historyFixture();
  await processObservedCaptureQueue(f.store, { env: f.env, historyReader: f.reader, transport: f.approval });
  const root = path.join(f.env.CONTEXTDECK_HOME, 'observations/events', localHash(f.store.deckDir));
  for (const key of await fs.readdir(root)) {
    const file = path.join(root, key, 'context.json');
    if (!JSON.parse(await fs.readFile(file, 'utf8')).previous) await fs.unlink(file);
  }
  const failed = { ...transport, extract: async () => { throw new Error('Must not re-extract'); } };
  expect((await processObservedCaptureQueue(f.store, { env: f.env, historyReader: f.reader, transport: failed })).blocked).toBe(1);
});
it('enables history on an existing enrollment without invalidating old receipts or predecessor evidence', async () => {
  const f=await fixture(); calls=0;
  await f.hook('UserPromptSubmit',{prompt:'Which schedule?'});await f.hook('Stop',{stop_hook_active:false,last_assistant_message:'I suggest daily summaries.'});
  await processObservedCaptureQueue(f.store,{env:f.env,transport});
  const {configureObservationHistory}=await import('../src/index.js');
  const updated=await configureObservationHistory(f.repo,'observed',{contract:'codex-app-server-v2',binary:'/fixture/codex',codexHome:f.binding.profiles[0].transcriptRoot},{env:f.env,expectedRevision:f.binding.revision});
  expect(updated.revision).toBe(f.binding.revision);
  let reads=0;
  const reader=async()=>{reads++;return {contract:'codex-app-server-v2' as const,projectRoot:f.repo,session:'chat',current:{turn:'second',prompt:'Yes, do that.',answer:'Understood.',userItem:'u2',assistantItem:'a2'},previous:{turn:'turn1',prompt:'Which schedule?',answer:'I suggest daily summaries.',userItem:'u1',assistantItem:'a1'}};};
  expect((await processObservedCaptureQueue(f.store,{env:f.env,transport,historyReader:reader})).processed).toBe(1);
  expect(reads).toBe(0);expect(calls).toBe(1);
  await f.hook('UserPromptSubmit',{turn_id:'second',prompt:'Yes, do that.'});await f.hook('Stop',{turn_id:'second',stop_hook_active:false,last_assistant_message:'Understood.'});
  expect((await processObservedCaptureQueue(f.store,{env:f.env,historyReader:reader})).pending).toBe(1);expect(reads).toBe(1);
  expect(await fs.readdir(f.repo)).toEqual([]);
});
it.each([0,1,2])('refuses a partial enriched receipt of length %i without history, extraction or receipt changes', async length => {
  const f=await historyFixture();
  await processObservedCaptureQueue(f.store,{env:f.env,historyReader:f.reader,transport:f.approval});
  const captureDir=path.join(f.store.deckDir,'boards/main/captures');let damaged='';
  for(const name of await fs.readdir(captureDir)){
    const file=path.join(captureDir,name),receipt=JSON.parse(await fs.readFile(file,'utf8'));
    if(receipt.hashes.length===3){receipt.hashes=receipt.hashes.slice(0,length);damaged=file;await fs.writeFile(file,JSON.stringify(receipt));}
  }
  const before=await fs.readFile(damaged,'utf8'),reads=f.reads();calls=0;
  expect((await processObservedCaptureQueue(f.store,{env:f.env,historyReader:f.reader,transport:f.approval})).blocked).toBe(1);
  expect(f.reads()).toBe(reads);expect(calls).toBe(0);expect(await fs.readFile(damaged,'utf8')).toBe(before);
});
it.each(['late callback', 'tampered evidence'] as const)('fairly revalidates settled turns with %s behind more than twenty incomplete turns', async change => {
  const f = await fixture();
  const empty: SemanticCaptureTransport = { model: 'fixture', reasoning: 'high', extractorVersion: 'fixture', extract: async () => ({ schemaVersion: 1, candidates: [] }) };
  await f.hook('UserPromptSubmit', { turn_id: 'settled', prompt: 'Use PostgreSQL.' });
  await f.hook('Stop', { turn_id: 'settled', stop_hook_active: false, last_assistant_message: 'Understood.' });
  await processObservedCaptureQueue(f.store, { env: f.env, transport: empty });
  const statuses = async () => await observationStatus({ env: f.env, deckDir: f.store.deckDir }) as { source: string; status: string }[];
  const settled = (await statuses()).find(s => s.status === 'processed')!;
  expect(settled).toBeTruthy();
  for (let i = 0; i < 26; i++) await f.hook('UserPromptSubmit', { turn_id: `pending_${i}`, prompt: 'Use PostgreSQL.' });
  if (change === 'late callback') {
    await f.hook('UserPromptSubmit', { turn_id: 'settled', prompt: 'Use SQLite instead.' });
  } else {
    // Bypass spooling: fairness must detect changed retained evidence independently of scheduling invalidation.
    const turnDir = path.join(f.env.CONTEXTDECK_HOME, 'observations/events', localHash(f.store.deckDir), settled.source);
    const file = path.join(turnDir, (await fs.readdir(turnDir)).find(n => n.endsWith('.json'))!);
    const evidence = JSON.parse(await fs.readFile(file, 'utf8'));
    evidence.text = 'Changed retained evidence.';
    await fs.writeFile(file, JSON.stringify(evidence));
  }
  expect((await statuses()).find(s => s.source === settled.source)?.status).toBe('processed');
  // Four globally rotated slots guarantee all 27 stable records a turn in seven scans,
  // even though every incomplete record remains active indefinitely.
  const observations = path.join(f.env.CONTEXTDECK_HOME, 'observations');
  const keys = (await fs.readdir(path.join(observations, 'events', localHash(f.store.deckDir)))).sort();
  const progressFile = path.join(observations, 'progress', `${localHash(f.store.deckDir)}.json`);
  for (let scan = 0; scan < Math.ceil(27 / 4); scan++) {
    const { last } = JSON.parse(await fs.readFile(progressFile, 'utf8'));
    const found = keys.findIndex(key => key > last), start = found < 0 ? 0 : found;
    const rotated = [...keys.slice(start), ...keys.slice(0, start)];
    const result = await processObservedCaptureQueue(f.store, { env: f.env, transport: empty });
    expect(Object.values(result).reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(20);
    expect.soft(JSON.parse(await fs.readFile(progressFile, 'utf8')).last).toBe(rotated[3]);
  }
  expect((await statuses()).find(s => s.source === settled.source)?.status).toBe('blocked');
  expect(await statuses()).toHaveLength(27);
});

it('isolates turn locks from projects/, skips unchanged idle status/progress rewrites, and prioritizes new turns over settled ones', async () => {
  const f = await fixture(); calls = 0;
  for (let i = 0; i < 22; i++) {
    await f.hook('UserPromptSubmit', { turn_id: `settled_${i}`, prompt: `Use PostgreSQL option ${i}.` });
    await f.hook('Stop', { turn_id: `settled_${i}`, stop_hook_active: false, last_assistant_message: 'Done.' });
  }
  await processObservedCaptureQueue(f.store, { env: f.env, transport });
  await processObservedCaptureQueue(f.store, { env: f.env, transport });
  expect(calls).toBe(22);
  // Turn lock sentinels stay under observations/locks, not CONTEXTDECK_HOME/projects.
  const projectFiles = await fs.readdir(path.join(f.env.CONTEXTDECK_HOME, 'projects'));
  expect(projectFiles.filter(n => n.endsWith('.sentinel')).length).toBeLessThanOrEqual(4);
  // A new turn arriving behind 22 settled turns is processed on the very next pass.
  await f.hook('UserPromptSubmit', { turn_id: 'fresh_turn', prompt: 'Use Redis for cache.' });
  await f.hook('Stop', { turn_id: 'fresh_turn', stop_hook_active: false, last_assistant_message: 'Done.' });
  expect((await processObservedCaptureQueue(f.store, { env: f.env, transport })).processed).toBeGreaterThanOrEqual(1);
  expect(calls).toBe(23);
  // Idle re-scan does not rewrite already-settled status files.
  const statusDir = path.join(f.env.CONTEXTDECK_HOME, 'observations/status', localHash(f.store.deckDir));
  const statusFiles = await fs.readdir(statusDir);
  const mtimesBefore = await Promise.all(statusFiles.map(async n => (await fs.stat(path.join(statusDir, n))).mtimeMs));
  await new Promise(resolve => setTimeout(resolve, 25));
  await processObservedCaptureQueue(f.store, { env: f.env, transport });
  const mtimesAfter = await Promise.all(statusFiles.map(async n => (await fs.stat(path.join(statusDir, n))).mtimeMs));
  expect(mtimesAfter).toEqual(mtimesBefore);
});
