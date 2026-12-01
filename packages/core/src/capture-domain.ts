import { z } from 'zod';
import crypto from 'node:crypto';
import { ENTITY_ID_REGEX } from './ids.js';
import { CaptureSourceAuthorizationSchema, type CaptureSourceAuthorization } from './capture-authorization.js';
const localHash = (value: string) => crypto.createHash('sha256').update(value).digest('hex');

export const EvidenceSchema = z.object({
  messageId: z.string().min(1).max(160), sha256: z.string().regex(/^[a-f0-9]{64}$/),
  start: z.number().int().min(0), end: z.number().int().min(0),
  promptId: z.string().max(160).optional(), turnId: z.string().max(160).optional(), generationId: z.string().max(160).optional(), branch: z.string().max(160).optional(),
  role: z.enum(['user', 'assistant', 'tool', 'unknown']),
  origin: z.enum(['human', 'assistant', 'tool', 'synthetic', 'unknown']),
}).strict();
export const CaptureProvenanceSchema = z.object({
  harness: z.string().max(40), profile: z.string().max(80), sourceSession: z.string().max(160),
  sessionId: z.string().regex(ENTITY_ID_REGEX).optional(),
  branch: z.string().max(160), parserVersion: z.string().max(80), extractorVersion: z.string().max(80),
  messageKey: z.string().regex(/^[a-f0-9]{64}$/), evidence: z.array(EvidenceSchema).min(1).max(4),
  settingsRevision: z.number().int().min(1),
  sourceAuthorization: CaptureSourceAuthorizationSchema.optional(),
}).strict();
export type CaptureProvenance = z.infer<typeof CaptureProvenanceSchema>;
export interface CaptureMessage {
  id: string; role: 'user' | 'assistant' | 'tool' | 'unknown';
  origin: 'human' | 'assistant' | 'tool' | 'synthetic' | 'unknown';
  text: string; branch: string; promptId?: string; turnId?: string; generationId?: string;
}
export interface CaptureCandidate {
  title: string; kind: 'decision' | 'question'; evidence: z.infer<typeof EvidenceSchema>[];
  messageId: string; authority: boolean; replacesTitle?: string;
  candidateKey?: string; summary?: string; rationale?: string; tags?: string[];
  supersedes?: { id: string; version: number };
  conflictsWith?: string[];
}
const evidence = (m: CaptureMessage) => ({ messageId: m.id, sha256: localHash(m.text), start: 0, end: m.text.length, role: m.role, origin: m.origin, branch: m.branch, ...(m.promptId ? { promptId: m.promptId } : {}), ...(m.turnId ? { turnId: m.turnId } : {}), ...(m.generationId ? { generationId: m.generationId } : {}) });

