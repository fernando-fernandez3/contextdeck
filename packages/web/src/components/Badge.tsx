import { useMemo } from 'react';
import { marked } from 'marked';
import type { Decision } from '../types';
import { Tooltip } from './Tooltip';

const HARNESS_DOT: Record<string, string> = {
  cursor: '#2563eb',
  'claude-code': '#c97a16',
  codex: '#1b7f58',
  grok: '#6b7280',
  windsurf: '#0f766e',
  antigravity: '#0f6a62',
  chatgpt: '#15803d',
  skill: '#b45309',
  fernando: '#334155',
  human: '#334155',
};

export function HarnessBadge({ harness }: { harness: string }) {
  const key = harness.toLowerCase();
  const dot = HARNESS_DOT[key] ?? '#79808d';
  return (
    <span className="inline-flex items-center gap-1.5 px-2 py-0.5 text-[11px] font-mono font-medium rounded-md border border-[var(--border)] bg-[var(--surface-2)] text-[var(--ink-2)]">
      <span
        className="w-1.5 h-1.5 rounded-full shrink-0"
        style={{ backgroundColor: dot }}
      />
      {harness}
    </span>
  );
}

export function StatusBadge({ status }: { status: string }) {
  if (status === 'active' || status === 'accepted') {
    return (
      <span className="inline-flex items-center gap-1.5 px-2 py-0.5 text-[11px] font-medium rounded-md border border-[var(--ok-border)] bg-[var(--ok-soft)] text-[var(--ok)]">
        <span className="w-1.5 h-1.5 rounded-full bg-current" />
        {status}
      </span>
    );
  }
  if (status === 'paused' || status === 'proposed') {
    return (
      <span className="inline-flex items-center gap-1.5 px-2 py-0.5 text-[11px] font-medium rounded-md border border-[var(--warn-border)] bg-[var(--warn-soft)] text-[var(--warn)]">
        <span className="w-1.5 h-1.5 rounded-full bg-current" />
        {status}
      </span>
    );
  }
  if (status === 'superseded') {
    return (
      <span className="inline-flex items-center px-2 py-0.5 text-[11px] font-medium rounded-md border border-[var(--danger-border)] bg-[var(--danger-soft)] text-[var(--danger)] line-through">
        {status}
      </span>
    );
  }
  return (
    <span className="inline-flex items-center px-2 py-0.5 text-[11px] font-medium rounded-md border border-[var(--border)] bg-[var(--surface-2)] text-[var(--muted)]">
      {status}
    </span>
  );
}

export function PriorityBadge({ priority }: { priority: string }) {
  if (priority === 'urgent') {
    return (
      <span className="inline-flex items-center px-1.5 py-0.5 text-[10px] font-mono uppercase tracking-wider font-semibold rounded border border-[var(--danger-border)] bg-[var(--danger-soft)] text-[var(--danger)]">
        {priority}
      </span>
    );
  }
  if (priority === 'high') {
    return (
      <span className="inline-flex items-center px-1.5 py-0.5 text-[10px] font-mono uppercase tracking-wider font-semibold rounded border border-[var(--warn-border)] bg-[var(--warn-soft)] text-[var(--warn)]">
        {priority}
      </span>
    );
  }
  return (
    <span className="inline-flex items-center px-1.5 py-0.5 text-[10px] font-mono uppercase tracking-wider font-medium rounded border border-[var(--border)] bg-[var(--surface-2)] text-[var(--muted)]">
      {priority}
    </span>
  );
}

export function DecisionChip({
  id,
  decisions,
  onInspect,
  prefix,
}: {
  id: string;
  decisions: Decision[];
  onInspect: (id: string) => void;
  prefix?: string;
}) {
  const decision = decisions.find((d) => d.id === id);
  const label = decision ? decision.title : id;
  const shortLabel = label.length > 42 ? `${label.slice(0, 39).trimEnd()}...` : label;

  return (
    <Tooltip
      title={decision ? decision.title : id}
      content={
        decision?.summary ||
        'Click to open this governing decision and see its full rationale and linked artifacts.'
      }
      impact={decision ? `Status: ${decision.status} · Click to inspect` : undefined}
    >
      <button
        type="button"
        onClick={() => onInspect(id)}
        className="inline-flex items-center gap-1 text-[11px] font-medium px-2 py-0.5 rounded-md bg-[var(--accent-soft)] border border-[var(--accent-border)] text-[var(--accent-ink)] hover:opacity-90 transition max-w-[260px]"
      >
        {prefix && <span className="opacity-70 shrink-0">{prefix}</span>}
        <span className="truncate">{shortLabel}</span>
      </button>
    </Tooltip>
  );
}

export function MarkdownView({
  content,
  className = '',
}: {
  content: string;
  className?: string;
}) {
  const html = useMemo(() => {
    const raw = marked.parse(content || '', { async: false, breaks: true }) as string;
    return raw.replace(
      /<a\s+href=/gi,
      '<a target="_blank" rel="noopener noreferrer" href=',
    );
  }, [content]);

  return (
    <div
      className={`md-prose text-sm ${className}`}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
