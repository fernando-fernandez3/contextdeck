import { expect, it } from 'vitest';
import { CodexHistorySession } from '../src/codex-history.js';
const input = { codexHome: '/fixture/profile', projectRoot: '/synthetic', session: 'chat', turn: 'second' };
const initialized = { codexHome: input.codexHome, platformFamily: 'unix', platformOs: 'linux', userAgent: 'fixture/0.172.0' };
const metadata = { thread: { id: 'chat', sessionId: 'chat', cwd: '/synthetic', source: 'cli', historyMode: 'paginated', cliVersion: '0.172.0', parentThreadId: null, forkedFromId: null } };
const turn = (id: string, prompt: string, answer: string) => ({ id, status: 'completed', itemsView: 'full', error: null, items: [{ type: 'userMessage', id: id+'-u', content: [{ type: 'text', text: prompt, text_elements: [] }] }, { type: 'agentMessage', id: id+'-a', phase: 'final_answer', text: answer }] });
const first = turn('first', 'Which schedule?', 'I suggest daily summaries.'), second = turn('second', 'Yes, use that schedule.', 'Understood.');
it('reads and verifies adjacent public turns twice without any generation method', () => {
  const s = new CodexHistorySession(input), sent: any[] = [];
  const send = (line: string | null) => sent.push(line === null ? null : JSON.parse(line));
  for (const [index, result] of [initialized, metadata, { data: [first, second], nextCursor: null }, metadata, { data: [first, second], nextCursor: null }].entries()) s.accept(JSON.stringify({ id: index+1, result })+'\n', send);
  expect(s.result()).toMatchObject({ current: { turn: 'second', prompt: 'Yes, use that schedule.' }, previous: { turn: 'first', answer: 'I suggest daily summaries.' } });
  expect(sent.filter(x => x).map(x => x.method)).toEqual(['initialized', 'thread/read', 'thread/turns/list', 'thread/read', 'thread/turns/list']);
  expect(sent.at(-1)).toBeNull();
});

function response(s: CodexHistorySession, id: number, result: object, sent: any[] = []) {
  s.accept(JSON.stringify({ id, result })+'\n', line => sent.push(line === null ? null : JSON.parse(line)));
}
it('preserves the previous turn across pages and follows opaque cursors unchanged', () => {
  const s = new CodexHistorySession(input), sent: any[] = [];
  response(s,1,initialized,sent); response(s,2,metadata,sent);
  response(s,3,{data:[first],nextCursor:'opaque.cursor== '},sent);
  expect(sent.at(-1).params.cursor).toBe('opaque.cursor== ');
  response(s,4,{data:[second],nextCursor:null},sent); response(s,5,metadata,sent);
  response(s,6,{data:[first],nextCursor:'opaque.cursor== '},sent); response(s,7,{data:[second],nextCursor:null},sent);
  expect(s.result().previous?.turn).toBe('first');
});
it.each(['project','fork','session','steering','commentary','cancelled','changed','cursor','request','work'] as const)('rejects %s ambiguity without a history result', kind => {
  const s = new CodexHistorySession(input);
  response(s,1,initialized);
  if (['project','fork','session'].includes(kind)) {
    const t = {...metadata.thread, ...(kind==='project'?{cwd:'/another'}:kind==='fork'?{forkedFromId:'other'}:{sessionId:'other'})};
    expect(()=>response(s,2,{thread:t})).toThrow(); return;
  }
  response(s,2,metadata);
  if (kind==='request' || kind==='work') {
    expect(()=>s.accept(JSON.stringify({...(kind==='request'?{id:40}:{}),method:kind==='request'?'item/commandExecution/requestApproval':'turn/started',params:{}})+'\n',()=>{})).toThrow(); return;
  }
  if(kind==='cursor') { response(s,3,{data:[first],nextCursor:'same'}); expect(()=>response(s,4,{data:[],nextCursor:'same'})).toThrow(); return; }
  const prev=structuredClone(first),cur=structuredClone(second);
  if(kind==='steering') cur.items.push(cur.items[0]);
  if(kind==='commentary') cur.items[1].phase='commentary';
  if(kind==='cancelled') prev.status='interrupted';
  if(kind==='changed') {
    response(s,3,{data:[prev,cur],nextCursor:null}); response(s,4,metadata); prev.items[1].text='Another answer';
    expect(()=>response(s,5,{data:[prev,cur],nextCursor:null})).toThrow(); return;
  }
  expect(()=>response(s,3,{data:[prev,cur],nextCursor:null})).toThrow();
});
it('distinguishes a proven first turn from missing target and bounds output', () => {
  const s = new CodexHistorySession({...input,turn:'first'});
  response(s,1,initialized);response(s,2,metadata);response(s,3,{data:[first],nextCursor:null});response(s,4,metadata);response(s,5,{data:[first],nextCursor:null});
  expect(s.result().previous).toBeNull();
  const missing=new CodexHistorySession(input);response(missing,1,initialized);response(missing,2,metadata);
  expect(()=>response(missing,3,{data:[first],nextCursor:null})).toThrow('not found');
  expect(()=>new CodexHistorySession(input).accept('x'.repeat(4*1024*1024+1),()=>{})).toThrow('4 MiB');
});
it('verifies the selected native profile and rejects attached or delegated history', () => {
  const wrong=new CodexHistorySession(input);
  expect(()=>response(wrong,1,{...initialized,codexHome:'/different'})).toThrow();
  const attached=new CodexHistorySession(input);response(attached,1,initialized);
  expect(()=>response(attached,2,{thread:{...metadata.thread,attachedToThreadId:'other'}})).toThrow();
  const delegated=new CodexHistorySession(input);response(delegated,1,initialized);response(delegated,2,metadata);
  expect(()=>response(delegated,3,{data:[{...first,rootTurnId:'other'},second],nextCursor:null})).toThrow();
});
