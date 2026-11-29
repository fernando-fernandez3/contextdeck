import type { BoardSnapshot, Session } from '../types';

export function buildSessionDeltaMarkdown(snapshot: BoardSnapshot, session: Session): string {
  const sinceRev = session.lastSyncedRevision;
  const missedEvents = snapshot.events.filter((e) => e.revision > sinceRev);
  const activeDecisions = snapshot.decisions.filter((d) => d.status === 'accepted');
  const openTasks = snapshot.tasks.filter((t) => t.column !== 'done');

  const lines: string[] = [
    `# ContextDeck Sync Delta: ${snapshot.config.title} (rev ${sinceRev} -> rev ${snapshot.config.revision})`,
    `Target session: \`${session.id}\` (${session.harness} · ${session.title})`,
    '',
    `## What Changed Since rev ${sinceRev} (${missedEvents.length} events)`,
  ];

  if (missedEvents.length === 0) {
    lines.push('- No newer events recorded since your last sync.');
  } else {
    for (const ev of missedEvents.slice(-20)) {
      lines.push(`- **r${ev.revision}** (${ev.kind}): ${ev.summary}`);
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

  return lines.join('\n');
}
