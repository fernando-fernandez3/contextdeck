import { useEffect, useState } from 'react';
import { ArrowRight, CheckCircle2, FileText, Film, GripVertical, HelpCircle, Kanban, Layers, X } from 'lucide-react';
import type { BoardSnapshot } from '../types';
import { api } from '../api';
import { useDrawerWidth } from '../utils/useDrawerWidth';
import { MarkdownView, StatusBadge } from './Badge';

interface DecisionDrawerProps {
  snapshot: BoardSnapshot;
  decisionId: string | null;
  onClose: () => void;
  onSelectDecision: (id: string) => void;
  onNavigateLens: (lens: string) => void;
  onRefresh: () => void;
}

export function DecisionDrawer({
  snapshot,
  decisionId,
  onClose,
  onSelectDecision,
  onNavigateLens,
  onRefresh,
}: DecisionDrawerProps) {
  const [correctionError, setCorrectionError] = useState('');
  const { width, resizing, onResizeStart } = useDrawerWidth(
    'contextdeck-drawer-width-decision',
    540,
    380,
  );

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

          {(decision.supersedes || decision.supersededBy) && (
            <div className="cd-well rounded-xl p-3.5 space-y-2 text-xs">
              <div className="font-mono text-[10px] uppercase tracking-wider text-[var(--muted)] font-semibold">
                Lineage
              </div>
              {decision.supersedes && (
                <button
                  onClick={() => onSelectDecision(decision.supersedes!)}
                  className="flex items-center gap-2 text-[var(--ok)] hover:underline font-mono"
                >
                  <span>Supersedes {decision.supersedes}</span>
                  <ArrowRight className="w-3.5 h-3.5" />
                </button>
              )}
              {decision.supersededBy && (
                <button
                  onClick={() => onSelectDecision(decision.supersededBy!)}
                  className="flex items-center gap-2 text-[var(--danger)] hover:underline font-mono"
                >
                  <span>Superseded by {decision.supersededBy}</span>
                  <ArrowRight className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          )}

          {(decision.conflictsWith?.length ?? 0) > 0 && <div className="cd-well rounded-xl p-3.5 text-xs space-y-2"><p>Conflicts with accepted decisions</p>{decision.conflictsWith!.map(id => <button key={id} className="block underline break-all" onClick={() => onSelectDecision(id)}>{id}</button>)}</div>}
          {decision.provenance && <div className="cd-well rounded-xl p-3.5 text-xs break-all"><p>Captured from {decision.provenance.harness}</p>{decision.provenance.sourceAuthorization && <p>Authorized by local project/profile enrollment. Human authorship is not verified.</p>}<p>Source session: {decision.provenance.sourceSession}</p>{decision.provenance.sessionId && <p>Board session: {snapshot.sessions.find(s => s.id === decision.provenance!.sessionId)?.title ?? decision.provenance.sessionId}</p>}{decision.provenance.evidence.map(ref => <p key={ref.messageId}>Evidence: {ref.role} / {ref.origin} / {ref.messageId}</p>)}</div>}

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

          {decision.status === 'proposed' && (
            <button
              onClick={async () => {
                try { await api.updateDecision(snapshot.config.slug, decision.id, { status: 'accepted', expectedVersion: decision.version ?? 1, ...(decision.supersedes ? { expectedSupersedesVersion: snapshot.decisions.find(d => d.id === decision.supersedes)?.version ?? 1 } : {}) }); setCorrectionError(''); onRefresh(); }
                catch (error) { setCorrectionError(error instanceof Error ? error.message : 'Acceptance failed.'); }
              }}
              className="cd-btn-primary inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs"
            >
              <CheckCircle2 className="w-3.5 h-3.5" /> Accept Decision
            </button>
          )}

          <form key={`${decision.id}:${decision.version}`} className="space-y-2" onSubmit={async event => {
            event.preventDefault(); const title = String(new FormData(event.currentTarget).get('title') ?? '').trim();
            try { await api.updateDecision(snapshot.config.slug, decision.id, { title, expectedVersion: decision.version ?? 1 }); setCorrectionError(''); onRefresh(); }
            catch (error) { setCorrectionError(error instanceof Error ? error.message : 'Correction failed.'); }
          }}>
            <label className="block text-xs" htmlFor="correct-decision-title">Correct decision</label>
            <input id="correct-decision-title" name="title" className="cd-input w-full rounded-lg p-2 text-sm" defaultValue={decision.title} required maxLength={300} />
            <button className="cd-btn px-3 py-2 rounded-lg text-xs">Save correction</button>
          </form>
          <div className="flex flex-wrap gap-2">
            {decision.status === 'proposed' && <button className="cd-btn px-3 py-2 rounded-lg text-xs" onClick={async () => {
              try { await api.updateDecision(snapshot.config.slug, decision.id, { status: 'rejected', expectedVersion: decision.version ?? 1 }); setCorrectionError(''); onRefresh(); }
              catch (error) { setCorrectionError(error instanceof Error ? error.message : 'Correction failed.'); }
            }}>Reject decision</button>}
            <button className="cd-btn px-3 py-2 rounded-lg text-xs" onClick={async () => {
              try { await api.undoDecision(snapshot.config.slug, decision.id, decision.version ?? 1); setCorrectionError(''); onRefresh(); }
              catch (error) { setCorrectionError(error instanceof Error ? error.message : 'Undo failed.'); }
            }}>Undo last decision change</button>
          </div>
          {correctionError && <p role="alert" className="text-xs text-[var(--danger)]">{correctionError}</p>}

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
                    key={d.id}
                    onClick={() => {
                      onNavigateLens('decisions');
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
                    key={m.id}
                    onClick={() => {
                      onNavigateLens('media');
                      onClose();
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
                    <span className="font-mono text-[10px] text-[var(--muted)]">{m.kind}</span>
                  </button>
                ))}
                {dependentQuizzes.map((q) => (
                  <button
                    key={q.id}
                    onClick={() => {
                      onNavigateLens('media');
                      onClose();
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
