import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { SubscriptionAccounts, type SubscriptionOptions } from './subscription-auth.js';
import { SubscriptionError, subscriptionFailure, readSubscriptionBody, parseSubscriptionMediaType, sanitizeSubscriptionMediaType } from './subscription-http.js';
import { readSubscriptionFile, writeSubscriptionFile } from './subscription-storage.js';
import { localHash, readLocalProject, withLocalProjectLock } from './local-projects.js';
import { SecurityError, ValidationError } from './errors.js';
import { SemanticExtractionSchema, type SemanticCaptureTransport } from './semantic-capture.js';

const SelectionSchema = z.object({ version: z.literal(1), projectRoot: z.string(), deckDir: z.string(), board: z.string(), boardId: z.string(), bindingRevision: z.string().uuid(), account: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/), identity: z.string(), epoch: z.string().uuid(), model: z.string().regex(/^[A-Za-z0-9._-]{1,100}$/), reasoning: z.enum(['low', 'medium', 'high', 'xhigh']), generation: z.string().uuid(), enabled: z.boolean() }).strict();
type Selection = z.infer<typeof SelectionSchema>;
export type SubscriptionScope = { projectRoot: string; deckDir: string; board: string; boardId: string };
const recordPath = (accounts: SubscriptionAccounts, scope: SubscriptionScope) => path.join(accounts.directory, 'bindings', localHash(JSON.stringify([scope.projectRoot, scope.deckDir, scope.board])) + '.json');
const object = (properties: Record<string, unknown>) => ({ type: 'object', additionalProperties: false, properties, required: Object.keys(properties) });
const string = { type: 'string' };
const array = (items: unknown) => ({ type: 'array', items });
/** Strict wire schema. Domain limits and exact evidence are checked again locally. */
export const SUBSCRIPTION_EXTRACTION_SCHEMA = object({ schemaVersion: { type: 'integer', enum: [1] }, candidates: array(object({
  messageId: string, kind: { type: 'string', enum: ['decision', 'question'] }, intent: { type: 'string', enum: ['commitment', 'approval', 'proposal', 'question'] }, title: string, summary: string, rationale: string,
  tags: array(string), evidence: array(object({ messageId: string, quote: string })), supersedes: { anyOf: [object({ id: string, version: { type: 'integer' } }), { type: 'null' }] }, conflictsWith: array(string),
})) });
export function subscriptionRequest(prompt: string, model: string, reasoning: string) {
  if (Buffer.byteLength(prompt) > 160 * 1024) throw new SubscriptionError('input', 'input_limit');
  return { model, reasoning: { effort: reasoning }, input: [{ role: 'user', content: [{ type: 'input_text', text: prompt }] }], tools: [], tool_choice: 'none', store: false, stream: true, text: { format: { type: 'json_schema', name: 'contextdeck_capture', strict: true, schema: SUBSCRIPTION_EXTRACTION_SCHEMA } } };
}

