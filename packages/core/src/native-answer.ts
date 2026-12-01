import { SecurityError } from './errors.js';

/** Pinned exec JSONL drops AgentMessage.phase. The phase-preserving app-server
 * wire protocol is required for publication; commentary is never a fallback. */
export class NativeAnswerSession {
  private buffer = '';
  private initialized = false;
  private turnAcknowledged = false;
  private thread = '';
  private turn = '';
  private final: { id: string; text: string } | undefined;
  completed = false;
  readonly initial = JSON.stringify({ id: 1, method: 'initialize', params: { clientInfo: { name: 'contextdeck_native', version: '1' }, capabilities: { experimentalApi: true } } }) + '\n';
  constructor(private readonly input: { cwd: string; model: string; reasoning: string; prompt: string }) {}
  accept(chunk: string, send: (value: string | null) => void): void {
    this.buffer += chunk;
    while (this.buffer.includes('\n')) {
      const end = this.buffer.indexOf('\n'); const line = this.buffer.slice(0, end); this.buffer = this.buffer.slice(end + 1);
      let msg: any;
      try { msg = JSON.parse(line); } catch { throw new SecurityError('Malformed native answer stream.'); }
      if (!msg || typeof msg !== 'object' || Array.isArray(msg) || (msg.id === undefined && typeof msg.method !== 'string')) throw new SecurityError('Malformed native answer record.');
      if (msg.error || (msg.method === 'error') || (msg.method === 'model/rerouted')) throw new SecurityError('Native answer request failed.');
      const request = (id: number, method: string, params: object) => send(JSON.stringify({ id, method, params }) + '\n');
      if (msg.id !== undefined) {
        // No server request (auth refresh, approvals or tools) is authorized here.
        if (msg.method) throw new SecurityError('Unexpected native server request.');
        if (msg.id === 1 && !this.initialized) {
          this.initialized = true; send('{"method":"initialized"}\n');
          request(2, 'thread/start', { cwd: this.input.cwd, model: this.input.model, ephemeral: true });
        } else if (msg.id === 2 && this.initialized && !this.thread) {
          const r = msg.result;
          if (!r?.thread?.id || r.thread.ephemeral !== true || r.model !== this.input.model || r.modelProvider !== 'openai') throw new SecurityError('Native thread configuration drift.');
          this.thread = r.thread.id;
          request(3, 'turn/start', { threadId: this.thread, model: this.input.model, effort: this.input.reasoning, input: [{ type: 'text', text: this.input.prompt }] });
        } else if (msg.id === 3 && this.thread && !this.turnAcknowledged && msg.result?.turn?.id) {
          this.turnAcknowledged = true;
          this.alignTurn(msg.result.turn.id);
        } else throw new SecurityError('Unexpected native response.');
        continue;
      }
      const p = msg.params;
      // Item deltas and turn progress are work too, not just started/completed.
      // Bookkeeping (token usage, account rate limits) may trail a final answer.
      const work = msg.method.startsWith('item/') || msg.method.startsWith('turn/');
      if (work && (this.completed || (this.final && msg.method !== 'turn/completed'))) throw new SecurityError('Native work continued after final answer.');
      if (['turn/started', 'turn/completed', 'item/completed', 'item/started'].includes(msg.method)) {
        if (!this.thread || p?.threadId !== this.thread) throw new SecurityError('Native answer thread mismatch.');
        this.alignTurn(p.turn?.id ?? p.turnId);
        if (this.completed) throw new SecurityError('Native answer continued after completion.');
        if (this.final && msg.method !== 'turn/completed') throw new SecurityError('Native work continued after final answer.');
      }
      if (msg.method === 'item/completed' && p.item?.type === 'agentMessage') {
        const item = p.item;
        if (item.phase === 'final_answer') {
          // Consumers have a 190000-character publication ceiling. Reject here
          // rather than let a successful answer be silently shortened downstream.
          if (this.final || typeof item.id !== 'string' || typeof item.text !== 'string' || !item.text.trim() || item.text.length > 190000) throw new SecurityError('Invalid native final answer.');
          this.final = { id: item.id, text: item.text };
        } else if (this.final) throw new SecurityError('Native commentary after final answer.');
      }
      if (msg.method === 'turn/completed') {
        if (!this.turnAcknowledged || p.turn.status !== 'completed' || p.turn.error || !this.final) throw new SecurityError('Native turn has no completed final answer.');
        this.completed = true; send(null);
      }
    }
  }
  private alignTurn(id: unknown): void {
    if (typeof id !== 'string' || !id || (this.turn && this.turn !== id)) throw new SecurityError('Native answer turn mismatch.');
    this.turn = id;
  }
  answer(): string {
    if (!this.completed || this.buffer || !this.final) throw new SecurityError('Incomplete native answer stream.');
    return this.final.text;
  }
}
