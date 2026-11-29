import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Bot,
  Clock,
  Edit3,
  Inbox,
  Loader2,
  MapPin,
  RefreshCw,
  Save,
  StickyNote,
  X,
} from 'lucide-react';
import type { BoardSnapshot } from '../types';
import { api } from '../api';
import { formatRegionLabel } from '../utils/regions';
import { HarnessBadge, MarkdownView, StatusBadge } from './Badge';
import { InfoHint, Tooltip } from './Tooltip';

interface BriefLensProps {
  snapshot: BoardSnapshot;
  onRefresh: () => void;
  onNavigateLens: (lensId: string) => void;
  onInspectDecision: (decisionId: string) => void;
  onOpenAnnotations: () => void;
}

function stripDuplicateLeadingTitle(brief: string, boardTitle: string): string {
  const lines = brief.split('\n');
  const first = (lines[0] ?? '').trim();
  if (first.startsWith('# ')) {
    const heading = first.slice(2).trim().toLowerCase();
    if (heading === boardTitle.trim().toLowerCase()) {
      return lines.slice(1).join('\n').trimStart();
    }
  }
  return brief;
}

export function BriefLens({
  snapshot,
  onRefresh,
  onNavigateLens,
  onInspectDecision,
  onOpenAnnotations,
}: BriefLensProps) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(snapshot.brief);
  const [saving, setSaving] = useState(false);

  const cleanedBrief = useMemo(
    () => stripDuplicateLeadingTitle(snapshot.brief, snapshot.config.title),
    [snapshot.brief, snapshot.config.title],
  );

  const handleSave = async () => {
    setSaving(true);
    try {
      await api.updateBrief(snapshot.config.slug, draft);
      setEditing(false);
      onRefresh();
    } finally {
      setSaving(false);
    }
  };

  const handleMarkAligned = async (
    type: 'diagram' | 'media' | 'quiz' | 'task',
    id: string,
  ) => {
    await api.refreshArtifact(snapshot.config.slug, type, id);
    onRefresh();
  };

  const activeDecisions = snapshot.decisions.filter((d) => d.status === 'accepted');
  const openTasks = snapshot.tasks.filter((t) => t.column !== 'done');
  const recentEvents = [...snapshot.events].reverse().slice(0, 10);
  const recentAnnotations = (snapshot.annotations ?? []).slice(0, 4);
  const behindSessionsCount = snapshot.drift.driftedSessions.length;

  return (
    <div className="space-y-6">
      {/* Editorial Header + Inline Hairline Metrics Strip */}
      <div className="pb-5 border-b border-[var(--border)] flex flex-col gap-4">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <div className="font-mono text-[11px] uppercase tracking-wider text-[var(--accent-ink)] font-semibold">
              Board Overview · {snapshot.config.slug}
            </div>
            <h1 className="text-2xl font-bold tracking-tight text-[var(--ink)] mt-1">
              {snapshot.config.title}
            </h1>
            {snapshot.config.description && (
              <p className="text-xs text-[var(--ink-2)] mt-1 max-w-2xl leading-relaxed">
                {snapshot.config.description}
              </p>
            )}
          </div>
          {!editing && (
            <button
              onClick={() => {
                setDraft(snapshot.brief);
                setEditing(true);
              }}
              className="cd-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs"
            >
              <Edit3 className="w-3.5 h-3.5" /> Edit Brief
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-xs">
          <Tooltip
            title="AI Sessions"
            content="All AI chat threads (Antigravity, Claude Code, Codex, Cursor) linked to this project board."
            impact={
              behindSessionsCount > 0
                ? `${behindSessionsCount} thread(s) haven't received the latest board updates yet. Click to inspect or sync them.`
                : 'Every active thread is synced with the latest board state.'
            }
          >
            <button
              onClick={() => onNavigateLens('sessions')}
              className="inline-flex items-center gap-1.5 text-[var(--ink-2)] hover:text-[var(--ink)]"
            >
              <strong className="font-mono text-[var(--ink)]">{snapshot.sessions.length}</strong> sessions
              {behindSessionsCount > 0 && (
                <span className="text-[var(--warn)] font-medium">({behindSessionsCount} behind)</span>
              )}
            </button>
          </Tooltip>
          <span className="text-[var(--border-strong)]">·</span>
          <Tooltip
            title="Active Decisions"
            content="Accepted architectural choices recorded in Git. Whenever you ask an agent to answer or edit something, these decisions act as ground truth."
          >
            <button
              onClick={() => onNavigateLens('decisions')}
              className="inline-flex items-center gap-1.5 text-[var(--ink-2)] hover:text-[var(--ink)]"
            >
              <strong className="font-mono text-[var(--ink)]">{activeDecisions.length}</strong> active decisions
            </button>
          </Tooltip>
          <span className="text-[var(--border-strong)]">·</span>
          <Tooltip
            title="Open Tasks"
            content="Follow-up work items tracked on your Work Board across you and your AI agents."
          >
            <button
              onClick={() => onNavigateLens('tasks')}
              className="inline-flex items-center gap-1.5 text-[var(--ink-2)] hover:text-[var(--ink)]"
            >
              <strong className="font-mono text-[var(--ink)]">{openTasks.length}</strong> open tasks
              <span className="text-[var(--muted)]">({snapshot.tasks.length - openTasks.length} done)</span>
            </button>
          </Tooltip>
          <span className="text-[var(--border-strong)]">·</span>
          <Tooltip
            title="Notes & Agent Q&A"
            content="Margin notes, quick questions answered inline by your local agent, and change requests pinned to parts of this workspace."
          >
            <button
              onClick={onOpenAnnotations}
              className="inline-flex items-center gap-1.5 text-[var(--ink-2)] hover:text-[var(--ink)]"
            >
              <strong className="font-mono text-[var(--ink)]">{(snapshot.annotations ?? []).length}</strong> notes &amp; Q&amp;A
            </button>
          </Tooltip>
        </div>
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-12 gap-7">
        {/* Left 8 cols: Living Brief Sheet + Governing Decisions */}
        <div className="xl:col-span-8 space-y-6">
          <section className="cd-card rounded-xl p-6 sm:p-7" data-cd-region="brief-document">
            {editing ? (
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <span className="font-mono text-[11px] uppercase tracking-wider text-[var(--muted)] font-semibold">
                    Editing brief.md
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      onClick={() => {
                        setDraft(snapshot.brief);
                        setEditing(false);
                      }}
                      className="cd-btn-ghost inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs"
                    >
                      <X className="w-3.5 h-3.5" /> Cancel
                    </button>
                    <button
                      disabled={saving}
                      onClick={() => void handleSave()}
                      className="cd-btn-primary inline-flex items-center gap-1 px-3 py-1 rounded-md text-xs"
                    >
                      <Save className="w-3.5 h-3.5" /> {saving ? 'Saving...' : 'Save'}
                    </button>
                  </div>
                </div>
                <textarea
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  className="cd-input w-full h-96 rounded-lg p-3.5 font-mono text-xs leading-relaxed"
                />
              </div>
            ) : (
              <MarkdownView content={cleanedBrief} />
            )}
          </section>

          <section className="space-y-3" data-cd-region="brief-decisions">
            <div className="flex items-center justify-between px-1">
              <div className="flex items-center gap-1.5">
                <h2 className="font-mono text-[11px] uppercase tracking-wider font-semibold text-[var(--muted)]">
                  Governing Decisions ({snapshot.decisions.length})
                </h2>
                <InfoHint
                  title="Governing Decisions"
                  content="Key technical or product choices locked in for this project. Superseding an old decision automatically flags any diagrams, docs, or videos built on the old rule."
                />
              </div>
              <button
                onClick={() => onNavigateLens('decisions')}
                className="inline-flex items-center gap-1 text-xs font-medium text-[var(--accent-ink)] hover:underline"
              >
                Open Architecture <ArrowRight className="w-3.5 h-3.5" />
              </button>
            </div>
            <div className="cd-card rounded-xl divide-y divide-[var(--border)] overflow-hidden">
              {snapshot.decisions.length === 0 ? (
                <div className="p-5 text-xs text-[var(--muted)]">No decisions recorded yet.</div>
              ) : (
                snapshot.decisions.map((d) => (
                  <button
                    key={d.id}
                    onClick={() => onInspectDecision(d.id)}
                    className="w-full text-left px-5 py-3.5 flex items-start justify-between gap-4 hover:bg-[var(--surface-hover)] transition"
                  >
                    <div className="space-y-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-mono text-xs font-semibold text-[var(--accent-ink)]">
                          {d.id}
                        </span>
                        <span
                          className={`text-sm font-semibold ${
                            d.status === 'superseded'
                              ? 'line-through text-[var(--muted)]'
                              : 'text-[var(--ink)]'
                          }`}
                        >
                          {d.title}
                        </span>
                        <StatusBadge status={d.status} />
                      </div>
                      {d.summary && (
                        <p className="text-xs text-[var(--ink-2)] leading-relaxed">{d.summary}</p>
                      )}
                    </div>
                    {d.supersededBy && (
                      <span className="text-[11px] font-mono text-[var(--danger)] shrink-0">
                        -&gt; {d.supersededBy}
                      </span>
                    )}
                  </button>
                ))
              )}
            </div>
          </section>
        </div>

        {/* Right 4 cols: Chat-Style Notes/Inbox Preview + Outdated Artifacts + Activity */}
        <div className="xl:col-span-4 space-y-6">
          <section className="space-y-2.5">
            <div className="flex items-center justify-between px-1">
              <div className="flex items-center gap-1.5">
                <h3 className="font-mono text-[11px] uppercase tracking-wider font-semibold text-[var(--muted)] flex items-center gap-1.5">
                  <Inbox className="w-3.5 h-3.5" /> Notes &amp; Agent Inbox
                </h3>
                <InfoHint
                  title="Notes & Agent Inbox"
                  content="Your questions and change requests appear on the right; local agent replies appear on the left. Click any card to open the full thread."
                />
              </div>
              <button
                onClick={onOpenAnnotations}
                className="text-xs font-medium text-[var(--accent-ink)] hover:underline"
              >
                Open all
              </button>
            </div>
            {recentAnnotations.length === 0 ? (
              <div className="cd-card rounded-xl p-4 space-y-1.5">
                <div className="text-xs font-semibold text-[var(--ink)]">Highlight anything to interact</div>
                <p className="text-xs text-[var(--muted)] leading-relaxed">
                  Select any text in the Brief or press <kbd className="font-mono text-[var(--ink-2)]">A</kbd> to drag over any section to save a note, ask a quick Q&amp;A, or send a change request straight to your agent.
                </p>
              </div>
            ) : (
              <div className="space-y-3">
                {recentAnnotations.map((ann) => {
                  const origin = formatRegionLabel(ann.regionLabel, ann.lens);
                  if (ann.kind === 'note') {
                    return (
                      <div
                        key={ann.id}
                        role="button"
                        tabIndex={0}
                        onClick={onOpenAnnotations}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') onOpenAnnotations();
                        }}
                        className="cd-card w-full text-left rounded-xl p-3.5 space-y-2 hover:border-[var(--border-strong)] transition cursor-pointer"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded bg-[var(--warn-soft)] text-[var(--warn)]">
                            <StickyNote className="w-3 h-3" /> Note
                          </span>
                          <span className="inline-flex items-center gap-1 text-[10px] text-[var(--muted)] truncate">
                            <MapPin className="w-3 h-3 shrink-0" /> {origin}
                          </span>
                        </div>
                        <MarkdownView content={ann.prompt} className="md-prose-preview" />
                      </div>
                    );
                  }

                  return (
                    <div
                      key={ann.id}
                      role="button"
                      tabIndex={0}
                      onClick={onOpenAnnotations}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') onOpenAnnotations();
                      }}
                      className="cd-card w-full text-left rounded-xl p-3.5 space-y-2.5 hover:border-[var(--border-strong)] transition cursor-pointer"
                    >
                      {/* Origin & Kind Row */}
                      <div className="flex items-center justify-between gap-2 text-[10px]">
                        <span className="inline-flex items-center gap-1 text-[var(--muted)] truncate">
                          <MapPin className="w-3 h-3 shrink-0 text-[var(--accent-ink)]" />
                          <span className="truncate">
                            From <strong className="font-medium text-[var(--ink-2)]">{origin}</strong>
                            {ann.selectedText ? ` · "${ann.selectedText.slice(0, 24)}"` : ''}
                          </span>
                        </span>
                        <span className="font-mono uppercase tracking-wider text-[var(--accent-ink)] font-semibold shrink-0">
                          {ann.kind === 'change_request' ? 'change' : 'Q&A'}
                        </span>
                      </div>

                      {/* Mini Right-Side User Bubble */}
                      <div className="flex justify-end">
                        <div
                          className="max-w-[90%] rounded-xl rounded-br-sm px-2.5 py-1.5 text-xs font-medium text-[var(--ink)] border leading-snug"
                          style={{
                            background: 'var(--accent-soft)',
                            borderColor: 'var(--accent-border)',
                          }}
                        >
                          {ann.prompt}
                        </div>
                      </div>

                      {/* Mini Left-Side Agent Bubble (properly formatted Markdown!) */}
                      <div className="flex justify-start items-start gap-2">
                        <div className="w-5 h-5 rounded-full border border-[var(--border-strong)] bg-[var(--surface-2)] text-[var(--accent-ink)] flex items-center justify-center shrink-0 mt-0.5">
                          <Bot className="w-3 h-3" />
                        </div>
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex items-center gap-1.5">
                            {ann.status === 'running' ? (
                              <span className="inline-flex items-center gap-1 text-[10px] text-[var(--accent-ink)] font-medium">
                                <Loader2 className="w-3 h-3 animate-spin" /> {ann.runnerHarness} working...
                              </span>
                            ) : (
                              <HarnessBadge harness={ann.runnerHarness} />
                            )}
                          </div>
                          {ann.response && (
                            <div
                              className="rounded-xl rounded-bl-sm border border-[var(--border)] bg-[var(--surface-2)] px-2.5 py-2"
                              onClick={(e) => {
                                if ((e.target as HTMLElement).closest('a')) {
                                  e.stopPropagation();
                                }
                              }}
                            >
                              <MarkdownView content={ann.response} className="md-prose-preview" />
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {snapshot.drift.staleArtifacts.length > 0 && (
            <section className="space-y-2.5">
              <div className="px-1 font-mono text-[11px] uppercase tracking-wider font-semibold text-[var(--warn)] flex items-center gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5" />
                <span>Outdated Artifacts ({snapshot.drift.staleArtifacts.length})</span>
                <InfoHint
                  title="Why is an artifact flagged Outdated?"
                  content="This doc, video, diagram, or quiz references an older decision that has since been changed or superseded."
                  impact="It won't break anything automatically, but double-check it so you don't act on old assumptions. Click Mark Aligned once verified."
                />
              </div>
              <div className="space-y-2.5">
                {snapshot.drift.staleArtifacts.map((stale) => (
                  <div
                    key={`${stale.artifactType}-${stale.artifactId}`}
                    className="rounded-xl border border-[var(--warn-border)] bg-[var(--warn-soft)] p-4 space-y-2"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-[10px] uppercase tracking-wider font-semibold text-[var(--warn)]">
                        {stale.artifactType}
                      </span>
                      <button
                        onClick={() => void handleMarkAligned(stale.artifactType, stale.artifactId)}
                        className="cd-btn-secondary inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] text-[var(--ok)]"
                      >
                        <RefreshCw className="w-3 h-3" /> Mark Aligned
                      </button>
                    </div>
                    <div className="text-xs font-semibold text-[var(--ink)]">{stale.title}</div>
                    <ul className="space-y-1">
                      {stale.reasons.map((r, i) => (
                        <li key={i} className="text-[11px] text-[var(--ink-2)] leading-snug">
                          {r}
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
            </section>
          )}

          <section className="space-y-2.5">
            <div className="px-1 font-mono text-[11px] uppercase tracking-wider font-semibold text-[var(--muted)] flex items-center gap-1.5">
              <Clock className="w-3.5 h-3.5" />
              <span>Recent Activity</span>
              <InfoHint
                title="Revision Log"
                content="Every change to your brief, decisions, diagrams, tasks, or Q&A increments the board revision (r1, r2, r3...) so ContextDeck knows which AI chats are up to date."
              />
            </div>
            <div className="cd-card rounded-xl p-4 space-y-3 max-h-80 overflow-y-auto">
              {recentEvents.map((ev) => (
                <div key={ev.id} className="flex gap-2.5 text-xs">
                  <span className="font-mono text-[10px] font-semibold text-[var(--accent-ink)] bg-[var(--accent-soft)] rounded px-1.5 py-0.5 h-fit shrink-0">
                    r{ev.revision}
                  </span>
                  <div className="min-w-0">
                    <div className="text-[var(--ink)] leading-snug">{ev.summary}</div>
                    <div className="text-[10px] font-mono text-[var(--muted)] mt-0.5">
                      {ev.actor.harness || ev.actor.label || ev.actor.type} ·{' '}
                      {new Date(ev.timestamp).toLocaleTimeString()}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
