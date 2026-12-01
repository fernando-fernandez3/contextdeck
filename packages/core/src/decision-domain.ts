import crypto from 'node:crypto';
import { ConflictError } from './errors.js';
import type { Decision } from './schemas.js';

/** Pure domain identity. Store remains the sole locking and mutation authority. */
export function decisionIdentity(decision: Decision): string {
  return crypto.createHash('sha256').update(JSON.stringify([
    decision.id, decision.version ?? 1, decision.title, decision.summary, decision.rationale,
    decision.tags, decision.status, decision.supersedes, decision.supersededBy,
  ])).digest('hex');
}

export function assertDecisionVersion(decision: Decision, expectedVersion: number): void {
  if ((decision.version ?? 1) !== expectedVersion) {
    throw new ConflictError(`Decision ${decision.id} changed. Reload before correcting it.`);
  }
}
