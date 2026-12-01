import type { ContextDeckStore } from '../src/store.js';
import type { RefreshJobArtifactType } from '../src/schemas.js';
import { evaluateArtifactCoverage } from '../src/coverage.js';

/** Read the identity a caller would display, before attempting a mutation. */
export async function observeConfirmation(store: Pick<ContextDeckStore, 'getSnapshot'>, board: string, type: RefreshJobArtifactType, id: string) {
  const snapshot = await store.getSnapshot(board);
  const item = (type === 'diagram' ? snapshot.diagrams : type === 'media' ? snapshot.media : snapshot.quizzes).find(a => a.id === id);
  if (!item) throw new Error(`Missing fixture artifact ${id}`);
  return {
    artifactVersion: item.version,
    evaluationId: evaluateArtifactCoverage(item, snapshot.decisions).identity,
    expectedAgainst: snapshot.drift.staleArtifacts.find(a => a.artifactId === id)?.expectedAgainst ?? {},
  };
}
