import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  FileText,
  Film,
  GripVertical,
  HelpCircle,
  Kanban,
  Layers,
  RotateCcw,
  X,
  XCircle,
} from 'lucide-react';
import type { BoardSnapshot } from '../types';
import { api } from '../api';
import { useDrawerWidth } from '../utils/useDrawerWidth';
import type { MediaJumpTarget } from './BoardLens';
import { MarkdownView, StatusBadge } from './Badge';

interface DecisionDrawerProps {
  snapshot: BoardSnapshot;
  decisionId: string | null;
  onClose: () => void;
  onSelectDecision: (id: string) => void;
  onNavigateLens: (lens: string) => void;
  onOpenReference?: (target: MediaJumpTarget) => void;
  onRefresh: () => void;
}

export function DecisionDrawer({
  snapshot,
  decisionId,
  onClose,
  onSelectDecision,
  onNavigateLens,
  onOpenReference,
  onRefresh,
}: DecisionDrawerProps) {
  const [correctionError, setCorrectionError] = useState('');
  const [actionFeedback, setActionFeedback] = useState('');
  const { width, resizing, onResizeStart } = useDrawerWidth(
    'contextdeck-drawer-width-decision',
    540,
    380,
  );

  useEffect(() => {
    setCorrectionError('');
    setActionFeedback('');
  }, [decisionId]);

  useEffect(() => {
    if (!decisionId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (document.querySelector('[data-cd-annotator="true"]')) return;
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [decisionId, onClose]);

  if (!decisionId) return null;
  const decision = snapshot.decisions.find((d) => d.id === decisionId);
  if (!decision) return null;

  const dependentDiagrams = snapshot.diagrams.filter((d) =>
    d.basedOnDecisions.includes(decision.id),
  );
  const dependentMedia = snapshot.media.filter((m) =>
    m.basedOnDecisions.includes(decision.id),
  );
  const dependentQuizzes = snapshot.quizzes.filter((q) =>
    q.basedOnDecisions.includes(decision.id),
  );
  const dependentTasks = snapshot.tasks.filter((t) =>
    t.linkedDecisionIds.includes(decision.id),
  );
  const totalDependents =
    dependentDiagrams.length +
    dependentMedia.length +
    dependentQuizzes.length +
    dependentTasks.length;

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/40" onClick={onClose}>
      <aside
        data-cd-annotatable="true"
        data-cd-region="decision-detail-drawer"
        className="relative h-full bg-[var(--surface)] border-l border-[var(--border)] flex flex-col overflow-hidden max-w-[92vw]"
        style={{ width, boxShadow: 'var(--shadow-modal)' }}
        onClick={(e) => e.stopPropagation()}
      >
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
            style={{ background: resizing ? 'var(--accent)' : 'transparent' }}
          />
          <div className="absolute left-0.5 top-1/2 -translate-y-1/2 w-3.5 h-8 rounded-full border border-[var(--border-strong)] bg-[var(--surface)] flex items-center justify-center opacity-0 group-hover:opacity-100 transition shadow-sm">
            <GripVertical className="w-2.5 h-2.5 text-[var(--muted)]" />
          </div>
        </div>
        <div className="flex items-center justify-between px-5 py-4 border-b border-[var(--border)] bg-[var(--surface-2)]">
          <div className="flex items-center gap-2.5 min-w-0">
            <span className="font-mono text-xs font-semibold min-w-0 truncate px-2 py-0.5 rounded bg-[var(--accent-soft)] text-[var(--accent-ink)] border border-[var(--accent-border)]">
              {decision.id}
            </span>
            <StatusBadge status={decision.status} />
          </div>
          <button onClick={onClose} className="cd-btn-ghost p-1.5 rounded-md" aria-label="Close drawer">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-6 space-y-6">
          <div>
            <h2
              className={`text-lg font-bold tracking-tight ${
                decision.status === 'superseded'
                  ? 'line-through text-[var(--muted)]'
                  : 'text-[var(--ink)]'
              }`}
            >
              {decision.title}
            </h2>
            {decision.summary && (
              <p className="text-sm text-[var(--ink-2)] mt-2 leading-relaxed">{decision.summary}</p>
            )}
          </div>

          {decision.status === 'proposed' && (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={async () => {
                  try {
                    await api.updateDecision(snapshot.config.slug, decision.id, {
                      status: 'accepted',
                      expectedVersion: decision.version ?? 1,
                      ...(decision.supersedes
                        ? {
                            expectedSupersedesVersion:
                              snapshot.decisions.find((d) => d.id === decision.supersedes)
                                ?.version ?? 1,
                          }
                        : {}),
                    });
                    setCorrectionError('');
                    setActionFeedback('Decision accepted.');
                    onRefresh();
                  } catch (error) {
                    setActionFeedback('');
                    setCorrectionError(
                      error instanceof Error ? error.message : 'Acceptance failed.',
                    );
                  }
                }}
                className="cd-btn-primary inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs"
              >
                <CheckCircle2 className="w-3.5 h-3.5" /> Accept Decision
              </button>
              <button
                type="button"
                onClick={async () => {
                  try {
                    await api.updateDecision(snapshot.config.slug, decision.id, {
                      status: 'rejected',
                      expectedVersion: decision.version ?? 1,
                    });
                    setCorrectionError('');
                    setActionFeedback('Decision rejected.');
                    onRefresh();
                  } catch (error) {
                    setActionFeedback('');
                    setCorrectionError(
                      error instanceof Error ? error.message : 'Correction failed.',
                    );
                  }
                }}
                className="cd-btn-secondary inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs text-[var(--danger)]"
              >
                <XCircle className="w-3.5 h-3.5" /> Reject decision
              </button>
            </div>
          )}

          {(decision.supersedes || decision.supersededBy) && (
            <div className="cd-well rounded-xl p-3.5 space-y-2 text-xs">
              <div className="font-mono text-[10px] uppercase tracking-wider text-[var(--muted)] font-semibold">
                Lineage
              </div>
              {decision.supersedes && (
                <button
                  type="button"
                  onClick={() => onSelectDecision(decision.supersedes!)}
                  className="flex items-center gap-2 text-[var(--ok)] hover:underline font-mono"
                >
                  <span>Supersedes {decision.supersedes}</span>
                  <ArrowRight className="w-3.5 h-3.5" />
                </button>
              )}
              {decision.supersededBy && (
                <button
                  type="button"
                  onClick={() => onSelectDecision(decision.supersededBy!)}
                  className="flex items-center gap-2 text-[var(--danger)] hover:underline font-mono"
                >
                  <span>Superseded by {decision.supersededBy}</span>
                  <ArrowRight className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          )}

          {(decision.conflictsWith?.length ?? 0) > 0 && (
            <div className="rounded-xl border border-[var(--warn-border)] bg-[var(--warn-soft)] p-3.5 text-xs space-y-2">
              <div className="flex items-center gap-1.5 font-semibold text-[var(--warn)]">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                <p>Conflicts with accepted decisions</p>
              </div>
              <div className="space-y-1">
                {decision.conflictsWith!.map((id) => {
                  const target = snapshot.decisions.find((d) => d.id === id);
                  return (
                    <button
                      type="button"
                      key={id}
                      className="block text-left text-[var(--ink)] underline break-all"
                      onClick={() => onSelectDecision(id)}
                    >
                      {target ? `${target.title} (${id})` : id}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {decision.rationale && (
            <div className="space-y-1.5">
              <div className="font-mono text-[10px] uppercase tracking-wider text-[var(--muted)] font-semibold">
                Rationale
              </div>
              <div className="cd-well rounded-xl p-4">
                <MarkdownView content={decision.rationale} />
              </div>
            </div>
          )}

          <div className="space-y-2.5">
            <div className="flex items-center justify-between">
              <span className="font-mono text-[10px] uppercase tracking-wider text-[var(--muted)] font-semibold">
                Blast Radius · Dependent Artifacts ({totalDependents})
              </span>
            </div>

            {totalDependents === 0 ? (
              <div className="cd-well rounded-xl p-3.5 text-xs text-[var(--muted)]">
                No diagrams, videos, quizzes, or tasks currently depend on {decision.id}.
              </div>
            ) : (
              <div className="space-y-2">
                {dependentDiagrams.map((d) => (
                  <button
                    type="button"
                    key={d.id}
                    onClick={() => {
                      onNavigateLens('brief');
                      onClose();
                    }}
                    className="cd-card w-full text-left rounded-lg px-3.5 py-2.5 flex items-center justify-between gap-2 hover:border-[var(--border-strong)]"
                  >
                    <span className="inline-flex items-center gap-2 text-xs font-medium text-[var(--ink)]">
                      <Layers className="w-3.5 h-3.5 text-[var(--accent-ink)]" />
                      {d.title}
                    </span>
                    <span className="font-mono text-[10px] text-[var(--muted)]">diagram</span>
                  </button>
                ))}
                {dependentMedia.map((m) => (
                  <button
                    type="button"
                    key={m.id}
                    onClick={() => {
                      onClose();
                      if (onOpenReference) {
                        onOpenReference({ kind: 'media', id: m.id });
                      } else {
                        onNavigateLens('media');
                      }
                    }}
                    className="cd-card w-full text-left rounded-lg px-3.5 py-2.5 flex items-center justify-between gap-2 hover:border-[var(--border-strong)]"
                  >
                    <span className="inline-flex items-center gap-2 text-xs font-medium text-[var(--ink)]">
                      {m.kind === 'video' ? (
                        <Film className="w-3.5 h-3.5 text-[var(--accent-ink)]" />
                      ) : (
                        <FileText className="w-3.5 h-3.5 text-[var(--muted)]" />
                      )}
                      {m.title}
                    </span>
                    <span className="font-mono text-[10px] text-[var(--muted)]">
                      {m.kind === 'doc' ? 'cheat sheet' : m.kind}
                    </span>
                  </button>
                ))}
                {dependentQuizzes.map((q) => (
                  <button
                    type="button"
                    key={q.id}
                    onClick={() => {
                      onClose();
                      if (onOpenReference) {
                        onOpenReference({ kind: 'quiz', id: q.id });
                      } else {
                        onNavigateLens('media');
                      }
                    }}
                    className="cd-card w-full text-left rounded-lg px-3.5 py-2.5 flex items-center justify-between gap-2 hover:border-[var(--border-strong)]"
                  >
                    <span className="inline-flex items-center gap-2 text-xs font-medium text-[var(--ink)]">
                      <HelpCircle className="w-3.5 h-3.5 text-[var(--accent-ink)]" />
                      {q.title}
                    </span>
                    <span className="font-mono text-[10px] text-[var(--muted)]">quiz</span>
                  </button>
                ))}
                {dependentTasks.map((t) => (
                  <button
                    type="button"
                    key={t.id}
                    onClick={() => {
                      onNavigateLens('tasks');
                      onClose();
                    }}
                    className="cd-card w-full text-left rounded-lg px-3.5 py-2.5 flex items-center justify-between gap-2 hover:border-[var(--border-strong)]"
                  >
                    <span className="inline-flex items-center gap-2 text-xs font-medium text-[var(--ink)]">
                      <Kanban className="w-3.5 h-3.5 text-[var(--muted)]" />
                      {t.title}
                    </span>
                    <span className="font-mono text-[10px] text-[var(--muted)]">{t.column}</span>
                  </button>
                ))}
              </div>
            )}
          </div>

          {decision.provenance && (
            <details className="cd-well rounded-xl px-3.5 py-2.5 text-xs">
              <summary className="cursor-pointer font-medium text-[var(--ink-2)] select-none">
                Captured from {decision.provenance.harness}
              </summary>
              <div className="mt-2 pt-2 border-t border-[var(--border)] space-y-1 text-[11px] text-[var(--muted)] break-all">
                {decision.provenance.sourceAuthorization && (
                  <p>
                    Authorized by local project/profile enrollment. Human authorship is not
                    verified.
                  </p>
                )}
                <p>Source session: {decision.provenance.sourceSession}</p>
                {decision.provenance.sessionId && (
                  <p>
                    Board session:{' '}
                    {snapshot.sessions.find((s) => s.id === decision.provenance!.sessionId)
                      ?.title ?? decision.provenance.sessionId}
                  </p>
                )}
                {decision.provenance.evidence.map((ref) => (
                  <p key={ref.messageId} className="font-mono text-[10px]">
                    Evidence: {ref.role} / {ref.origin} / {ref.messageId}
                  </p>
                ))}
              </div>
            </details>
          )}

          {/* Manage Decision (below read content so rationale and blast radius come first) */}
          <div className="pt-4 border-t border-[var(--border)] space-y-3">
            <div className="font-mono text-[10px] uppercase tracking-wider text-[var(--muted)] font-semibold">
              Manage Decision
            </div>

            <form
              key={`${decision.id}:${decision.version}`}
              className="space-y-2"
              onSubmit={async (event) => {
                event.preventDefault();
                const title = String(new FormData(event.currentTarget).get('title') ?? '').trim();
                try {
                  await api.updateDecision(snapshot.config.slug, decision.id, {
                    title,
                    expectedVersion: decision.version ?? 1,
                  });
                  setCorrectionError('');
                  setActionFeedback('Decision title updated.');
                  onRefresh();
                } catch (error) {
                  setActionFeedback('');
                  setCorrectionError(
                    error instanceof Error ? error.message : 'Correction failed.',
                  );
                }
              }}
            >
              <label
                className="block text-xs font-medium text-[var(--ink-2)]"
                htmlFor="correct-decision-title"
              >
                Correct decision
              </label>
              <div className="flex flex-wrap gap-2">
                <input
                  id="correct-decision-title"
                  name="title"
                  className="cd-input flex-1 min-w-[200px] rounded-lg px-3 py-2 text-xs"
                  defaultValue={decision.title}
                  required
                  maxLength={300}
                />
                <button
                  type="submit"
                  className="cd-btn-secondary px-3 py-2 rounded-lg text-xs shrink-0"
                >
                  Save correction
                </button>
              </div>
            </form>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                className="cd-btn-ghost inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs border border-[var(--border)]"
                onClick={async () => {
                  try {
                    await api.undoDecision(snapshot.config.slug, decision.id, decision.version ?? 1);
                    setCorrectionError('');
                    setActionFeedback('Reverted last change.');
                    onRefresh();
                  } catch (error) {
                    setActionFeedback('');
                    setCorrectionError(error instanceof Error ? error.message : 'Undo failed.');
                  }
                }}
              >
                <RotateCcw className="w-3 h-3" /> Undo last decision change
              </button>
            </div>

            {actionFeedback && (
              <p
                role="status"
                className="text-xs text-[var(--ok)] rounded-lg border border-[var(--ok-border)] bg-[var(--ok-soft)] px-3 py-1.5"
              >
                {actionFeedback}
              </p>
            )}
            {correctionError && (
              <p
                role="alert"
                className="text-xs text-[var(--danger)] rounded-lg border border-[var(--danger-border)] bg-[var(--danger-soft)] px-3 py-1.5"
              >
                {correctionError}
              </p>
            )}
          </div>

          <div className="pt-4 border-t border-[var(--border)] flex flex-wrap items-center gap-2 text-[11px] font-mono text-[var(--muted)]">
            {decision.sessionId && <span>origin: {decision.sessionId}</span>}
            {decision.tags.map((t) => (
              <span key={t} className="px-1.5 py-0.5 rounded bg-[var(--surface-2)] text-[var(--ink-2)]">
                #{t}
              </span>
            ))}
          </div>
        </div>
      </aside>
    </div>
  );
}
