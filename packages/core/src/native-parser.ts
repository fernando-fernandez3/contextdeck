import { isDeepStrictEqual } from 'node:util';
import type { CaptureMessage } from './capture-domain.js';
import { SecurityError } from './errors.js';

export interface NativeTurn { id: string; complete: boolean; policy: boolean; messages: CaptureMessage[] }
export interface NativeState {
  offset: number; prefixHash: string; sourceIdentity: string; tail: string;
  verified: boolean; ordinal: number; turns: NativeTurn[]; messages: CaptureMessage[]; terminalIds: string[];
}
export const nativeInitialState = (): NativeState => ({ offset: 0, prefixHash: '', sourceIdentity: '', tail: '', verified: false, ordinal: -1, turns: [], messages: [], terminalIds: [] });
export interface NativeParseContext { session: string; project: string; permissionProfile: unknown }
/** Pinned 0.164.0 rollout contract. Authorization comes from protected enrollment;
 * explicit cli/user source and native per-content provenance corroborate it. */
export function parseNativeRecords(previous: NativeState, chunk: string, context: NativeParseContext): NativeState {
  const state = structuredClone(previous); const text = state.tail + chunk;
  if (Buffer.byteLength(text) > 2 * 1024 * 1024) throw new SecurityError('Native parser chunk limit exceeded.');
  const end = text.lastIndexOf('\n'); state.tail = text.slice(end + 1);
  if (Buffer.byteLength(state.tail) > 1024 * 1024) throw new SecurityError('Native partial record limit exceeded.');
  for (const line of text.slice(0, end + 1).split('\n').filter(Boolean)) {
    if (Buffer.byteLength(line) > 1024 * 1024) throw new SecurityError('Native record limit exceeded.');
    let record: any; try { record = JSON.parse(line); } catch { throw new SecurityError('Malformed native record.'); }
    const p = record.payload;
    if (!p || !Number.isSafeInteger(record.ordinal) || record.ordinal <= state.ordinal) throw new SecurityError('Native record order is unsupported or rewritten.');
    state.ordinal = record.ordinal;
    if (record.type === 'session_meta') {
      if (state.verified || p.id !== context.session || p.cwd !== context.project || p.cli_version !== '0.164.0' || p.source !== 'cli' || p.parent_thread_id || p.forked_from_id) throw new SecurityError('Unsupported native source or history.');
      state.verified = true; continue;
    }
    if (!state.verified) throw new SecurityError('Missing native source metadata.');
    if (record.type === 'compacted' || ['thread_rolled_back', 'session_resumed', 'context_compacted'].includes(p.type)) throw new SecurityError('Unsupported native history transition.');
    if (record.type === 'event_msg' && p.type === 'task_started') {
      const a = p.turn_attribution;
      if (!p.turn_id || a?.turn_id !== p.turn_id || a.turn_trigger !== 'user' || a.parent_turn_id || a.initiating_agent_path || a.root_turn_id !== p.turn_id || state.terminalIds.includes(p.turn_id) || state.turns.some(t => t.id === p.turn_id || !t.complete)) throw new SecurityError('Unsupported native turn source or steering.');
      state.turns.push({ id: p.turn_id, complete: false, policy: false, messages: [] }); continue;
    }
    const turn = state.turns.at(-1);
    if (record.type === 'turn_context') {
      if (!turn || p.turn_id !== turn.id || p.cwd !== context.project || p.approval_policy !== 'never' || !isDeepStrictEqual(p.permission_profile, context.permissionProfile)) throw new SecurityError('Native turn policy changed.');
      turn.policy = true;
    }
    if (record.type === 'event_msg' && p.type === 'task_complete') {
      if (!turn || turn.id !== p.turn_id || !turn.policy) throw new SecurityError('Unaligned native completion.');
      turn.complete = true;
    }
    if (record.type !== 'response_item' || !turn) continue;
    if (turn.complete) throw new SecurityError('Native content arrived after terminal completion.');
    if (p.type !== 'message') {
      turn.messages.push({ id: `barrier:${record.ordinal}`, role: 'unknown', origin: 'unknown', text: '', branch: context.session, turnId: turn.id }); continue;
    }
    const meta = p.internal_chat_message_metadata_passthrough;
    if (typeof p.id !== 'string' || p.id.length > 160 || state.messages.some(m => m.id === p.id) || state.turns.some(t => t.messages.some(m => m.id === p.id))) throw new SecurityError('Missing or repeated native message identity.');
    const message: CaptureMessage = { id: p.id, role: 'unknown', origin: 'unknown', text: '', branch: context.session, turnId: turn.id };
    if (p.role === 'user') {
      if (meta?.turn_id !== turn.id || !Array.isArray(p.content) || !Array.isArray(meta.content_item_metadata) || meta.content_item_metadata.length !== p.content.length || !Array.isArray(meta.content_item_kinds) || meta.content_item_kinds.length !== p.content.length) throw new SecurityError('Missing or misaligned native user provenance.');
      const origins = meta.content_item_metadata.map((m: any) => m?.provenance?.type);
      if (origins.some((origin: unknown) => !['user', 'harness'].includes(origin as string))) throw new SecurityError('Unknown native user provenance.');
      message.role = 'user'; message.origin = 'synthetic';
      if (origins.some((origin: string) => origin === 'user')) {
        if (p.content.length !== 1 || origins[0] !== 'user' || meta.content_item_kinds[0] !== 'user.text' || p.content[0].type !== 'input_text' || typeof p.content[0].text !== 'string') throw new SecurityError('Unsupported mixed native user provenance.');
        message.origin = 'human'; message.text = p.content[0].text;
      } else message.text = JSON.stringify(p.content);
    } else if (p.role === 'assistant') {
      if (meta?.turn_id !== turn.id || !Array.isArray(p.content) || !p.content.every((c: any) => c.type === 'output_text' && typeof c.text === 'string')) throw new SecurityError('Unsupported native assistant content.');
      message.role = 'assistant'; message.origin = 'assistant'; message.text = p.content.map((c: any) => c.text).join('\n');
    }
    if (message.text.length > 128 * 1024) throw new SecurityError('Native message is too large.');
    turn.messages.push(message);
  }
  if (state.turns.length > 32 || state.messages.length + state.turns.reduce((n, t) => n + t.messages.length, 0) > 20000) throw new SecurityError('Native pending or receipt limit exceeded.');
  return state;
}
export function finalizeNativeTurns(previous: NativeState, witnesses: { turnId: string; prompt: string }[]): NativeState {
  const state = structuredClone(previous);
  while (state.turns.length) {
    const turn = state.turns[0]; if (!turn.complete || !turn.policy) break;
    const humans = turn.messages.filter(m => m.origin === 'human');
    if (humans.length !== 1) throw new SecurityError('Unsupported native steering or missing user input.');
    const matching = witnesses.filter(w => w.turnId === turn.id);
    if (!matching.length) break;
    if (matching.length !== 1 || matching[0].prompt !== humans[0].text) throw new SecurityError('Ambiguous or mismatched native prompt witness.');
    state.messages.push(...turn.messages); state.terminalIds.push(turn.id); state.turns.shift();
  }
  return state;
}