// A bounded commitment grammar over individually authenticated messages. Never flatten roles,
// strip quotation markup, or execute extractor output. Unknown syntax remains unprocessed.
function directCommitment(text: string): string | null {
  if (text.length > 300 || /[\n\r<>`"“”]|\?|\b(if|hypothetically|example|quoted|imagine|maybe|might|could|would|unless|consider|said|says|according|option|proposal|suggestion|assuming|suppose|but|however)\b/i.test(text)) return null;
  if (/\b(investigat\w*|compar\w*|discuss\w*|revisit\w*|research\w*|explor\w*|evaluat\w*|ask|check|test|benchmark|tools?|tomorrow|whether)\b/i.test(text)) return null;
  const words = text.trim().split(/\s+/);
  const lower = words.map(w => w.toLowerCase().replace(/[.,!:]$/, ''));
  const prefixes = [['use'], ['choose'], ['keep'], ['adopt'], ['switch', 'to'], ['we', 'will', 'use'], ['we', 'will', 'keep'], ['we', 'will', 'adopt'], ['we', 'will', 'not', 'use'], ['we', 'decided', 'to', 'use'], ['we', 'decided', 'to', 'keep'], ['we', 'decided', 'to', 'adopt'], ['i', 'decided', 'to', 'use'], ["let's", 'use'], ["let's", 'keep'], ['decision:']];
  if (!prefixes.some(prefix => prefix.every((word, i) => word.endsWith(':') ? words[i]?.toLowerCase() === word : lower[i] === word) && words.length > prefix.length)) return null;
  if (lower.includes('or') || lower.includes('ignore') || lower.includes('pretend')) return null;
  return text.trim().replace(/[.!]$/, '').slice(0, 300);
}
export function explicitDecisionTopic(title: string): { choice: string; topic: string } | null {
  const match = title.toLowerCase().replace(/[.!]$/, '').replace(/^(?:we|i) (?:decided to|will) /, '').replace(/^let's /, '').replace(/^decision: /, '').match(/^(not )?(?:use|choose|adopt|keep|switch to) (.+) for (.+)$/);
  if (!match || match[3].length > 100) return null;
  return { choice: (match[1] ?? '') + match[2].trim(), topic: match[3].trim() };
}
export function capturedChoicesConflict(a: string, b: string): boolean {
  if (a.startsWith('not ') || b.startsWith('not ')) return a.replace(/^not /, '') === b.replace(/^not /, '') && a.startsWith('not ') !== b.startsWith('not ');
  return a !== b;
}
export function extractCaptureCandidates(messages: CaptureMessage[]): CaptureCandidate[] {
  const result: CaptureCandidate[] = [];
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (message.role !== 'user' || message.origin !== 'human') continue;
    if (/^[^\n<>`"“”]{3,300}\?$/.test(message.text.trim())) {
      result.push({ title: message.text.trim(), kind: 'question', messageId: message.id, evidence: [evidence(message)], authority: true });
      continue;
    }
    let title = directCommitment(message.text);
    const refs = [evidence(message)];
    // A contextual approval is evidence only together with its immediately preceding proposal.
    if (!title && ['yes', 'yes, do that', 'approved', 'go ahead', 'yes, let\'s do that'].includes(message.text.trim().toLowerCase().replace(/[.!]$/, ''))) {
      const antecedent = messages[i - 1];
      if (antecedent?.role === 'assistant' && antecedent.origin === 'assistant' && antecedent.branch === message.branch) {
        title = directCommitment(antecedent.text.replace(/^I (?:suggest|recommend):? /, ''));
        if (title) refs.push(evidence(antecedent));
      }
    }
    if (!title) continue;
    const replacement = title.match(/^(.*?) instead of (.+)$/i);
    result.push({ title: replacement?.[1] ?? title, kind: 'decision', messageId: message.id, evidence: refs, authority: true, ...(replacement ? { replacesTitle: replacement[2] } : {}) });
  }
  return result;
}

/** Diagnostic JSONL readers, never native authority adapters. A native role label never establishes human origin.
 * Text witnesses are ignored. Only the separate documented hook-native adapter grants authority.
 * Codex's format is unstable; only event_msg/user_message and response_item/message are recognized.
 */
