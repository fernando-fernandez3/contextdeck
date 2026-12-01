import crypto from 'node:crypto';
import { z } from 'zod';
import type { Decision, Diagram, MediaArtifact, Quiz, RefreshJobArtifactType } from './schemas.js';
import { evaluateDecisionStaleness, resolveLatestDecision } from './drift.js';
import { decisionIdentity } from './decision-domain.js';
export const ArtifactCoverageSchema = z.object({
  scopeTags: z.array(z.string().max(100)).max(50).nullable(),
  evaluated: z.record(z.string(), z.string().regex(/^[a-f0-9]{64}$/)),
  artifactVersion: z.number().int().min(1),
  contentHash: z.string(),
}).strict();
export type ArtifactCoverage = z.infer<typeof ArtifactCoverageSchema>;
export interface CoverageNotice {
  artifactType: RefreshJobArtifactType; artifactId: string; title: string;
  artifactVersion: number; evaluationId: string; state: 'needs_review' | 'outdated';
  decisionIds: string[]; scopeTags: string[] | null;
}
const hash = (value: unknown) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function artifactDecisionReferences(artifact: Diagram | MediaArtifact | Quiz): string[] {
  return [...new Set([...artifact.basedOnDecisions, ...('questions' in artifact ? artifact.questions.flatMap(q => q.relatedDecisionIds) : [])])];
}
export function evaluateArtifactCoverage(artifact: Diagram | MediaArtifact | Quiz, decisions: Decision[]) {
  const coverage = artifact.coverage;
  const references = artifactDecisionReferences(artifact);
  const inferredTags = [...new Set(decisions.filter(d => references.includes(d.id)).flatMap(d => d.tags))].sort();
  const scopeTags = coverage ? coverage.scopeTags : inferredTags.length ? inferredTags : null;
  const decisionMap = new Map(decisions.map(d => [d.id, d]));
  const replacements = references.map(id => resolveLatestDecision(id, decisionMap)).filter((d): d is Decision => !!d);
  const relevant = decisions.filter(d => d.status === 'accepted' && (scopeTags === null || d.tags.length === 0 || references.includes(d.id) || replacements.some(r => r.id === d.id) || d.tags.some(t => scopeTags.includes(t))));
  const evaluated = Object.fromEntries(relevant.map(d => [d.id, decisionIdentity(d)]).sort(([a], [b]) => a.localeCompare(b)));
  const contentHash = hash('questions' in artifact ? artifact.questions : 'content' in artifact && typeof artifact.content === 'string' ? artifact.content : artifact.history.at(-1)?.contentHash ?? ['externalUrl' in artifact ? artifact.externalUrl : null, artifact.id]);
  const identity = hash([artifact.id, artifact.version, contentHash, scopeTags, evaluated, replacements.map(decisionIdentity), decisions.filter(d => references.includes(d.id)).map(decisionIdentity)]);
  const outdated = evaluateDecisionStaleness(references, decisionMap, artifact.confirmations).staleIds.length > 0;
  const gap = !coverage || coverage.artifactVersion !== artifact.version || coverage.contentHash !== contentHash || hash(coverage.evaluated) !== hash(evaluated);
  return { identity, outdated, gap, coverage: { scopeTags, evaluated, artifactVersion: artifact.version, contentHash } satisfies ArtifactCoverage };
}
