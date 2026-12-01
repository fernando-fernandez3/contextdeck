import { expect, it } from 'vitest';
import { extractCaptureCandidates, parseCaptureTranscript } from '../src/index.js';
it('does not promote investigative instructions to commitments (supervisor R2)', () => {
 for (const text of ['We will investigate Redis performance.', 'Use your tools to compare PostgreSQL and SQLite.', "Let's revisit the storage choice tomorrow.", 'We decided to ask the team which storage engine to pick.', "Let's discuss whether PostgreSQL would work.", 'Use Redis instead of Postgres if the benchmark passes.']) {
  expect(extractCaptureCandidates([{ id: 'human', role: 'user', origin: 'human', text, branch: 'main' }]), text).toEqual([]);
 }
});
it('never assigns identical native approval text to the wrong antecedent (supervisor R1)', () => {
 const raw = [
  { type: 'session_meta', payload: { id: 'session01' } },
  { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'I suggest: Use Redis for storage.' }] } },
  { type: 'event_msg', payload: { type: 'user_message', message: 'Yes, do that.' } },
  { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'I suggest: Use PostgreSQL for storage.' }] } },
  { type: 'event_msg', payload: { type: 'user_message', message: 'Yes, do that.' } },
 ].map(x => JSON.stringify(x)).join('\n') + '\n';
 expect(extractCaptureCandidates(parseCaptureTranscript('codex', raw, 'session01', ['Yes, do that.']))).toEqual([]);
});
it('does not advertise arbitrary Cursor role/content fixtures as native capture', () => {
 expect(() => parseCaptureTranscript('cursor', JSON.stringify({ conversation_id: 'session01', role: 'user', content: 'Use Redis.' }) + '\n', 'session01', ['Use Redis.'])).toThrow(/unsupported/i);
});

it('accepts actual positive and negative commitments without changing their polarity', () => {
 for (const text of ['Use PostgreSQL for persistence.', 'We decided to keep SQLite for the local cache.', 'We will not use Redis.']) {
  const candidates = extractCaptureCandidates([{ id: text, role: 'user', origin: 'human', text, branch: 'native-turn' }]);
  expect(candidates).toHaveLength(1); expect(candidates[0].title).toBe(text.slice(0, -1)); expect(candidates[0].authority).toBe(true);
 }
});

it('keeps native source-account capability disabled independently of supplied fixture fields', async () => {
 const { nativeCaptureLimitation } = await import('../src/capture-capabilities.js');
 for (const harness of ['claude-code', 'codex', 'cursor']) expect(nativeCaptureLimitation(harness)).toMatch(/unsupported/);
});
