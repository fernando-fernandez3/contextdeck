import React, { useEffect } from 'react';
import {
  Check,
  Clock,
  GitCommit,
  HelpCircle,
  Loader2,
  MessageSquare,
  Radio,
  Sparkles,
  StickyNote,
  Terminal,
  Wrench,
  X,
} from 'lucide-react';
import type { BoardDossier } from '../../../src/schema';

interface DrawersProps {
  dossier: BoardDossier;
  openDrawer: 'sessions' | 'history' | 'notes' | null;
  onClose: () => void;
  onResolveAnnotation?: (id: string) => Promise<void>;
  onAskAnnotation?: (id: string) => Promise<void>;
}

export function Drawers({
  dossier,
  openDrawer,
  onClose,
  onResolveAnnotation,
  onAskAnnotation,
}: DrawersProps) {
  useEffect(() => {
    if (!openDrawer) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [openDrawer, onClose]);

  if (!openDrawer) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-black/35"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside className="w-full max-w-md bg-[var(--surface)] border-l border-[var(--border)] h-full flex flex-col shadow-2xl">
        <div className="flex items-center justify-between px-5 py-4 border-b border-[var(--border)]">
          <div className="flex items-center gap-2">
            {openDrawer === 'sessions' ? (
              <Radio className="h-4 w-4 text-[var(--accent)]" />
            ) : openDrawer === 'notes' ? (
              <MessageSquare className="h-4 w-4 text-[var(--accent)]" />
            ) : (
              <Clock className="h-4 w-4 text-[var(--accent)]" />
            )}
            <h2 className="font-semibold text-base text-[var(--ink)]">
              {openDrawer === 'sessions'
                ? 'Cross-Harness Sessions'
                : openDrawer === 'notes'
                  ? 'Inline Notes, Q&A & Changes'
                  : 'Auto-Sync History'}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-1 text-[var(--ink-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--ink)] cursor-pointer"
            aria-label="Close drawer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-3">
          {openDrawer === 'notes' ? (
            <>
              <div className="card-subtle p-3.5 text-xs text-[var(--ink-secondary)]">
                Highlight any text on Page 1 or Page 2 to pin a <strong>Note</strong>, ask a grounded{' '}
                <strong>Q&amp;A</strong>, or queue a <strong>Request Change</strong> (synced to{' '}
                <code className="font-mono-ui text-[var(--ink)]">LIVE_CONTEXT.md</code> &amp; MCP).
              </div>
              {dossier.annotations.length === 0 ? (
                <p className="text-sm text-[var(--ink-muted)] py-4">
                  No inline annotations yet. Select any sentence in the dossier to start a thread.
                </p>
              ) : (
                dossier.annotations.map((ann) => {
                  const Icon =
                    ann.kind === 'question' ? HelpCircle : ann.kind === 'change' ? Wrench : StickyNote;
                  return (
                    <div
                      key={ann.id}
                      className={`card-surface p-4 space-y-2.5 ${ann.status === 'resolved' ? 'opacity-65' : ''}`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-1.5 font-mono-ui text-xs font-semibold uppercase text-[var(--accent)]">
                          <Icon className="h-3.5 w-3.5" />
                          {ann.kind}
                        </span>
                        <span
                          className={`rounded-full px-2 py-0.5 font-mono-ui text-[0.65rem] border ${
                            ann.status === 'running'
                              ? 'bg-[var(--accent-soft)] text-[var(--accent)] border-[var(--accent-border)]'
                              : ann.status === 'answered'
                                ? 'bg-[var(--green-soft)] text-[var(--green)] border-[var(--green-border)]'
                                : ann.status === 'resolved'
                                  ? 'bg-[var(--surface-subtle)] text-[var(--ink-muted)] border-[var(--border)]'
                                  : 'bg-[var(--amber-soft)] text-[var(--amber)] border-[var(--amber-border)]'
                          }`}
                        >
                          {ann.status}
                        </span>
                      </div>

                      <div className="rounded bg-[var(--surface-subtle)] px-2.5 py-1.5 text-xs text-[var(--ink-secondary)] italic">
                        &ldquo;{ann.selectedText}&rdquo;
                      </div>

                      <div className="text-sm font-medium text-[var(--ink)]">{ann.comment}</div>

                      {ann.status === 'running' && (
                        <div className="flex items-center gap-2 text-xs text-[var(--accent)]">
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          Asking local CLI with grounded repo context…
                        </div>
                      )}

                      {ann.answer && (
                        <div className="rounded-lg bg-[var(--accent-soft)] border border-[var(--accent-border)] p-3 text-xs leading-relaxed text-[var(--ink)] space-y-1">
                          <div className="font-mono-ui text-[0.65rem] uppercase text-[var(--accent)] font-semibold">
                            Response · {ann.answeredBy ?? 'agent'}
                          </div>
                          <div className="whitespace-pre-wrap">{ann.answer}</div>
                        </div>
                      )}

                      {ann.status !== 'resolved' && (
                        <div className="flex items-center gap-2 pt-1">
                          {ann.status !== 'running' && onAskAnnotation && (
                            <button
                              type="button"
                              onClick={() => void onAskAnnotation(ann.id)}
                              className="btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-xs cursor-pointer"
                            >
                              <Sparkles className="h-3 w-3 text-[var(--accent)]" />
                              {ann.answer ? 'Re-ask AI' : 'Ask AI'}
                            </button>
                          )}
                          {onResolveAnnotation && (
                            <button
                              type="button"
                              onClick={() => void onResolveAnnotation(ann.id)}
                              className="btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-xs cursor-pointer"
                            >
                              <Check className="h-3 w-3" />
                              Resolve
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </>
          ) : openDrawer === 'sessions' ? (
            <>
              <div className="card-subtle p-3.5 text-xs text-[var(--ink-secondary)]">
                Durable across Claude Code, Codex, Antigravity, Cursor, and Git. Every attached checkout receives{' '}
                <code className="font-mono-ui text-[var(--ink)]">LIVE_CONTEXT.md</code> automatically via hooks or MCP.
              </div>
              {dossier.sessions.length === 0 ? (
                <p className="text-sm text-[var(--ink-muted)] py-4">
                  No agent sessions recorded yet. Open a session in any harness attached to this board to see it appear here.
                </p>
              ) : (
                dossier.sessions.map((s) => {
                  const behind = s.seenRevision < dossier.revision || s.status === 'behind';
                  return (
                    <div key={s.id} className="card-surface p-4 space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <Terminal className="h-3.5 w-3.5 text-[var(--accent)]" />
                          <span className="font-mono-ui text-xs font-semibold text-[var(--ink)]">{s.harness}</span>
                          <span className="font-mono-ui text-[0.7rem] text-[var(--ink-muted)]">{s.branch}</span>
                        </div>
                        <span
                          className={`rounded-full px-2 py-0.5 font-mono-ui text-[0.65rem] border ${
                            behind
                              ? 'bg-[var(--amber-soft)] text-[var(--amber)] border-[var(--amber-border)]'
                              : 'bg-[var(--green-soft)] text-[var(--green)] border-[var(--green-border)]'
                          }`}
                        >
                          {behind ? `rev ${s.seenRevision} / ${dossier.revision}` : 'synced'}
                        </span>
                      </div>
                      <div className="text-sm font-medium text-[var(--ink)]">{s.label}</div>
                      <p className="text-xs leading-relaxed text-[var(--ink-secondary)]">{s.summary}</p>
                      {s.filesTouched.length > 0 && (
                        <div className="flex flex-wrap gap-1 pt-1">
                          {s.filesTouched.slice(0, 4).map((f) => (
                            <span
                              key={f}
                              className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono-ui text-[0.68rem] text-[var(--ink-muted)]"
                            >
                              {f}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </>
          ) : (
            <div className="space-y-3">
              {dossier.history.map((h) => (
                <div key={`${h.revision}-${h.timestamp}`} className="card-surface p-4 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono-ui text-xs font-semibold text-[var(--accent)]">
                      rev {h.revision} · {h.trigger}
                    </span>
                    <span className="font-mono-ui text-[0.68rem] text-[var(--ink-muted)]">
                      {h.timestamp.slice(0, 16).replace('T', ' ')}
                    </span>
                  </div>
                  <div className="text-sm font-medium text-[var(--ink)]">{h.summary}</div>
                  {h.whatShifted.length > 0 && (
                    <ul className="space-y-1 text-xs text-[var(--ink-secondary)]">
                      {h.whatShifted.map((item, idx) => (
                        <li key={idx} className="flex items-start gap-1.5">
                          <GitCommit className="mt-0.5 h-3 w-3 shrink-0 text-[var(--ink-muted)]" />
                          <span>{item}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </aside>
    </div>
  );
}
