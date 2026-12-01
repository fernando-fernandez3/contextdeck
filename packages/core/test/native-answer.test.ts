import { expect, it } from 'vitest';
import { NativeAnswerSession } from '../src/native-answer.js';
const input = { cwd: '/synthetic', model: 'gpt-6-astra', reasoning: 'high', prompt: 'Synthetic question' };
const head = [{ id: 1, result: {} }, { id: 2, result: { thread: { id: 'thread', ephemeral: true }, model: input.model, modelProvider: 'openai' } }, { id: 3, result: { turn: { id: 'turn' } } }];
const item = (phase = 'final_answer', type = 'agentMessage', text = 'SQLite is selected.') => ({ method: 'item/completed', params: { threadId: 'thread', turnId: 'turn', item: { id: 'answer', type, phase, text } } });
const end = { method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn', status: 'completed' } } };
function run(events: object[]) { const s = new NativeAnswerSession(input); for (const e of events) s.accept(JSON.stringify(e) + '\n', () => {}); return s.answer(); }
it('returns only phase-verified final text after completed turn, excluding commentary and tool output', () => {
 expect(run([...head, item('commentary', 'agentMessage', 'Checking...'), item('', 'commandExecution', 'PostgreSQL'), item(), end])).toBe('SQLite is selected.');
});
it('rejects commentary-only, missing phase, tool-only, interrupted and incomplete streams', () => {
 for (const phase of ['commentary', 'partial_answer', '']) expect(() => run([...head, item(phase), end])).toThrow();
 expect(() => run([...head, item('', 'commandExecution'), end])).toThrow();
 expect(() => run([...head, item()])).toThrow();
 expect(() => run([...head, item(), { ...end, params: { ...end.params, turn: { id: 'turn', status: 'interrupted' } } }])).toThrow();
 expect(() => run([...head, item(), item(), end])).toThrow();
 const s = new NativeAnswerSession(input); expect(() => s.accept('not json\n', () => {})).toThrow();
});
it('binds model, ephemeral thread and turn and rejects requests for extra authority', () => {
 expect(() => run([head[0], { ...head[1], result: { ...head[1].result, model: 'other' } }, item(), end])).toThrow();
 expect(() => run([...head, { id: 8, method: 'account/chatgptAuthTokens/refresh', params: {} }])).toThrow();
 expect(() => run([...head, { ...item(), params: { ...item().params, threadId: 'other' } }, end])).toThrow();
});
it('requires the turn acknowledgement and rejects oversize answers rather than truncating', () => {
 expect(() => run([...head.slice(0, 2), item(), end])).toThrow();
 expect(() => run([...head, item('final_answer', 'agentMessage', 'x'.repeat(190001)), end])).toThrow();
 expect(run([...head, item('final_answer', 'agentMessage', 'x'.repeat(190000)), end])).toHaveLength(190000);
});
it.each(['item/agentMessage/delta', 'item/commandExecution/outputDelta'])('rejects later work %s before and after turn completion', method => {
 const delta = { method, params: { threadId: 'thread', turnId: 'turn', delta: 'later' } };
 expect(() => run([...head, item(), delta, end])).toThrow();
 expect(() => run([...head, item(), end, delta])).toThrow();
});
it('permits bookkeeping after final answer without treating it as additional work', () => {
 expect(run([...head, item(), { method: 'thread/tokenUsage/updated', params: { threadId: 'thread' } }, end, { method: 'account/rateLimits/updated', params: {} }])).toBe('SQLite is selected.');
});
it('rejects malformed trailing records, duplicate acknowledgements and work after final answer', () => {
 for (const events of [[...head, item(), end, []], [...head, head[2], item(), end], [...head, item(), item('', 'commandExecution'), end]]) expect(() => run(events)).toThrow();
});
