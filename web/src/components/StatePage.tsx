import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  CircleDot,
  Compass,
  GitBranch,
  HelpCircle,
  Plus,
  Sparkles,
} from 'lucide-react';
import type { BoardDossier, HealthStatus } from '../../../src/schema';
import { ArchitectureExplorer } from './ArchitectureExplorer';

interface StatePageProps {
  dossier: BoardDossier;
  depth: 1 | 2 | 3;
  selectedNodeId: string | null;
  onSelectNode: (nodeId: string | null) => void;
  onMarkVisited: () => Promise<void>;
  onRecordDecision: (payload: {
    title: string;
    choice: string;
    rationale: string;
    tradeoff?: string;
    resolvesQuestionId?: string;
  }) => Promise<void>;
  onRecordQuestion: (payload: { question: string; context?: string }) => Promise<void>;
  onGoLearn: () => void;
}

const HEALTH_STYLE: Record<HealthStatus, { label: string; cls: string }> = {
  'on-track': {
    label: 'On Track',
    cls: 'bg-[var(--green-soft)] text-[var(--green)] border-[var(--green-border)]',
  },
  shipping: {
    label: 'Shipping',
    cls: 'bg-[var(--accent-soft)] text-[var(--accent)] border-[var(--accent-border)]',
  },
  pivoting: {
    label: 'Pivoting',
    cls: 'bg-[var(--amber-soft)] text-[var(--amber)] border-[var(--amber-border)]',
  },
  'at-risk': {
    label: 'At Risk',
    cls: 'bg-[var(--red-soft)] text-[var(--red)] border-[var(--red-border)]',
  },
};

