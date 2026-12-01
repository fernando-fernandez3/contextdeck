import { expect, it } from 'vitest';
import { parseNativeRecords, nativeInitialState, finalizeNativeTurns } from '../src/native-parser.js';
const context = { session: 'thread', project: '/project', permissionProfile: { type: 'managed', file_system: { type: 'restricted', entries: [] }, network: 'restricted' } };
const record = (type: string, payload: object, ordinal: number) => JSON.stringify({ type, payload, ordinal });
const start = () => [record('session_meta', { id: 'thread', source: 'cli', cli_version: '0.164.0', cwd: '/project' }, 0), record('event_msg', { type: 'task_started', turn_id: 'turn', turn_attribution: { turn_id: 'turn', turn_trigger: 'user', root_turn_id: 'turn', parent_turn_id: null, initiating_agent_path: null } }, 1), record('turn_context', { turn_id: 'turn', cwd: '/project', approval_policy: 'never', permission_profile: context.permissionProfile }, 2)];
const message = (id: string, text: string, origin = 'user', ordinal = 3) => record('response_item', { type: 'message', id, role: 'user', content: [{ type: 'input_text', text }], internal_chat_message_metadata_passthrough: { turn_id: 'turn', content_item_kinds: [origin === 'user' ? 'user.text' : 'unknown'], content_item_metadata: [{ provenance: { type: origin, ...(origin === 'harness' ? { hook: true } : {}) } }] } }, ordinal);
const terminal = record('event_msg', { type: 'task_complete', turn_id: 'turn' }, 5);
it('retains an original human input followed by a user-shaped synthetic continuation', () => {
  const state = parseNativeRecords(nativeInitialState(), [...start(), message('msg_1', 'Use SQLite.'), message('msg_2', 'Use Postgres.', 'harness', 4), terminal].join('\n') + '\n', context);
  const finalized = finalizeNativeTurns(state, [{ turnId: 'turn', prompt: 'Use SQLite.' }]);
  expect(finalized.messages.map(m => m.origin)).toEqual(['human', 'synthetic']);
  expect(finalized.messages[0].id).toBe('msg_1');
});
it('waits across partial lines, terminal lag and late witnesses without retiring the human', () => {
  const state = parseNativeRecords(nativeInitialState(), start().join('\n') + '\n' + message('msg_1', 'Use SQLite.').slice(0, 50), context);
  expect(finalizeNativeTurns(state, []).messages).toEqual([]);
  const completed = parseNativeRecords(state, message('msg_1', 'Use SQLite.').slice(50) + '\n' + terminal + '\n', context);
  expect(finalizeNativeTurns(completed, []).messages).toEqual([]);
  expect(finalizeNativeTurns(completed, [{ turnId: 'turn', prompt: 'Use SQLite.' }]).messages).toHaveLength(1);
});
it('rejects exec, ambiguous steering, history and missing/misaligned provenance', () => {
  expect(() => parseNativeRecords(nativeInitialState(), start().join('\n').replace('"cli"', '"exec"') + '\n', context)).toThrow(/source/);
  const malformed = message('msg_1', 'Use SQLite.').replace('"content_item_metadata":[', '"content_item_metadata_missing":[');
  expect(() => parseNativeRecords(nativeInitialState(), [...start(), malformed].join('\n') + '\n', context)).toThrow(/provenance/);
  const steered = parseNativeRecords(nativeInitialState(), [...start(), message('msg_1', 'Use SQLite.'), message('msg_2', 'Use SQLite.', 'user', 4), terminal].join('\n') + '\n', context);
  expect(() => finalizeNativeTurns(steered, [{ turnId: 'turn', prompt: 'Use SQLite.' }])).toThrow(/steering/);
  expect(() => parseNativeRecords(nativeInitialState(), [...start(), record('compacted', {}, 3)].join('\n') + '\n', context)).toThrow(/history/);
});