/** No executor exists in this client. Only completed, correlated text is publishable. */
export class SubscriptionResponseStream {
  private buffer = ''; private event = ''; private data: string[] = []; private bytes = 0; private sequence = -1;
  private id?: string; private completed?: string; private ended = false;
  private items = new Map<string, { type: string; text: string; done?: any; textDone?: string }>();
  constructor(private model: string, private reasoning: string) {}
  accept(chunk: string) {
    this.bytes += Buffer.byteLength(chunk);
    if (this.bytes > 2 * 1024 * 1024) throw new SubscriptionError('stream', 'output_limit');
    this.buffer += chunk;
    while (this.buffer.includes('\n')) {
      const end = this.buffer.indexOf('\n'), line = this.buffer.slice(0, end).replace(/\r$/, ''); this.buffer = this.buffer.slice(end + 1);
      if (line === '') { this.dispatch(); continue; }
      if (line.startsWith(':')) continue;
      if (line.startsWith('event:')) this.event = line.slice(6).trim();
      else if (line.startsWith('data:')) this.data.push(line.slice(5).replace(/^ /, ''));
      else if (!line.startsWith('id:') && !line.startsWith('retry:')) throw new SubscriptionError('stream', 'unsupported_sse');
      if (this.data.reduce((n, v) => n + v.length, 0) > 512 * 1024) throw new SubscriptionError('stream', 'event_limit');
    }
    if (this.buffer.length > 512 * 1024) throw new SubscriptionError('stream', 'event_limit');
  }
  private dispatch() {
    const data = this.data.join('\n'), event = this.event; this.data = []; this.event = '';
    if (!data) return;
    if (data === '[DONE]') { if (!this.completed || this.ended) throw new SubscriptionError('stream', 'premature_end'); this.ended = true; return; }
    if (this.completed || this.ended) throw new SubscriptionError('stream', 'duplicate_terminal');
    let value: any; try { value = JSON.parse(data); } catch { throw new SubscriptionError('stream', 'invalid_json'); }
    if (!value || typeof value.type !== 'string' || (event && event !== value.type)) throw new SubscriptionError('stream', 'event_mismatch');
    if (value.sequence_number !== undefined) {
      if (!Number.isSafeInteger(value.sequence_number) || value.sequence_number <= this.sequence) throw new SubscriptionError('stream', 'sequence_mismatch');
      this.sequence = value.sequence_number;
    }
    if (['error', 'response.failed'].includes(value.type)) throw subscriptionFailure('inference', value.response ?? value);
    if (value.type === 'response.incomplete') throw new SubscriptionError('inference', 'incomplete');
    if (value.type === 'response.created') {
      if (this.id || typeof value.response?.id !== 'string') throw new SubscriptionError('stream', 'response_identity');
      this.id = value.response.id; return;
    }
    if (!this.id || (value.response_id !== undefined && value.response_id !== this.id)) throw new SubscriptionError('stream', 'response_identity');
    if (value.type === 'response.in_progress') { if (value.response?.id !== this.id) throw new SubscriptionError('stream', 'response_identity'); return; }
    if (value.type === 'response.output_item.added') {
      const item = value.item;
      if (!item || !['message', 'reasoning'].includes(item.type) || typeof item.id !== 'string' || this.items.has(item.id) || (item.type === 'message' && item.role !== 'assistant')) throw new SubscriptionError('stream', 'unexpected_output_item');
      this.items.set(item.id, { type: item.type, text: '' }); return;
    }
    if (value.type === 'response.completed') {
      const r = value.response;
      if (!r || r.id !== this.id || r.status !== 'completed' || r.error != null || r.incomplete_details != null || r.model !== this.model || r.reasoning?.effort !== this.reasoning || !Array.isArray(r.output) || r.output.length !== this.items.size) throw new SubscriptionError('stream', 'completion_mismatch');
      const messages: string[] = [], ids = new Set<string>();
      for (const item of r.output) {
        const old = this.items.get(item.id);
        if (!old?.done || ids.has(item.id) || !isDeepStrictEqual(old.done, item)) throw new SubscriptionError('stream', 'item_mismatch');
        ids.add(item.id);
        if (item.type === 'message') {
          const text = this.messageText(item);
          if (old.textDone !== text || old.text !== text) throw new SubscriptionError('stream', 'text_mismatch');
          messages.push(text);
        }
      }
      if (messages.length !== 1) throw new SubscriptionError('stream', 'expected_one_answer');
      this.completed = messages[0]; return;
    }
    const old = this.items.get(value.item_id ?? value.item?.id);
    if (!old || old.done) throw new SubscriptionError('stream', 'item_identity');
    if (value.type === 'response.output_item.done') {
      if (value.item.type !== old.type) throw new SubscriptionError('stream', 'item_mismatch');
      if (old.type === 'message') this.messageText(value.item);
      old.done = value.item; return;
    }
    if (old.type === 'reasoning' && ['response.reasoning_summary_part.added', 'response.reasoning_summary_part.done', 'response.reasoning_summary_text.delta', 'response.reasoning_summary_text.done', 'response.reasoning_text.delta', 'response.reasoning_text.done'].includes(value.type)) return;
    if (old.type !== 'message' || value.content_index !== 0) throw new SubscriptionError('stream', 'unexpected_output_item');
    if (value.type === 'response.content_part.added' || value.type === 'response.content_part.done') {
      if (value.part?.type !== 'output_text') throw new SubscriptionError('stream', 'refusal_or_nontext');
      return;
    }
    if (value.type === 'response.output_text.delta' && typeof value.delta === 'string' && old.textDone === undefined) { old.text += value.delta; return; }
    if (value.type === 'response.output_text.done' && typeof value.text === 'string' && old.textDone === undefined && old.text === value.text) { old.textDone = value.text; return; }
    throw new SubscriptionError('stream', 'unsupported_event');
  }
  private messageText(item: any): string {
    // Responses permits an absent phase. An explicit phase may never turn commentary into an answer.
    if (item.status !== 'completed' || item.role !== 'assistant' || (item.phase != null && item.phase !== 'final_answer') || !Array.isArray(item.content) || item.content.length !== 1 || item.content[0].type !== 'output_text' || typeof item.content[0].text !== 'string') throw new SubscriptionError('stream', 'refusal_or_nontext');
    return item.content[0].text;
  }
  result(): unknown {
    if (this.buffer.trim() || this.data.length || !this.completed) throw new SubscriptionError('stream', 'incomplete');
    try { return SemanticExtractionSchema.parse(JSON.parse(this.completed)); } catch { throw new SubscriptionError('output', 'invalid_extraction'); }
  }
}

