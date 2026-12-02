import { z } from 'zod';
import { HarnessIdSchema, HealthStatusSchema, type BoardDossier } from './schema.js';
import { renderLiveContextMarkdown } from './store.js';

/**
 * Structured Context Pack update payload accepted by `cdeck pack apply [file|-]`
 * (raw JSON or Markdown with a fenced ```json block, e.g., from web chats or automation bots).
 */
export const PackUpdateSchema = z.object({
  northStar: z.string().optional(),
  executiveSummary: z.string().optional(),
  health: HealthStatusSchema.optional(),
  momentumNote: z.string().optional(),
  harness: HarnessIdSchema.optional(),
  summary: z.string().optional(),
  now: z
    .array(
      z.object({
        id: z.string().optional(),
        title: z.string(),
        detail: z.string().default(''),
        files: z.array(z.string()).default([]),
        branch: z.string().optional(),
      }),
    )
    .optional(),
  next: z
    .array(
      z.object({
        id: z.string().optional(),
        title: z.string(),
        detail: z.string().default(''),
        files: z.array(z.string()).default([]),
        priority: z.enum(['high', 'medium', 'low']).optional(),
      }),
    )
    .optional(),
  blocked: z
    .array(
      z.object({
        id: z.string().optional(),
        title: z.string(),
        detail: z.string().default(''),
        files: z.array(z.string()).default([]),
      }),
    )
    .optional(),
  decisions: z
    .array(
      z.object({
        title: z.string(),
        choice: z.string().optional(),
        rationale: z.string().default('Recorded via Context Pack update.'),
        tradeoff: z.string().default('Accepted tradeoff recorded via pack update.'),
        status: z.enum(['accepted', 'open', 'superseded']).default('accepted'),
        linkedNodeIds: z.array(z.string()).default([]),
      }),
    )
    .optional(),
  openQuestions: z
    .array(
      z.object({
        question: z.string(),
        context: z.string().default('Raised via Context Pack update.'),
        options: z.array(z.string()).default([]),
      }),
    )
    .optional(),
  session: z
    .object({
      sessionId: z.string().optional(),
      harness: HarnessIdSchema.optional(),
      label: z.string(),
      summary: z.string(),
      filesTouched: z.array(z.string()).default([]),
      status: z.enum(['active', 'synced', 'behind', 'ended']).default('synced'),
    })
    .optional(),
});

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
  return PackUpdateSchema.parse(JSON.parse(candidate.slice(start, end + 1)));
}

export function renderContextPackWithProtocol(dossier: BoardDossier, includeProtocol = true): string {
  const base = renderLiveContextMarkdown(dossier);
  if (!includeProtocol) return base;
  return [
    base.trimEnd(),
    '',
    '## Sync Back Protocol (Web Chat / Bot Updates)',
    'Return a fenced ```json block matching this schema and apply it with `cdeck pack apply - --board ' + dossier.slug + '`:',
    '```json',
    JSON.stringify(
      {
        executiveSummary: 'Optional updated 2-sentence summary',
        health: dossier.state.health,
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
