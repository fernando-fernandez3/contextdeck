import { z } from 'zod';
import { SecurityError } from './errors.js';
import type { CaptureBatch } from './capture-domain.js';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
/** Local source enrollment, never an attestation of human authorship. */
export const CaptureSourceAuthorizationSchema = z.object({
  version: z.literal(1), kind: z.literal('owner-enrolled-project'),
  bindingRevision: z.string().uuid(), scopeHash: hash,
  sourceIdentity: hash, stream: z.string().min(1).max(200),
  anchorMessageIds: z.array(hash).min(1).max(200), evidenceHash: hash,
}).strict();
export type CaptureSourceAuthorization = z.infer<typeof CaptureSourceAuthorizationSchema>;

// A serialized witness is audit data, not a capability. Only the enrolled adapter
// supplies the in-process verifier; JSON ingestion and model output cannot mint it.
const verifiers = new WeakMap<CaptureBatch, { identity: string; deckDir: string; board: string; verify: () => Promise<void> }>();
export function bindCaptureAuthorization(batch: CaptureBatch, deckDir: string, board: string, verify: () => Promise<void>): void {
  const witness = CaptureSourceAuthorizationSchema.parse(batch.sourceAuthorization);
  if (witness.sourceIdentity !== batch.sourceIdentity || witness.stream !== batch.stream
    || new Set(witness.anchorMessageIds).size !== witness.anchorMessageIds.length
    || witness.anchorMessageIds.some(id => !batch.messages.some(m => m.id === id && m.role === 'user' && m.origin === 'unknown'))) throw new SecurityError('Source authorization does not match submitted prompt evidence.');
  verifiers.set(batch, { identity: JSON.stringify(batch), deckDir, board, verify });
}
export function captureAuthorizationGuard(batch: CaptureBatch, deckDir: string, board?: string): (resolvedBoard: string) => Promise<void> {
  if (!batch.sourceAuthorization) return async () => {};
  const bound = verifiers.get(batch);
  if (!bound || bound.deckDir !== deckDir || (board !== undefined && board !== bound.board) || bound.identity !== JSON.stringify(batch)) throw new SecurityError('Source authorization requires its unchanged enrolled adapter and board.');
  return async resolvedBoard => {
    if (resolvedBoard !== bound.board) throw new SecurityError('Source authorization belongs to another board.');
    await bound.verify();
  };
}
