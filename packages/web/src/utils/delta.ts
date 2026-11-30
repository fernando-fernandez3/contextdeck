import type { BoardSnapshot, Session } from '../types';

const MAX_DELTA_EVENTS = 100;

export interface SessionDeltaPayload {
  markdown: string;
  ackRevision: number;
  includedCount: number;
  totalMissedCount: number;
  omittedCount: number;
  historyIncomplete: boolean;
  missingRevisions: number[];
}

/**
 * Build a session sync delta markdown payload and compute the exact `ackRevision`
 * that can honestly be acknowledged without skipping any omitted or missing events (P1 #5, P1 #8).
 */
export function buildSessionDelta(
  snapshot: BoardSnapshot,
  session: Session,
  maxEvents = MAX_DELTA_EVENTS,
): SessionDeltaPayload {
  const sinceRev = session.lastSyncedRevision;
  const targetRev = snapshot.config.revision;
  const missedEvents = snapshot.events
    .filter((e) => e.revision > sinceRev && e.revision <= targetRev)
    .sort((a, b) => a.revision - b.revision);

  const presentRevs = new Set(missedEvents.map((e) => e.revision));
  const missingRevisions: number[] = [];
  if (targetRev > sinceRev) {
    for (let r = sinceRev + 1; r <= targetRev; r += 1) {
      if (!presentRevs.has(r)) {
        missingRevisions.push(r);
        if (missingRevisions.length >= 20) break;
      }
    }
  }
  const historyIncomplete = missingRevisions.length > 0;

  const includedEvents = missedEvents.slice(0, maxEvents);
  const omittedCount = missedEvents.length - includedEvents.length;

  // P1 #5 & P1 #8: Never advance ackRevision past missing history or omitted events.
  let ackRevision: number;
  if (historyIncomplete) {
    ackRevision = sinceRev;
  } else if (omittedCount > 0 && includedEvents.length > 0) {
    ackRevision = includedEvents[includedEvents.length - 1].revision;
  } else {
    ackRevision = targetRev;
  }

  const activeDecisions = snapshot.decisions.filter((d) => d.status === 'accepted');
  const openTasks = snapshot.tasks.filter((t) => t.column !== 'done');

  const lines: string[] = [
    `# ContextDeck Sync Delta: ${snapshot.config.title} (rev ${sinceRev} -> rev ${ackRevision})`,
    `Target session: \`${session.id}\` (${session.harness} · ${session.title})`,
    '',
    `## What Changed Since rev ${sinceRev} (${includedEvents.length}/${missedEvents.length} events)`,
  ];

  if (historyIncomplete) {
    lines.push(
      `- **Warning: Incomplete event history between r${sinceRev} and r${targetRev} (missing revisions: ${missingRevisions.join(', ')}). Session cursor NOT advanced.**`,
    );
  }
  if (includedEvents.length === 0) {
    if (!historyIncomplete) {
      lines.push('- No newer events recorded since your last sync.');
    }
  } else {
    for (const ev of includedEvents) {
      lines.push(`- **r${ev.revision}** (${ev.kind}): ${ev.summary}`);
    }
    if (omittedCount > 0) {
      lines.push(
        `- *(${omittedCount} newer event(s) beyond rev ${ackRevision} remain queued for the next sync delta.)*`,
      );
    }
  }

  if (activeDecisions.length > 0) {
    lines.push('', '## Current Active Decisions');
    for (const d of activeDecisions) {
      const sup = d.supersedes ? ` *(supersedes ${d.supersedes})*` : '';
      lines.push(`- **${d.id}**: ${d.title}${sup}${d.summary ? ` — ${d.summary}` : ''}`);
    }
  }

  if (openTasks.length > 0) {
    lines.push('', '## Open Tasks');
    for (const t of openTasks.slice(0, 10)) {
      lines.push(`- [${t.column}] **${t.id}** (${t.assignee}): ${t.title}`);
    }
  }

  lines.push(
    '',
    '---',
    'Continue your thread using these updated decisions. If you make a new decision or change direction, output a JSON update block or call `decision_record` via MCP.',
  );

  return {
    markdown: lines.join('\n'),
    ackRevision,
    includedCount: includedEvents.length,
    totalMissedCount: missedEvents.length,
    omittedCount,
    historyIncomplete,
    missingRevisions,
  };
}

export function buildSessionDeltaMarkdown(snapshot: BoardSnapshot, session: Session): string {
  return buildSessionDelta(snapshot, session).markdown;
}
