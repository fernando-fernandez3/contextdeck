import { useEffect, useState } from 'react';
import { Check, ChevronDown, ChevronRight, Plus, SlidersHorizontal } from 'lucide-react';
import type { CatchUpReport } from '../types';
import { api } from '../api';
import { formatRelativeTime } from '../quiz-helpers';
import { HarnessBadge, StatusBadge } from './Badge';
import { StaleArtifactActions } from './ArtifactActions';
import { Tooltip } from './Tooltip';

interface CatchUpLensProps {
  boardSlug: string;
  catchUp: CatchUpReport;
  onUpdated: () => void;
  onSelectDecision?: (id: string) => void;
}

const COLUMN_LABEL: Record<string, string> = {
  backlog: 'Backlog',
  in_progress: 'In Progress',
  in_review: 'In Review',
  done: 'Done',
};

export function CatchUpLens({ boardSlug, catchUp, onUpdated, onSelectDecision }: CatchUpLensProps) {
  const [acking, setAcking] = useState(false);
  const [coverage, setCoverage] = useState<Awaited<ReturnType<typeof api.getCoverage>>>([]);
  const [questions, setQuestions] = useState<Awaited<ReturnType<typeof api.getOpenQuestions>>>([]);
  const [error, setError] = useState('');
  const [text, setText] = useState('');
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const [openScopeFor, setOpenScopeFor] = useState<Record<string, boolean>>({});
  const [savedScopeFor, setSavedScopeFor] = useState<Record<string, boolean>>({});
  const [showMoreActivity, setShowMoreActivity] = useState(false);

  const reload = () => {
    void api.getCoverage(boardSlug).then(setCoverage).catch((e) => setError(String(e)));
    void api.getOpenQuestions(boardSlug).then(setQuestions).catch((e) => setError(String(e)));
  };

  useEffect(reload, [boardSlug, catchUp.toRevision]);

  const act = async (action: () => Promise<unknown>) => {
    try {
      await action();
      setError('');
      reload();
      onUpdated();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleMarkCaughtUp = async () => {
    setAcking(true);
    try {
      await api.ackCatchUp(boardSlug, catchUp.toRevision, catchUp.evaluatedAt, catchUp.historyIdentity);
      onUpdated();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not mark caught up.');
    } finally {
      setAcking(false);
    }
  };

  const secondaryActivityCount =
    catchUp.tasksMoved.length +
    catchUp.newSessions.length +
    (catchUp.otherChanges?.length ?? 0) +
    (catchUp.otherChangesTruncated ?? 0);

  const nothingNeedsReview =
    !catchUp.hasUnseen &&
    catchUp.decisionsChanged.length === 0 &&
    catchUp.staleArtifacts.length === 0 &&
    coverage.length === 0 &&
    questions.filter((q) => q.status === 'open').length === 0;

  return (
    <div className="max-w-3xl mx-auto space-y-5">
      {/* Slim Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-[var(--border)]">
        <div className="min-w-0 space-y-0.5">
          <h1 className="text-xl font-bold tracking-tight text-[var(--ink)]">Catch up</h1>
          <div className="text-xs text-[var(--muted)] font-mono">
            Since you last looked · {formatRelativeTime(catchUp.lastReviewedAt)} · rev{' '}
            {catchUp.fromRevision} → {catchUp.toRevision}
          </div>
        </div>

        <button
          type="button"
          disabled={acking}
          onClick={() => void handleMarkCaughtUp()}
          className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-semibold disabled:opacity-50 transition ${
            catchUp.hasUnseen ? 'cd-btn-primary' : 'cd-btn-secondary'
          }`}
        >
          <Check className="w-3.5 h-3.5" />
          {acking ? 'Saving...' : 'Mark caught up'}
        </button>
      </div>

      {error && (
        <div
          role="alert"
          className="rounded-xl border border-[var(--danger-border)] bg-[var(--danger-soft)] px-4 py-3 text-xs text-[var(--danger)]"
        >
          {error}
        </div>
      )}

      {!catchUp.hasUnseen && (
        <div className="cd-card rounded-xl px-4 py-3 text-xs text-[var(--ink-2)] flex items-center gap-2">
          <Check className="w-3.5 h-3.5 text-[var(--ok)] shrink-0" />
          <span>
            {nothingNeedsReview
              ? "You're caught up on changes. Nothing needs your review right now."
              : "You're caught up on changes."}
          </span>
        </div>
      )}

      {/* 1. Decisions Changed (highest signal first) */}
      {catchUp.decisionsChanged.length > 0 && (
        <section className="cd-card rounded-xl overflow-hidden">
          <div className="px-4 py-3 border-b border-[var(--border)] flex items-center justify-between">
            <h2 className="text-sm font-semibold text-[var(--ink)]">Decisions changed</h2>
            <span className="text-xs font-mono text-[var(--muted)]">
              {catchUp.decisionsChanged.length}
            </span>
          </div>
          <div className="divide-y divide-[var(--border)]">
            {catchUp.decisionsChanged.map((d) => (
              <div key={d.decisionId} className="px-4 py-3 space-y-1">
                <div className="flex flex-wrap items-baseline gap-2 text-sm">
                  {d.previousTitle && (
                    <>
                      <span className="line-through text-[var(--muted)]">{d.previousTitle}</span>
                      <span className="text-[var(--muted)]">→</span>
                    </>
                  )}
                  <button
                    type="button"
                    className="font-medium text-[var(--ink)] text-left hover:underline break-words"
                    onClick={() => onSelectDecision?.(d.decisionId)}
                  >
                    {d.title}
                  </button>
                  <StatusBadge status={d.status} label={d.status} />
                </div>
                {d.provenance && (
                  <p className="text-xs text-[var(--muted)] break-all">
                    Captured from {d.provenance.harness} ·{' '}
                    {d.provenance.evidence.map((ref) => ref.messageId).join(', ')}
                  </p>
                )}
                {!!d.conflictsWith?.length && (
                  <p className="text-xs text-[var(--danger)]">
                    Conflicts with accepted decisions. Open to review.
                  </p>
                )}
                {d.rationaleLine && (
                  <p className="text-xs text-[var(--ink-2)] truncate">{d.rationaleLine}</p>
                )}
              </div>
            ))}
          </div>
        </section>
      )}

      {/* 2. Now Out of Date (direct supersession staleness) */}
      {catchUp.staleArtifacts.length > 0 && (
        <section className="cd-card rounded-xl overflow-hidden">
          <div className="px-4 py-3 border-b border-[var(--border)] flex items-center justify-between">
            <h2 className="text-sm font-semibold text-[var(--ink)]">Now out of date</h2>
            <span className="text-xs font-mono text-[var(--muted)]">
              {catchUp.staleArtifacts.length}
            </span>
          </div>
          <div className="divide-y divide-[var(--border)]">
            {catchUp.staleArtifacts.map((art) => (
              <div
                key={`${art.artifactType}-${art.artifactId}`}
                className="px-4 py-3.5 space-y-2.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <StatusBadge
                      status={art.activeJob ? 'refreshing' : 'stale'}
                      label={art.activeJob ? 'Refreshing' : 'Stale'}
                    />
                    <span className="text-[11px] uppercase font-mono text-[var(--muted)]">
                      {art.artifactType}
                    </span>
                    <span className="text-sm font-medium text-[var(--ink)] truncate">
                      {art.title}
                    </span>
                  </div>
                </div>
                {art.reasons.length > 0 && (
                  <div className="text-xs text-[var(--ink-2)]">{art.reasons[0]}</div>
                )}
                <StaleArtifactActions
                  boardSlug={boardSlug}
                  artifactType={art.artifactType}
                  artifactId={art.artifactId}
                  artifactVersion={art.artifactVersion}
                  evaluationId={art.evaluationId}
                  expectedAgainst={art.expectedAgainst}
                  activeJob={art.activeJob}
                  onUpdated={onUpdated}
                />
              </div>
            ))}
          </div>
        </section>
      )}

      {/* 3. Artifact Review (clean 1-line rows; tag scope tucked behind quiet icon toggle) */}
      {coverage.length > 0 && (
        <section className="cd-card rounded-xl overflow-hidden">
          <div className="px-4 py-3 border-b border-[var(--border)] flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-semibold text-[var(--ink)]">Artifact review</h2>
              <Tooltip
                title="Artifact review"
                content="Diagrams, docs, videos, or quizzes that haven't been confirmed against recent decisions yet. Click Still accurate to clear, or Queue refresh to regenerate."
              >
                <span className="text-[11px] text-[var(--muted)] cursor-help">
                  Confirm or refresh
                </span>
              </Tooltip>
            </div>
            <span className="text-xs font-mono text-[var(--muted)]">{coverage.length}</span>
          </div>
          <div className="divide-y divide-[var(--border)]">
            {coverage.map((item) => {
              const rowKey = `${item.artifactType}:${item.artifactId}`;
              const scopeOpen = Boolean(openScopeFor[rowKey]);
              const justSaved = Boolean(savedScopeFor[rowKey]);
              return (
                <div
                  className="px-4 py-3 space-y-2.5 text-xs"
                  data-artifact-review={item.artifactId}
                  key={rowKey}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <StatusBadge
                        status={item.state === 'outdated' ? 'stale' : 'proposed'}
                        label={item.state === 'outdated' ? 'Outdated' : 'Needs review'}
                      />
                      <span className="font-medium text-[var(--ink)] min-w-0 break-words">
                        {item.title}
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        className="cd-btn-secondary rounded-lg px-2.5 py-1 text-xs font-medium"
                        onClick={() =>
                          void act(() =>
                            api.acknowledgeCoverage(
                              boardSlug,
                              item.artifactId,
                              item.artifactType,
                              item.evaluationId,
                            ),
                          )
                        }
                      >
                        Still accurate
                      </button>
                      <button
                        type="button"
                        className="cd-btn-secondary rounded-lg px-2.5 py-1 text-xs font-medium"
                        onClick={() =>
                          void act(() =>
                            api.createRefreshJob(
                              boardSlug,
                              item.artifactType,
                              item.artifactId,
                              undefined,
                              item.evaluationId,
                            ),
                          )
                        }
                      >
                        Queue refresh
                      </button>
                      <Tooltip
                        title="Filter decision tags"
                        content="Optional: choose which decision tags should trigger future staleness checks for this artifact."
                      >
                        <button
                          type="button"
                          aria-label={`Filter tags for ${item.title}`}
                          onClick={() =>
                            setOpenScopeFor((prev) => ({ ...prev, [rowKey]: !prev[rowKey] }))
                          }
                          className={`cd-btn-ghost p-1.5 rounded-lg border ${
                            scopeOpen
                              ? 'border-[var(--accent-border)] text-[var(--accent-ink)]'
                              : 'border-transparent text-[var(--muted)]'
                          }`}
                        >
                          <SlidersHorizontal className="w-3.5 h-3.5" />
                        </button>
                      </Tooltip>
                    </div>
                  </div>

                  {scopeOpen && (
                    <form
                      className="flex flex-wrap items-center gap-2 pt-0.5"
                      onSubmit={(event) => {
                        event.preventDefault();
                        const value = String(
                          new FormData(event.currentTarget).get('scope') ?? '',
                        ).trim();
                        void act(async () => {
                          await api.acknowledgeCoverage(
                            boardSlug,
                            item.artifactId,
                            item.artifactType,
                            item.evaluationId,
                            value
                              ? value
                                  .split(',')
                                  .map((tag) => tag.trim())
                                  .filter(Boolean)
                              : null,
                          );
                          setSavedScopeFor((prev) => ({ ...prev, [rowKey]: true }));
                          setTimeout(() => {
                            setSavedScopeFor((prev) => ({ ...prev, [rowKey]: false }));
                          }, 2000);
                        });
                      }}
                    >
                      <input
                        className="cd-input flex-1 min-w-[200px] rounded-lg px-2.5 py-1.5 text-xs"
                        name="scope"
                        key={item.evaluationId}
                        defaultValue={item.scopeTags?.join(', ') ?? ''}
                        aria-label={`Relevance tags for ${item.title}`}
                        placeholder="Decision tags to watch (comma-separated), or blank for all"
                      />
                      <button
                        type="submit"
                        className="cd-btn-secondary rounded-lg px-2.5 py-1.5 text-xs font-medium"
                      >
                        {justSaved ? 'Saved' : 'Save tags'}
                      </button>
                    </form>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* 4. Open Questions */}
      {questions.length > 0 && (
        <section className="cd-card rounded-xl overflow-hidden">
          <div className="px-4 py-3 border-b border-[var(--border)] flex items-center justify-between">
            <h2 className="text-sm font-semibold text-[var(--ink)]">Open questions</h2>
            <span className="text-xs font-mono text-[var(--muted)]">{questions.length}</span>
          </div>
          <div className="divide-y divide-[var(--border)]">
            {questions.map((question) => (
              <form
                key={question.id}
                className="px-4 py-3 text-xs space-y-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  const data = new FormData(event.currentTarget);
                  void act(() =>
                    api.resolveOpenQuestion(
                      boardSlug,
                      question.id,
                      question.version,
                      String(data.get('decisionId')),
                    ),
                  );
                }}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-[var(--ink)]">{question.title}</span>
                  <StatusBadge
                    status={question.status === 'resolved' ? 'accepted' : 'proposed'}
                    label={question.status}
                  />
                </div>
                {question.status === 'open' ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      className="cd-input rounded-lg px-2.5 py-1.5 text-xs"
                      name="decisionId"
                      aria-label={`Resolution decision for ${question.title}`}
                      placeholder="Accepted decision ID"
                      required
                    />
                    <button
                      type="submit"
                      className="cd-btn-secondary rounded-lg px-2.5 py-1.5 text-xs"
                    >
                      Resolve question
                    </button>
                  </div>
                ) : (
                  <p className="text-[var(--muted)] font-mono">
                    Resolved by {question.resolutionDecisionId}
                  </p>
                )}
              </form>
            ))}
          </div>
        </section>
      )}

      {/* 5. Secondary Activity (collapsed by default so noise stays out of the way) */}
      {secondaryActivityCount > 0 && (
        <div className="cd-card rounded-xl overflow-hidden">
          <button
            type="button"
            onClick={() => setShowMoreActivity((v) => !v)}
            className="w-full px-4 py-2.5 flex items-center justify-between text-xs text-[var(--muted)] hover:text-[var(--ink)] transition"
          >
            <span className="inline-flex items-center gap-1.5 font-medium">
              {showMoreActivity ? (
                <ChevronDown className="w-3.5 h-3.5" />
              ) : (
                <ChevronRight className="w-3.5 h-3.5" />
              )}
              Other board activity ({secondaryActivityCount})
            </span>
            <span className="text-[11px] font-mono">tasks · sessions · events</span>
          </button>

          {showMoreActivity && (
            <div className="border-t border-[var(--border)] divide-y divide-[var(--border)]">
              {catchUp.tasksMoved.map((t) => (
                <div
                  key={t.taskId}
                  className="px-4 py-2 flex flex-wrap items-center justify-between gap-2 text-xs"
                >
                  <span className="text-[var(--ink)] min-w-0 truncate">{t.title}</span>
                  <span className="font-mono text-[var(--muted)] shrink-0">
                    {t.fromColumn ? COLUMN_LABEL[t.fromColumn] ?? t.fromColumn : 'New'} →{' '}
                    {COLUMN_LABEL[t.toColumn] ?? t.toColumn}
                  </span>
                </div>
              ))}
              {catchUp.newSessions.map((s) => (
                <div key={s.sessionId} className="px-4 py-2 flex items-center gap-2 text-xs">
                  <HarnessBadge harness={s.harness} />
                  <span className="text-[var(--ink)] min-w-0 truncate">{s.title}</span>
                </div>
              ))}
              {(catchUp.otherChanges ?? []).map((item, idx) => (
                <div
                  key={`${item.kind}-${item.at}-${idx}`}
                  className="px-4 py-2 flex flex-wrap items-center justify-between gap-2 text-xs"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="text-[10px] font-mono text-[var(--muted)] shrink-0">
                      {item.kind}
                    </span>
                    <span className="text-[var(--ink)] min-w-0 truncate">{item.title}</span>
                  </div>
                  <span className="font-mono text-[var(--muted)] shrink-0">{item.actor}</span>
                </div>
              ))}
              {(catchUp.otherChangesTruncated ?? 0) > 0 && (
                <div className="px-4 py-2 text-[11px] font-mono text-[var(--muted)]">
                  and {catchUp.otherChangesTruncated} more
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* 6. Quiet Bottom Quick-Capture Bar */}
      <form
        className="cd-card rounded-xl px-4 py-3 space-y-2"
        onSubmit={(event) => {
          event.preventDefault();
          void act(async () => {
            await api.ingestHumanText(boardSlug, text, requestId);
            setText('');
            setRequestId(crypto.randomUUID());
          });
        }}
      >
        <label
          className="block text-[11px] font-mono uppercase tracking-wider text-[var(--muted)]"
          htmlFor="capture-human-text"
        >
          Capture a decision or open question
        </label>
        <div className="flex flex-col sm:flex-row gap-2">
          <input
            id="capture-human-text"
            className="cd-input flex-1 rounded-lg px-3 py-1.5 text-xs"
            placeholder='e.g. "Use Postgres for persistence." or "Which cache should we use?"'
            value={text}
            maxLength={16000}
            onChange={(event) => {
              setText(event.target.value);
              setRequestId(crypto.randomUUID());
            }}
          />
          <button
            type="submit"
            className="cd-btn-secondary inline-flex items-center justify-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-medium shrink-0 disabled:opacity-40"
            disabled={!text.trim()}
          >
            <Plus className="w-3.5 h-3.5" />
            Capture
          </button>
        </div>
      </form>
    </div>
  );
}
