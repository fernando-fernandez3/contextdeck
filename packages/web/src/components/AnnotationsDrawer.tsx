import { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  ArrowUpRight,
  Bot,
  CheckCircle2,
  GripVertical,
  HelpCircle,
  Loader2,
  MapPin,
  RefreshCw,
  StickyNote,
  Trash2,
  User,
  Wrench,
  X,
} from 'lucide-react';
import type { Annotation, BoardSnapshot } from '../types';
import { api } from '../api';
import { formatRegionLabel } from '../utils/regions';
import { useDrawerWidth } from '../utils/useDrawerWidth';
import type { MediaJumpTarget } from './BoardLens';
import { HarnessBadge, MarkdownView } from './Badge';
import { Tooltip } from './Tooltip';

interface AnnotationsDrawerProps {
  open: boolean;
  snapshot: BoardSnapshot;
  initialFilter?: 'all' | 'question' | 'change_request' | 'note';
  focusAnnotationId?: string | null;
  onClose: () => void;
  onRefresh: () => void;
  onNavigateLens: (lens: string) => void;
  onOpenReference?: (target: MediaJumpTarget) => void;
}

function formatClock(iso?: string): string {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  } catch {
    return '';
  }
}

function highlightTargetRegion(regionLabel?: string | null) {
  if (!regionLabel) return;
  setTimeout(() => {
    const el = document.querySelector(`[data-cd-region="${CSS.escape(regionLabel)}"]`) as HTMLElement | null;
    if (!el) return;
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    const prevOutline = el.style.outline;
    const prevOutlineOffset = el.style.outlineOffset;
    const prevTransition = el.style.transition;
    el.style.transition = 'outline-color 220ms ease';
    el.style.outline = '2px solid var(--accent)';
    el.style.outlineOffset = '4px';
    setTimeout(() => {
      el.style.outline = prevOutline;
      el.style.outlineOffset = prevOutlineOffset;
      el.style.transition = prevTransition;
    }, 1500);
  }, 120);
}

