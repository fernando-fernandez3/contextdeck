import { z } from 'zod';
import { HarnessIdSchema, HealthStatusSchema, type BoardDossier } from './schema.js';
import { renderLiveContextMarkdown } from './store.js';

const PackWorkItemSchema = z
  .object({
    id: z.string().optional(),
    title: z.string(),
    detail: z.string().default(''),
    files: z.array(z.string()).default([]),
    branch: z.string().optional(),
    priority: z.enum(['high', 'medium', 'low']).optional(),
  })
  .strict();

const PackDecisionSchema = z
  .object({
    title: z.string(),
    choice: z.string().optional(),
    rationale: z.string().default('Recorded via Context Pack update.'),
    tradeoff: z.string().default('Accepted tradeoff recorded via pack update.'),
    status: z.enum(['accepted', 'open', 'superseded']).default('accepted'),
    linkedNodeIds: z.array(z.string()).default([]),
  })
  .strict();

const PackQuestionSchema = z
  .object({
    question: z.string(),
    context: z.string().default('Raised via Context Pack update.'),
    options: z.array(z.string()).default([]),
  })
  .strict();

const PackSessionSchema = z
  .object({
    sessionId: z.string().optional(),
    harness: HarnessIdSchema.optional(),
    label: z.string(),
    summary: z.string(),
    filesTouched: z.array(z.string()).default([]),
    status: z.enum(['active', 'synced', 'behind', 'ended']).default('synced'),
  })
  .strict();

/**
 * Strict Context Pack update payload accepted by `cdeck pack apply [file|-]`.
 * - Rejects unknown fields explicitly instead of silently dropping bot/agent data.
 * - Merges `now` / `next` / `blocked` additively by default (upsert by id or title);
 *   set `listMode: "replace"` only when deliberately replacing an entire list.
 */
export const PackUpdateSchema = z
  .object({
    northStar: z.string().optional(),
    executiveSummary: z.string().optional(),
    health: HealthStatusSchema.optional(),
    momentumNote: z.string().optional(),
    harness: HarnessIdSchema.optional(),
    summary: z.string().optional(),
    listMode: z.enum(['merge', 'replace']).default('merge'),
    now: z.array(PackWorkItemSchema).optional(),
    next: z.array(PackWorkItemSchema).optional(),
    blocked: z.array(PackWorkItemSchema).optional(),
    removeNowIds: z.array(z.string()).optional(),
    removeNextIds: z.array(z.string()).optional(),
    removeBlockedIds: z.array(z.string()).optional(),
    decisions: z.array(PackDecisionSchema).optional(),
    openQuestions: z.array(PackQuestionSchema).optional(),
    session: PackSessionSchema.optional(),
  })
  .strict();

export type PackUpdatePayload = z.infer<typeof PackUpdateSchema>;

export function parsePackUpdate(raw: string): PackUpdatePayload {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('Context Pack update input is empty.');
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1]!.trim() : trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    throw new Error('Could not find a JSON object in the Context Pack update payload.');
  }
  const json = JSON.parse(candidate.slice(start, end + 1));
  const res = PackUpdateSchema.safeParse(json);
  if (!res.success) {
    const details = res.error.issues
      .map((i) => `${i.path.length ? i.path.join('.') + ': ' : ''}${i.message}`)
      .join('; ');
    throw new Error(`Invalid Context Pack update payload: ${details}`);
  }
  return res.data;
}

export function renderContextPackWithProtocol(dossier: BoardDossier, includeProtocol = true): string {
  const base = renderLiveContextMarkdown(dossier);
  if (!includeProtocol) return base;
  return [
    base.trimEnd(),
    '',
    '## Sync Back Protocol (Web Chat / Bot Updates)',
    'Return a fenced ```json block matching this strict schema and apply it with `cdeck pack apply - --board ' + dossier.slug + '` (lists merge additively by default; pass `"listMode": "replace"` to replace entire lists):',
    '```json',
    JSON.stringify(
      {
        executiveSummary: 'Optional updated 2-sentence summary',
        health: dossier.state.health,
        listMode: 'merge',
        decisions: [
          {
            title: 'Decision title',
            choice: 'What was chosen',
            rationale: 'Why this choice won',
            tradeoff: 'Tradeoff accepted',
          },
        ],
        openQuestions: [{ question: 'Open question?', context: 'Why it matters', options: ['Option A', 'Option B'] }],
        now: [{ title: 'Active stream', detail: 'Current progress', files: [] }],
      },
      null,
      2,
    ),
    '```',
    '',
  ].join('\n');
}