export function StatePage({
  dossier,
  depth,
  selectedNodeId,
  onSelectNode,
  onMarkVisited,
  onRecordDecision,
  onRecordQuestion,
  onGoLearn,
}: StatePageProps) {
  const [decisionFilter, setDecisionFilter] = useState<'all' | 'accepted' | 'open' | 'superseded'>('all');
  const [expandedDecisionId, setExpandedDecisionId] = useState<string | null>(
    dossier.state.decisions[0]?.id ?? null,
  );
  const [captureInput, setCaptureInput] = useState('');
  const [captureSubmitting, setCaptureSubmitting] = useState(false);
  const [captureToast, setCaptureToast] = useState<string | null>(null);
  const [resolvingQId, setResolvingQId] = useState<string | null>(null);
  const [resolveChoice, setResolveChoice] = useState('');

  const health = HEALTH_STYLE[dossier.state.health] ?? HEALTH_STYLE['on-track'];
  const unseenEntries = useMemo(
    () => dossier.history.filter((h) => h.revision > (dossier.lastVisitedRevision ?? 0)),
    [dossier.history, dossier.lastVisitedRevision],
  );
  const shiftedBullets = useMemo(
    () => unseenEntries.flatMap((h) => h.whatShifted).slice(0, 4),
    [unseenEntries],
  );

  const filteredDecisions = useMemo(() => {
    if (decisionFilter === 'all') return dossier.state.decisions;
    return dossier.state.decisions.filter((d) => d.status === decisionFilter);
  }, [dossier.state.decisions, decisionFilter]);

  const handleQuickCapture = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = captureInput.trim();
    if (!text) return;
    setCaptureSubmitting(true);
    try {
      if (text.endsWith('?')) {
        await onRecordQuestion({ question: text });
        setCaptureToast('Added to Open Questions & synced LIVE_CONTEXT.md');
      } else {
        await onRecordDecision({
          title: text,
          choice: text,
          rationale: 'Recorded directly during project review.',
        });
        setCaptureToast('Recorded as Accepted Decision & synced LIVE_CONTEXT.md');
      }
      setCaptureInput('');
      window.setTimeout(() => setCaptureToast(null), 3500);
    } finally {
      setCaptureSubmitting(false);
    }
  };

  const handleResolveQuestion = async (questionId: string, questionText: string) => {
    const choice = resolveChoice.trim();
    if (!choice) return;
    setCaptureSubmitting(true);
    try {
      await onRecordDecision({
        title: questionText.replace(/\?$/, ''),
        choice,
        rationale: `Resolved open question: "${questionText}"`,
        resolvesQuestionId: questionId,
      });
      setResolvingQId(null);
      setResolveChoice('');
    } finally {
      setCaptureSubmitting(false);
    }
  };

  const jumpDecision = (decisionId: string) => {
    setDecisionFilter('all');
    setExpandedDecisionId(decisionId);
    const el = document.getElementById(`decision-${decisionId}`);
    el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };

  return (
    <div className="space-y-6 pb-12">
      {/* Non-Destructive Sync Warning Banner (when background CLI auth/quota fails; board content is preserved!) */}
      {dossier.lastSyncError && (
        <div className="card-surface flex items-start gap-2.5 px-4 sm:px-5 py-3 bg-[var(--amber-soft)] border-[var(--amber-border)] text-xs text-[var(--ink)]">
          <AlertTriangle className="h-4 w-4 shrink-0 text-[var(--amber)] mt-0.5" />
          <div className="min-w-0">
            <span className="font-semibold text-[var(--amber)] mr-1.5">Last background sync skipped (board preserved):</span>
            <span className="text-[var(--ink-secondary)] break-words">{dossier.lastSyncError}</span>
          </div>
        </div>
      )}

      {/* What Shifted Since Last Visit Banner */}
      {unseenEntries.length > 0 && shiftedBullets.length > 0 && (
        <div className="card-surface px-4 sm:px-5 py-3.5 bg-[var(--accent-soft)] border-[var(--accent-border)] space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-mono-ui font-semibold uppercase tracking-wider text-[var(--accent)]">
              <Sparkles className="h-3.5 w-3.5 shrink-0" />
              <span>What shifted since your last visit (rev {dossier.lastVisitedRevision} → {dossier.revision})</span>
            </div>
            <button
              type="button"
              onClick={() => void onMarkVisited()}
              className="btn-secondary flex items-center gap-1.5 px-3 py-1 text-xs shrink-0 cursor-pointer"
            >
              <Check className="h-3.5 w-3.5" />
              Mark caught up
            </button>
          </div>
          <ul className="space-y-1.5 text-sm text-[var(--ink)]">
            {shiftedBullets.map((item, i) => (
              <li key={i} className="flex items-start gap-2">
                <span className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent)]" />
                <span className="min-w-0 flex-1 leading-snug">{item}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Hero Executive Brief */}
      <section className="card-surface p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0 flex-1 space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium ${health.cls}`}>
                <span className="h-1.5 w-1.5 rounded-full bg-current" />
                {health.label}
              </span>
              <span className="inline-flex items-center gap-1 rounded-md border border-[var(--border)] bg-[var(--surface-subtle)] px-2 py-0.5 font-mono-ui text-xs text-[var(--ink-secondary)]">
                <GitBranch className="h-3 w-3" />
                {dossier.branch} @ {dossier.headSha.slice(0, 7)}
              </span>
              <span className="font-mono-ui text-xs text-[var(--ink-muted)]">
                {dossier.metrics.fileCount} files · {dossier.metrics.totalLoc.toLocaleString()} LOC · rev {dossier.revision}
              </span>
              {dossier.scopePaths.length > 0 && (
                <span className="rounded-md border border-[var(--border)] bg-[var(--surface-subtle)] px-2 py-0.5 font-mono-ui text-xs text-[var(--ink-secondary)]">
                  scope: {dossier.scopePaths.join(', ')}
                </span>
              )}
              {dossier.extraRepos.length > 0 && (
                <span className="rounded-md border border-[var(--border)] bg-[var(--surface-subtle)] px-2 py-0.5 font-mono-ui text-xs text-[var(--ink-secondary)]">
                  +{dossier.extraRepos.length} companion repo{dossier.extraRepos.length > 1 ? 's' : ''}
                </span>
              )}
            </div>

            <h1 className="text-2xl sm:text-[1.75rem] font-bold tracking-tight text-[var(--ink)]">
              {dossier.title}
            </h1>

            <div className="flex items-start gap-2 pt-0.5">
              <Compass className="mt-0.5 h-4 w-4 shrink-0 text-[var(--accent)]" />
              <p className="text-[0.95rem] font-medium text-[var(--ink)] leading-snug">
                {dossier.state.northStar}
              </p>
            </div>

            {depth >= 2 && (
              <p className="text-sm leading-relaxed text-[var(--ink-secondary)] max-w-4xl">
                {dossier.state.executiveSummary}
              </p>
            )}
          </div>

          {/* Right Quick Pulse & Learn CTA */}
          <div className="flex flex-col items-start lg:items-end justify-between gap-3 w-full lg:w-auto lg:shrink-0 lg:max-w-xs min-w-0">
            <div className="card-subtle px-3.5 py-2.5 text-xs text-[var(--ink-secondary)] w-full">
              <div className="font-mono-ui text-[0.65rem] uppercase tracking-wider text-[var(--ink-muted)]">
                Momentum
              </div>
              <div className="mt-1 font-medium text-[var(--ink)] leading-snug">{dossier.state.momentumNote}</div>
            </div>
            <button
              type="button"
              onClick={onGoLearn}
              className="btn-secondary flex items-center gap-1.5 px-3.5 py-2 text-xs cursor-pointer"
            >
              Deep Dive, Video &amp; Mastery Check
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      </section>

      {/* Centerpiece: Interactive Architecture & Data-Flow Explorer */}
      <ArchitectureExplorer
        dossier={dossier}
        depth={depth}
        selectedNodeId={selectedNodeId}
        onSelectNode={onSelectNode}
        onJumpDecision={jumpDecision}
      />

      {/* Direction Strip: Now / Next / Blocked & Open Calls */}
      <section className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {/* NOW */}
        <div className="card-surface p-5 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="font-mono-ui text-xs font-semibold uppercase tracking-wider text-[var(--accent)] flex items-center gap-1.5">
              <CircleDot className="h-3.5 w-3.5" />
              In Flight Now
            </h2>
            <span className="font-mono-ui text-xs text-[var(--ink-muted)]">{dossier.state.now.length}</span>
          </div>
          <div className="space-y-3">
            {dossier.state.now.length === 0 ? (
              <p className="text-xs text-[var(--ink-muted)]">No active workstreams recorded.</p>
            ) : (
              dossier.state.now.map((item) => (
                <div key={item.id} className="border-t border-[var(--border)] pt-2.5 first:border-t-0 first:pt-0">
                  <div className="text-sm font-semibold text-[var(--ink)] leading-snug">{item.title}</div>
                  {depth >= 2 && (
                    <p className="mt-1 text-xs leading-relaxed text-[var(--ink-secondary)]">{item.detail}</p>
                  )}
                  {depth >= 2 && item.files.length > 0 && (
                    <div className="mt-1.5 flex flex-wrap gap-1">
                      {item.files.slice(0, depth === 3 ? 5 : 2).map((f) => (
                        <span
                          key={f}
                          className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono-ui text-[0.68rem] text-[var(--ink-muted)] break-all"
                        >
                          {f}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              ))
            )}
          </div>
        </div>

        {/* NEXT */}
        <div className="card-surface p-5 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="font-mono-ui text-xs font-semibold uppercase tracking-wider text-[var(--ink)] flex items-center gap-1.5">
              <ArrowRight className="h-3.5 w-3.5 text-[var(--ink-muted)]" />
              Next Milestones
            </h2>
            <span className="font-mono-ui text-xs text-[var(--ink-muted)]">{dossier.state.next.length}</span>
          </div>
          <div className="space-y-3">
            {dossier.state.next.length === 0 ? (
              <p className="text-xs text-[var(--ink-muted)]">No queued milestones.</p>
            ) : (
              dossier.state.next.map((item) => (
                <div key={item.id} className="border-t border-[var(--border)] pt-2.5 first:border-t-0 first:pt-0">
                  <div className="flex items-start justify-between gap-2">
                    <div className="text-sm font-semibold text-[var(--ink)] leading-snug">{item.title}</div>
                    {item.priority === 'high' && (
                      <span className="shrink-0 rounded bg-[var(--amber-soft)] border border-[var(--amber-border)] px-1.5 py-0.5 font-mono-ui text-[0.65rem] text-[var(--amber)]">
                        P0
                      </span>
                    )}
                  </div>
                  {depth >= 2 && (
                    <p className="mt-1 text-xs leading-relaxed text-[var(--ink-secondary)]">{item.detail}</p>
                  )}
                </div>
              ))
            )}
          </div>
        </div>

        {/* BLOCKED & OPEN CALLS */}
        <div className="card-surface p-5 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="font-mono-ui text-xs font-semibold uppercase tracking-wider text-[var(--amber)] flex items-center gap-1.5">
              <AlertTriangle className="h-3.5 w-3.5" />
              Blockers &amp; Open Calls
            </h2>
            <span className="font-mono-ui text-xs text-[var(--ink-muted)]">
              {dossier.state.blocked.length + dossier.state.openQuestions.length}
            </span>
          </div>
          <div className="space-y-3">
            {dossier.state.blocked.map((item) => (
              <div key={item.id} className="rounded-lg bg-[var(--red-soft)] border border-[var(--red-border)] p-2.5">
                <div className="text-xs font-semibold text-[var(--red)]">{item.title}</div>
                <p className="mt-0.5 text-xs text-[var(--ink-secondary)]">{item.detail}</p>
              </div>
            ))}
            {dossier.state.openQuestions.map((q) => (
              <div key={q.id} className="border-t border-[var(--border)] pt-2.5 first:border-t-0 first:pt-0">
                <div className="flex items-start gap-1.5 text-sm font-medium text-[var(--ink)]">
                  <HelpCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--amber)]" />
                  <span>{q.question}</span>
                </div>
                <p className="mt-1 text-xs text-[var(--ink-secondary)]">{q.context}</p>
                {resolvingQId === q.id ? (
                  <div className="mt-2 space-y-1.5">
                    {q.options.length > 0 && (
                      <div className="flex flex-wrap gap-1">
                        {q.options.map((opt) => (
                          <button
                            key={opt}
                            type="button"
                            onClick={() => setResolveChoice(opt)}
                            className="rounded border border-[var(--border-strong)] bg-[var(--surface-subtle)] px-2 py-0.5 text-xs text-[var(--ink)] hover:bg-[var(--surface-hover)] cursor-pointer"
                          >
                            {opt}
                          </button>
                        ))}
                      </div>
                    )}
                    <div className="flex gap-1.5">
                      <input
                        value={resolveChoice}
                        onChange={(e) => setResolveChoice(e.target.value)}
                        placeholder="Record decision..."
                        className="flex-1 rounded-md border border-[var(--border-strong)] bg-[var(--surface)] px-2 py-1 text-xs text-[var(--ink)]"
                      />
                      <button
                        type="button"
                        disabled={captureSubmitting || !resolveChoice.trim()}
                        onClick={() => void handleResolveQuestion(q.id, q.question)}
                        className="btn-primary px-2.5 py-1 text-xs cursor-pointer"
                      >
                        Decide
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      setResolvingQId(q.id);
                      setResolveChoice(q.options[0] ?? '');
                    }}
                    className="btn-secondary mt-2 inline-flex items-center gap-1 px-2.5 py-1 text-xs cursor-pointer"
                  >
                    Record call →
                  </button>
                )}
              </div>
            ))}
            {dossier.state.blocked.length === 0 && dossier.state.openQuestions.length === 0 && (
              <div className="flex items-center gap-2 text-xs text-[var(--green)]">
                <CheckCircle2 className="h-4 w-4" />
                Clear runway. Zero active blockers.
              </div>
            )}
          </div>
        </div>
      </section>

      {/* Architectural Decisions & Inline Capture */}
      <section className="card-surface overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border)] px-5 py-3.5">
          <div>
            <h2 className="text-[0.95rem] font-semibold tracking-tight text-[var(--ink)]">
              Architectural Decisions
            </h2>
            <p className="text-xs text-[var(--ink-secondary)]">
              Durable across Claude Code, Codex, Antigravity, and Cursor sessions via LIVE_CONTEXT.md &amp; MCP.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {(['all', 'accepted', 'open', 'superseded'] as const).map((status) => {
              const count =
                status === 'all'
                  ? dossier.state.decisions.length
                  : dossier.state.decisions.filter((d) => d.status === status).length;
              return (
                <button
                  key={status}
                  type="button"
                  onClick={() => setDecisionFilter(status)}
                  className={`px-2.5 py-1 rounded-md text-xs font-medium capitalize border transition-colors cursor-pointer ${
                    decisionFilter === status
                      ? 'bg-[var(--accent-soft)] text-[var(--accent)] border-[var(--accent-border)]'
                      : 'bg-[var(--surface-subtle)] text-[var(--ink-secondary)] border-[var(--border)] hover:border-[var(--border-strong)]'
                  }`}
                >
                  {status} <span className="font-mono-ui text-[0.68rem] opacity-75 ml-0.5">{count}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="divide-y divide-[var(--border)]">
          {filteredDecisions.map((d) => {
            const expanded = depth === 3 || expandedDecisionId === d.id;
            return (
              <div key={d.id} id={`decision-${d.id}`} className="px-5 py-3.5">
                <button
                  type="button"
                  onClick={() => setExpandedDecisionId(expanded ? null : d.id)}
                  className="w-full text-left flex items-start justify-between gap-3 cursor-pointer"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-sm text-[var(--ink)]">{d.title}</span>
                      <span
                        className={`rounded-full px-2 py-0.5 font-mono-ui text-[0.65rem] uppercase border ${
                          d.status === 'accepted'
                            ? 'bg-[var(--green-soft)] text-[var(--green)] border-[var(--green-border)]'
                            : d.status === 'open'
                              ? 'bg-[var(--amber-soft)] text-[var(--amber)] border-[var(--amber-border)]'
                              : 'bg-[var(--surface-subtle)] text-[var(--ink-muted)] border-[var(--border)]'
                        }`}
                      >
                        {d.status}
                      </span>
                      <span className="font-mono-ui text-[0.68rem] text-[var(--ink-muted)]">
                        {d.source} · {d.recordedAt.slice(0, 10)}
                      </span>
                    </div>
                    <p className="mt-1 text-sm text-[var(--ink-secondary)]">{d.choice}</p>
                  </div>
                  {expanded ? (
                    <ChevronUp className="h-4 w-4 shrink-0 text-[var(--ink-muted)] mt-0.5" />
                  ) : (
                    <ChevronDown className="h-4 w-4 shrink-0 text-[var(--ink-muted)] mt-0.5" />
                  )}
                </button>
                {expanded && (
                  <div className="mt-3 grid grid-cols-1 md:grid-cols-2 gap-3 rounded-lg bg-[var(--surface-subtle)] border border-[var(--border)] p-3.5 text-xs">
                    <div>
                      <div className="font-mono-ui text-[0.65rem] uppercase tracking-wider text-[var(--ink-muted)]">
                        Rationale
                      </div>
                      <p className="mt-1 text-sm text-[var(--ink)] leading-relaxed">{d.rationale}</p>
                    </div>
                    <div>
                      <div className="font-mono-ui text-[0.65rem] uppercase tracking-wider text-[var(--ink-muted)]">
                        Tradeoff Accepted
                      </div>
                      <p className="mt-1 text-sm text-[var(--ink-secondary)] leading-relaxed">{d.tradeoff}</p>
                    </div>
                    {d.linkedNodeIds.length > 0 && (
                      <div className="md:col-span-2 flex flex-wrap items-center gap-1.5 pt-2 border-t border-[var(--border)]">
                        <span className="font-mono-ui text-[0.65rem] uppercase text-[var(--ink-muted)]">
                          Subsystems:
                        </span>
                        {d.linkedNodeIds.map((nid) => {
                          const node = dossier.architecture.nodes.find((n) => n.id === nid);
                          if (!node) return null;
                          return (
                            <button
                              key={nid}
                              type="button"
                              onClick={() => {
                                onSelectNode(nid);
                                window.scrollTo({ top: 180, behavior: 'smooth' });
                              }}
                              className="rounded-md bg-[var(--surface)] border border-[var(--border-strong)] px-2 py-0.5 text-xs font-medium text-[var(--accent)] hover:bg-[var(--accent-soft)] cursor-pointer"
                            >
                              {node.label}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {/* Inline Decision / Open Question Capture */}
        <form
          onSubmit={(e) => void handleQuickCapture(e)}
          className="flex flex-wrap items-center gap-2 border-t border-[var(--border)] bg-[var(--surface-subtle)] px-5 py-3"
        >
          <input
            type="text"
            value={captureInput}
            onChange={(e) => setCaptureInput(e.target.value)}
            placeholder='Record a decision ("Use atomic temp+rename writes") or open question ("Which rollout gate do we need?")...'
            className="flex-1 min-w-[240px] rounded-lg border border-[var(--border-strong)] bg-[var(--surface)] px-3 py-1.5 text-sm text-[var(--ink)] placeholder:text-[var(--ink-muted)] focus:outline-none focus:border-[var(--accent)]"
          />
          <button
            type="submit"
            disabled={captureSubmitting || !captureInput.trim()}
            className="btn-primary flex items-center gap-1.5 px-3.5 py-1.5 text-xs cursor-pointer disabled:opacity-50"
          >
            <Plus className="h-3.5 w-3.5" />
            Capture
          </button>
          {captureToast && (
            <span className="text-xs font-medium text-[var(--green)]">{captureToast}</span>
          )}
        </form>
      </section>

      {/* Depth 3 (Deep): Live Git Commits & Working Tree Ground Truth */}
      {depth === 3 && (
        <section className="card-surface p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-[0.95rem] font-semibold tracking-tight text-[var(--ink)]">
                Live Git &amp; Working Tree Pulse
              </h2>
              <p className="text-xs text-[var(--ink-secondary)]">
                Storage mode: <span className="font-mono-ui">{dossier.storageMode}</span> · Repo:{' '}
                <span className="font-mono-ui">{dossier.repoPath}</span>
              </p>
            </div>
            <span className="font-mono-ui text-xs text-[var(--ink-muted)]">
              {dossier.metrics.dirtyFiles.length} uncommitted file(s)
            </span>
          </div>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <div className="font-mono-ui text-[0.68rem] uppercase tracking-wider text-[var(--ink-muted)]">
                Recent Commits
              </div>
              <div className="divide-y divide-[var(--border)] rounded-lg border border-[var(--border)] bg-[var(--surface-subtle)]/50">
                {dossier.metrics.recentCommits.slice(0, 8).map((c) => (
                  <div key={c.sha} className="flex items-start justify-between gap-2 px-3 py-2 text-xs">
                    <div className="min-w-0">
                      <span className="font-mono-ui text-[var(--accent)] mr-2">{c.sha}</span>
                      <span className="text-[var(--ink)]">{c.subject}</span>
                    </div>
                    <span className="font-mono-ui text-[0.68rem] text-[var(--ink-muted)] shrink-0">{c.date}</span>
                  </div>
                ))}
              </div>
            </div>
            <div className="space-y-1.5">
              <div className="font-mono-ui text-[0.68rem] uppercase tracking-wider text-[var(--ink-muted)]">
                Working Tree &amp; Language Footprint
              </div>
              <div className="flex flex-wrap gap-1.5">
                {dossier.metrics.languages.map((lang) => (
                  <span
                    key={lang.name}
                    className="rounded-md border border-[var(--border)] bg-[var(--surface-subtle)] px-2 py-1 font-mono-ui text-xs text-[var(--ink)]"
                  >
                    {lang.name}: {lang.files}f · {lang.loc.toLocaleString()} LOC
                  </span>
                ))}
              </div>
              {dossier.metrics.dirtyFiles.length > 0 && (
                <div className="pt-2 flex flex-wrap gap-1">
                  {dossier.metrics.dirtyFiles.slice(0, 12).map((f) => (
                    <span
                      key={f}
                      className="rounded bg-[var(--amber-soft)] border border-[var(--amber-border)] px-1.5 py-0.5 font-mono-ui text-[0.68rem] text-[var(--amber)] break-all"
                    >
                      {f}
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>
        </section>
      )}
    </div>
  );
}