export function parseCaptureTranscript(harness: string, raw: string, session: string, witnessedPrompts: string[]): CaptureMessage[] {
  if (Buffer.byteLength(raw) > 4 * 1024 * 1024) throw new Error('Transcript exceeds the capture read limit.');
  const complete = raw.endsWith('\n') ? raw : raw.slice(0, raw.lastIndexOf('\n') + 1);
  const lines = complete.split('\n').filter(Boolean);
  if (lines.length > 20000) throw new Error('Transcript exceeds the capture record limit.');
  // Text equality cannot authenticate a native turn. Kept argument for API compatibility.
  void witnessedPrompts;
  if (harness === 'cursor') throw new Error('Unsupported Cursor transcript serialization. Use portable ingest.');
  const messages: CaptureMessage[] = [];
  let codexSessionVerified = false;
  for (let i = 0; i < lines.length; i++) {
    let record: any;
    try { record = JSON.parse(lines[i]); } catch { throw new Error('Malformed transcript record. Cursor not advanced.'); }
    let role: CaptureMessage['role'] = 'unknown'; let text = ''; let synthetic = false;
    if (harness === 'claude-code') {
      if (['user', 'assistant'].includes(record.type) && record.sessionId !== session) throw new Error('Transcript session mismatch or unsupported missing session metadata.');
      role = ['user', 'assistant'].includes(record.type) ? record.type : 'unknown';
      const content = record.message?.content;
      text = typeof content === 'string' ? content : Array.isArray(content) && content.every((c: any) => c.type === 'text' && typeof c.text === 'string') ? content.map((c: any) => c.text).join('\n') : '';
      synthetic = Boolean(record.isMeta || record.isSynthetic || record.isSidechain || record.toolUseResult || record.sourceToolAssistantUUID);
    } else if (harness === 'codex') {
      if (record.type === 'session_meta') { if (record.payload?.id !== session) throw new Error('Transcript session mismatch.'); codexSessionVerified = true; }
      if (record.type === 'event_msg' && record.payload?.type === 'user_message') { role = 'user'; text = record.payload.message; }
      if (record.type === 'response_item' && record.payload?.type === 'message' && record.payload.role === 'assistant') {
        role = 'assistant'; text = (record.payload.content ?? []).filter((c: any) => c.type === 'output_text').map((c: any) => c.text).join('\n');
      }
      if (role !== 'unknown' && !codexSessionVerified) throw new Error('Unsupported Codex transcript without verified session metadata.');
      synthetic = Boolean(record.payload?.synthetic || record.payload?.source === 'hook' || record.payload?.source === 'tool');
    } else throw new Error('Unsupported capture harness.');
    if (typeof text !== 'string') throw new Error('Unsupported transcript content.');
    const nativeId = record.uuid ?? record.payload?.id;
    const turnId = record.payload?.turn_id ?? record.turn_id;
    const branch = record.branch_id ?? record.payload?.branch_id ?? record.parentUuid ?? 'unknown';
    messages.push({ id: typeof nativeId === 'string' ? nativeId : localHash(`${session}:${i}:${lines[i]}`), role, origin: synthetic ? 'synthetic' : role === 'assistant' ? 'assistant' : 'unknown', text, branch, ...(typeof turnId === 'string' ? { turnId } : {}) });
  }
  return messages;
}
export const OpenQuestionSchema = z.object({
  id: z.string().regex(/^question_[a-f0-9]{32}$/), title: z.string().min(1).max(300),
  status: z.enum(['open', 'resolved']).default('open'), version: z.number().int().min(1),
  resolutionDecisionId: z.string().nullable().default(null), provenance: CaptureProvenanceSchema,
});
export type OpenQuestion = z.infer<typeof OpenQuestionSchema>;
export interface CaptureBatch {
  stream: string; sourceIdentity: string; parserVersion: string; harness: string; profile: string;
  session: string; messages: CaptureMessage[];
  /** Adapter-owned enrollment evidence; does not change source role or origin. */
  sourceAuthorization?: CaptureSourceAuthorization;
  /** Adapter-owned canonical session link; never supplied by extraction output. */
  sessionExternalRef?: string;
  /** Native adapter supplies only terminal, fully witnessed ranges. No later reclassification. */
  finalizedNative?: boolean;
  nativeState?: import('./native-parser.js').NativeState;
}

/** Stable receipt identity, shared by publication and read-only archive validation. */
export function captureMessageHashes(batch: CaptureBatch, finalized: boolean): string[] {
  return batch.messages.map(m => localHash(JSON.stringify(finalized
    ? [m.id, m.role, m.text, m.branch, m.origin, m.turnId, m.promptId, m.generationId]
    : [m.id, m.role, m.text, m.branch])));
}