export function AnnotationsDrawer({
  open,
  snapshot,
  initialFilter,
  focusAnnotationId,
  onClose,
  onRefresh,
  onNavigateLens,
  onOpenReference,
}: AnnotationsDrawerProps) {
  const [filter, setFilter] = useState<'all' | 'question' | 'change_request' | 'note'>('all');
  const { width, resizing, onResizeStart } = useDrawerWidth(
    'contextdeck-drawer-width-annotations',
    580,
    380,
  );

  useEffect(() => {
    if (open && initialFilter) {
      setFilter(initialFilter);
    }
  }, [open, initialFilter]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (document.querySelector('[data-cd-annotator="true"], [data-cd-palette="true"]')) return;
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  useEffect(() => {
    if (!open || !focusAnnotationId) return;
    const t = setTimeout(() => {
      const el = document.querySelector(`[data-annotation-id="${CSS.escape(focusAnnotationId)}"]`);
      el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 80);
    return () => clearTimeout(t);
  }, [open, focusAnnotationId]);

  const items = useMemo(() => {
    const list = snapshot.annotations ?? [];
    if (filter === 'all') return list;
    return list.filter((a) => a.kind === filter);
  }, [snapshot.annotations, filter]);

  if (!open) return null;

  const jumpToOrigin = (ann: Annotation) => {
    onNavigateLens(ann.lens);
    onClose();
    highlightTargetRegion(ann.regionLabel);
  };

  const renderStatus = (ann: Annotation) => {
    if (ann.status === 'running') {
      return (
        <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--accent-ink)]">
          <Loader2 className="w-3 h-3 animate-spin" /> Working...
        </span>
      );
    }
    if (ann.status === 'answered' || ann.status === 'resolved') {
      return (
        <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--ok)]">
          <CheckCircle2 className="w-3 h-3" /> {ann.kind === 'note' ? 'Saved' : ann.status}
        </span>
      );
    }
    if (ann.status === 'error') {
      return (
        <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--danger)]">
          <AlertCircle className="w-3 h-3" /> Failed
        </span>
      );
    }
    return <span className="text-[11px] font-mono text-[var(--muted)]">open</span>;
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/40" onClick={onClose}>
      <aside
        data-cd-annotatable="true"
        data-cd-region="notes-inbox-drawer"
        className="relative h-full bg-[var(--surface)] border-l border-[var(--border)] flex flex-col overflow-hidden max-w-[92vw]"
        style={{ width, boxShadow: 'var(--shadow-modal)' }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Draggable Left-Edge Resize Handle */}
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Drag to resize drawer width"
          data-cd-ignore="true"
          onMouseDown={onResizeStart}
          title="Drag edge to resize (width is remembered)"
          className="group absolute left-0 top-0 bottom-0 w-2.5 -ml-1 z-20 cursor-col-resize flex items-center justify-center"
        >
          <div
            className="w-0.5 h-full transition-colors"
            style={{
              background: resizing ? 'var(--accent)' : 'transparent',
            }}
          />
          <div className="absolute left-0.5 top-1/2 -translate-y-1/2 w-3.5 h-8 rounded-full border border-[var(--border-strong)] bg-[var(--surface)] flex items-center justify-center opacity-0 group-hover:opacity-100 transition shadow-sm">
            <GripVertical className="w-2.5 h-2.5 text-[var(--muted)]" />
          </div>
        </div>

        <div className="flex items-center justify-between gap-3 px-5 py-3.5 border-b border-[var(--border)] bg-[var(--surface-2)]">
          <h2 className="text-sm font-semibold text-[var(--ink)] truncate">
            Notes, Q&amp;A &amp; Agent Inbox
          </h2>
          <button
            onClick={onClose}
            data-cd-ignore="true"
            className="cd-btn-ghost p-1.5 rounded-md shrink-0"
            aria-label="Close drawer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="px-5 py-2.5 border-b border-[var(--border)] flex items-center gap-1" data-cd-ignore="true">
          {([
            ['all', 'All'],
            ['question', 'Ask / Q&A'],
            ['change_request', 'Changes'],
            ['note', 'Notes'],
          ] as const).map(([k, label]) => (
            <button
              key={k}
              onClick={() => setFilter(k)}
              className="px-2.5 py-1 rounded-md text-[11px] font-medium transition"
              style={{
                background: filter === k ? 'var(--accent-soft)' : 'transparent',
                color: filter === k ? 'var(--accent-ink)' : 'var(--muted)',
              }}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-5 bg-[var(--bg)]">
          {items.length === 0 ? (
            <div className="cd-card rounded-xl p-6 text-center space-y-2">
              <div className="text-xs font-semibold text-[var(--ink)]">No conversations or notes yet</div>
              <p className="text-xs text-[var(--muted)] leading-relaxed">
                Highlight any text in the Brief or hit <kbd className="font-mono">A</kbd> to drag a box over any section to save a board note, ask a quick question, or send a change request straight to your agent.
              </p>
            </div>
          ) : (
            items.map((ann) => {
              const originLabel = formatRegionLabel(ann.regionLabel, ann.lens);

              // Private margin note card (single-sided)
              if (ann.kind === 'note') {
                return (
                  <div
                    key={ann.id}
                    data-annotation-id={ann.id}
                    className="cd-card rounded-2xl p-4 space-y-2.5"
                    style={
                      focusAnnotationId === ann.id
                        ? { borderColor: 'var(--warn)', boxShadow: '0 0 0 1px var(--warn-border)' }
                        : undefined
                    }
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0 flex-wrap">
                        <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold px-2 py-0.5 rounded-md bg-[var(--warn-soft)] border border-[var(--warn-border)] text-[var(--warn)]">
                          <StickyNote className="w-3 h-3" /> Board Note
                        </span>
                        <Tooltip
                          title={`Jump to ${originLabel}`}
                          content={`This note was pinned to ${originLabel}. Click to close this drawer and highlight that section in the workspace.`}
                        >
                          <button
                            type="button"
                            onClick={() => jumpToOrigin(ann)}
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-[var(--border)] bg-[var(--surface-2)] text-[11px] text-[var(--ink-2)] hover:text-[var(--accent-ink)] hover:border-[var(--accent-border)] transition"
                          >
                            <MapPin className="w-3 h-3 shrink-0" />
                            <span className="truncate">From {originLabel}</span>
                            <ArrowUpRight className="w-3 h-3 shrink-0 opacity-75" />
                          </button>
                        </Tooltip>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <span className="font-mono text-[10px] text-[var(--muted)]">
                          {formatClock(ann.createdAt)}
                        </span>
                        <button
                          onClick={async () => {
                            await api.deleteAnnotation(snapshot.config.slug, ann.id);
                            onRefresh();
                          }}
                          className="cd-btn-ghost p-1 rounded hover:text-[var(--danger)]"
                          title="Delete note"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>

                    {ann.selectedText && (
                      <div className="cd-well rounded-lg px-3 py-1.5 text-[11px] text-[var(--ink-2)] italic line-clamp-2">
                        &ldquo;{ann.selectedText}&rdquo;
                      </div>
                    )}

                    <div className="text-xs text-[var(--ink)] leading-relaxed">
                      <MarkdownView content={ann.prompt} className="md-prose-bubble" />
                    </div>
                  </div>
                );
              }

              // Familiar 2-Way Chat Thread: User bubble on RIGHT, Agent response on LEFT
              return (
                <div
                  key={ann.id}
                  data-annotation-id={ann.id}
                  className="cd-card rounded-2xl p-4 space-y-3.5"
                >
                  {/* Thread Origin Header */}
                  <div className="flex items-center justify-between gap-2 pb-2.5 border-b border-[var(--border)]">
                    <div className="flex items-center gap-2 min-w-0 flex-wrap">
                      <span className="inline-flex items-center gap-1 text-[10px] font-mono uppercase tracking-wider px-2 py-0.5 rounded-md bg-[var(--accent-soft)] border border-[var(--accent-border)] text-[var(--accent-ink)] font-semibold">
                        {ann.kind === 'question' ? (
                          <HelpCircle className="w-3 h-3" />
                        ) : (
                          <Wrench className="w-3 h-3" />
                        )}
                        {ann.kind === 'question' ? 'Q&A' : 'Change Request'}
                      </span>
                      <Tooltip
                        title={`Jump to ${originLabel}`}
                        content={`This conversation started in ${originLabel}. Click to close this drawer, switch to that view, and briefly highlight the exact section it came from.`}
                      >
                        <button
                          type="button"
                          onClick={() => jumpToOrigin(ann)}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-[var(--border)] bg-[var(--surface-2)] text-[11px] text-[var(--ink-2)] hover:text-[var(--accent-ink)] hover:border-[var(--accent-border)] transition truncate"
                        >
                          <MapPin className="w-3 h-3 shrink-0 text-[var(--muted)]" />
                          <span className="truncate">From {originLabel}</span>
                          <ArrowUpRight className="w-3 h-3 shrink-0 opacity-75" />
                        </button>
                      </Tooltip>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      {renderStatus(ann)}
                      <button
                        onClick={async () => {
                          await api.deleteAnnotation(snapshot.config.slug, ann.id);
                          onRefresh();
                        }}
                        className="cd-btn-ghost p-1 rounded hover:text-[var(--danger)]"
                        title="Delete thread"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>

                  {/* RIGHT SIDE: User Question / Request Bubble */}
                  <div className="flex justify-end items-end gap-2">
                    <div className="max-w-[86%] space-y-1.5 flex flex-col items-end">
                      <div className="flex items-center gap-1.5 text-[10px] font-mono text-[var(--muted)] px-1">
                        <span>You</span>
                        <span>·</span>
                        <span>{formatClock(ann.createdAt)}</span>
                      </div>
                      <div
                        className="rounded-2xl rounded-br-sm px-3.5 py-2.5 space-y-2 border"
                        style={{
                          background: 'var(--accent-soft)',
                          borderColor: 'var(--accent-border)',
                        }}
                      >
                        {ann.selectedText && (
                          <div className="text-[11px] text-[var(--accent-ink)] border-l-2 border-[var(--accent)] pl-2 italic line-clamp-2">
                            &ldquo;{ann.selectedText}&rdquo;
                          </div>
                        )}
                        <div className="text-xs font-medium text-[var(--ink)] leading-relaxed whitespace-pre-wrap">
                          {ann.prompt}
                        </div>
                      </div>
                    </div>
                    <div className="w-6 h-6 rounded-full bg-[var(--accent)] text-[var(--accent-fg)] flex items-center justify-center shrink-0 mb-0.5">
                      <User className="w-3.5 h-3.5" />
                    </div>
                  </div>

                  {/* LEFT SIDE: Agent Response Bubble */}
                  <div className="flex justify-start items-end gap-2">
                    <div className="w-6 h-6 rounded-full border border-[var(--border-strong)] bg-[var(--surface-2)] text-[var(--accent-ink)] flex items-center justify-center shrink-0 mb-0.5">
                      <Bot className="w-3.5 h-3.5" />
                    </div>
                    <div className="max-w-[88%] space-y-1.5 flex-1">
                      <div className="flex items-center gap-2 px-1">
                        <HarnessBadge harness={ann.runnerHarness} />
                        {ann.updatedAt && ann.response && (
                          <span className="font-mono text-[10px] text-[var(--muted)]">
                            {formatClock(ann.updatedAt)}
                          </span>
                        )}
                      </div>

                      {ann.status === 'running' ? (
                        <div className="rounded-2xl rounded-bl-sm border border-[var(--border)] bg-[var(--surface-2)] px-3.5 py-3 flex items-center gap-2 text-xs text-[var(--accent-ink)]">
                          <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                          <span>{ann.runnerHarness} is thinking and reading board context...</span>
                        </div>
                      ) : ann.error ? (
                        <div className="rounded-2xl rounded-bl-sm border border-[var(--danger-border)] bg-[var(--danger-soft)] px-3.5 py-2.5 text-xs text-[var(--danger)] flex items-center justify-between gap-2">
                          <span className="leading-snug">{ann.error}</span>
                          <button
                            onClick={async () => {
                              await api.dispatchAnnotation(
                                snapshot.config.slug,
                                ann.id,
                                ann.runnerHarness,
                              );
                              onRefresh();
                            }}
                            className="cd-btn-secondary inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] shrink-0"
                          >
                            <RefreshCw className="w-3 h-3" /> Retry
                          </button>
                        </div>
                      ) : ann.response ? (
                        <div className="rounded-2xl rounded-bl-sm border border-[var(--border)] bg-[var(--surface-2)] px-3.5 py-2.5">
                          <MarkdownView content={ann.response} className="md-prose-bubble" />
                        </div>
                      ) : (
                        <div className="rounded-2xl rounded-bl-sm border border-[var(--border)] bg-[var(--surface-2)] px-3.5 py-2.5 text-xs text-[var(--muted)]">
                          Waiting to dispatch to {ann.runnerHarness}.
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Footer Link to Reference Material */}
                  {ann.kind === 'question' && ann.status === 'answered' && (
                    <div className="pt-1 flex items-center justify-between text-[11px] text-[var(--muted)]">
                      <span>Saved to Reference Material</span>
                      <button
                        type="button"
                        onClick={() => {
                          onClose();
                          if (onOpenReference) {
                            onOpenReference({ kind: 'qa', id: ann.id });
                          } else {
                            onNavigateLens('media');
                          }
                        }}
                        className="font-medium text-[var(--accent-ink)] hover:underline"
                      >
                        Open Reference -&gt;
                      </button>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </aside>
    </div>
  );
}