export async function subscriptionModels(accounts: SubscriptionAccounts, account: string, selected?: { identity: string; epoch: string }, signal?: AbortSignal): Promise<{ model: string; name: string }[]> {
  const expected = selected ?? await accounts.selectedIdentity(account);
  const response = await accounts.request(account, expected, 'models', { headers: { Accept: 'application/json' }, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000) });
  const requestId = response.headers.get('x-request-id');
  let value: any; try { value = JSON.parse(await readSubscriptionBody(response)); } catch { throw new SubscriptionError('models', 'invalid_catalog', response.status, requestId); }
  if (!response.ok) throw subscriptionFailure('models', value, response.status, requestId);
  if (!Array.isArray(value?.models) || value.models.length > 1000 || value.models.some((m: any) => typeof m?.slug !== 'string' || typeof m?.display_name !== 'string')) throw new SubscriptionError('models', 'invalid_catalog', response.status, requestId);
  return value.models.filter((m: any) => m.visibility === 'list').map((m: any) => ({ model: m.slug as string, name: m.display_name as string }));
}
export async function configureSubscriptionCapture(scope: SubscriptionScope, choice: { account: string; model: string; reasoning: string } | null, options: SubscriptionOptions = {}) {
  const accounts = new SubscriptionAccounts(options), file = recordPath(accounts, scope);
  if (accounts.directory === scope.projectRoot || accounts.directory.startsWith(scope.projectRoot + path.sep)) throw new SecurityError('Subscription credentials must remain outside the work project.');
  const identity = choice ? await accounts.selectedIdentity(choice.account) : undefined;
  if (choice && !(await subscriptionModels(accounts, choice.account, identity)).some(m => m.model === choice.model)) throw new ValidationError('Selected model is unavailable to this ChatGPT subscription. No fallback was selected.');
  return withLocalProjectLock(scope.projectRoot, options, async () => {
    const binding = readLocalProject(scope.projectRoot, options);
    if (!binding || binding.deckDir !== scope.deckDir || binding.board !== scope.board) throw new SecurityError('Subscription capture requires the exact enrolled project and board.');
    if (!choice) { const old = await readSubscriptionFile(file); if (old) await writeSubscriptionFile(file, SelectionSchema.parse({ ...old, enabled: false, generation: randomUUID() })); return; }
    await accounts.assertSelection(choice.account, identity!);
    const value = SelectionSchema.parse({ version: 1, ...scope, ...choice, ...identity, bindingRevision: binding.revision, generation: randomUUID(), enabled: true });
    await writeSubscriptionFile(file, value);
  });
}
export async function subscriptionCaptureStatus(scope: SubscriptionScope, options: SubscriptionOptions = {}) {
  const raw = await readSubscriptionFile(recordPath(new SubscriptionAccounts(options), scope));
  return raw ? SelectionSchema.parse(raw) : null;
}
export async function resolveSubscriptionTransport(scope: SubscriptionScope, options: SubscriptionOptions = {}): Promise<SemanticCaptureTransport | undefined> {
  const selection = await subscriptionCaptureStatus(scope, options);
  if (!selection?.enabled) return undefined;
  const accounts = new SubscriptionAccounts(options);
  const revalidate = async () => {
    const binding = readLocalProject(scope.projectRoot, options), current = await subscriptionCaptureStatus(scope, options);
    if (!binding || binding.revision !== selection.bindingRevision || binding.deckDir !== scope.deckDir || binding.board !== scope.board || JSON.stringify(current) !== JSON.stringify(selection) || selection.boardId !== scope.boardId) throw new SubscriptionError('selection', 'project_or_board_changed');
    await accounts.assertSelection(selection.account, selection);
  };
  return { extractorVersion: 'openai-subscription-v1', model: selection.model, reasoning: selection.reasoning, revalidate,
    commitGuard: commit => accounts.withSelection(selection.account, selection, commit),
    extract: async ({ prompt, signal }) => {
      const timeout = AbortSignal.timeout(120000), selectionController = new AbortController();
      const combined = AbortSignal.any([timeout, selectionController.signal, ...(signal ? [signal] : [])]);
      let checking: Promise<void> | undefined;
      const timer = setInterval(() => {
        if (!checking) checking = revalidate().catch(error => selectionController.abort(error)).finally(() => { checking = undefined; });
      }, 1000);
      timer.unref();
      try {
        await revalidate(); combined.throwIfAborted();
        if (!(await subscriptionModels(accounts, selection.account, selection, combined)).some(m => m.model === selection.model)) throw new SubscriptionError('models', 'selected_model_unavailable');
        const response = await accounts.request(selection.account, selection, 'responses', { method: 'POST', headers: { Accept: 'text/event-stream', 'Content-Type': 'application/json' }, signal: combined, body: JSON.stringify(subscriptionRequest(prompt, selection.model, selection.reasoning)) }, send =>
          withLocalProjectLock(scope.projectRoot, options, () => accounts.withSelection(selection.account, selection, async () => {
            // Authorize dispatch against disable/rebind under the same lock; release
            // immediately after issuing HTTP so disable can abort the ongoing stream.
            await revalidate(); combined.throwIfAborted();
            const pending = send(); void pending.catch(() => {}); return { pending };
          })).then(value => value.pending));
        if (!response.ok) {
          let body: unknown; try { body = JSON.parse(await readSubscriptionBody(response)); } catch { body = null; }
          throw subscriptionFailure('inference', body, response.status, response.headers.get('x-request-id'));
        }
        if (parseSubscriptionMediaType(response.headers.get('content-type')) !== 'text/event-stream' || !response.body) {
          await response.body?.cancel();
          const detail = !response.body ? 'missing_body' : `content-type: ${sanitizeSubscriptionMediaType(response.headers.get('content-type'))}`;
          throw new SubscriptionError('stream', 'expected_sse', response.status, response.headers.get('x-request-id'), detail);
        }
        const parser = new SubscriptionResponseStream(selection.model, selection.reasoning), decoder = new TextDecoder('utf-8', { fatal: true }), reader = response.body.getReader();
        try {
          while (true) { combined.throwIfAborted(); const { done, value } = await reader.read(); if (done) break; parser.accept(decoder.decode(value, { stream: true })); }
          parser.accept(decoder.decode());
        } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
        combined.throwIfAborted(); const result = parser.result(); await revalidate(); return result;
      } catch (error) {
        signal?.throwIfAborted();
        const reason = selectionController.signal.aborted ? selectionController.signal.reason : error;
        const safe = reason instanceof SubscriptionError ? reason : new SubscriptionError('transport', timeout.aborted ? 'deadline' : 'protocol_error');
        if (safe.stage !== 'selection') await accounts.pause(selection.account, safe, selection);
        throw safe;
      } finally { clearInterval(timer); await checking; }
    },
  };
}
