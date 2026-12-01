import { useEffect, useState } from 'react';
import type { CatchUpReport } from '../types';
import { api } from '../api';
import { formatRelativeTime } from '../quiz-helpers';
import { HarnessBadge, StatusBadge } from './Badge';
import { StaleArtifactActions } from './ArtifactActions';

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
  const reload = () => {
    void api.getCoverage(boardSlug).then(setCoverage).catch(e => setError(String(e)));
    void api.getOpenQuestions(boardSlug).then(setQuestions).catch(e => setError(String(e)));
  };
  useEffect(reload, [boardSlug, catchUp.toRevision]);
  const act = async (action: () => Promise<unknown>) => { try { await action(); setError(''); reload(); onUpdated(); } catch (e) { setError(e instanceof Error ? e.message : String(e)); } };

  const handleMarkCaughtUp = async () => {
    setAcking(true);
    try {
      await api.ackCatchUp(boardSlug, catchUp.toRevision, catchUp.evaluatedAt, catchUp.historyIdentity);
      onUpdated();
    } catch (error) { setError(error instanceof Error ? error.message : 'Could not mark caught up.'); } finally {
      setAcking(false);
    }
  };

  return (
    <div className="max-w-3xl mx-auto space-y-6">
      <form className="cd-card rounded-xl p-4 space-y-2" onSubmit={event => { event.preventDefault(); void act(async () => { await api.ingestHumanText(boardSlug, text, requestId); setText(''); setRequestId(crypto.randomUUID()); }); }}>
        <label className="block text-xs" htmlFor="capture-human-text">Capture a decision or open question</label>
        <textarea id="capture-human-text" className="cd-input w-full rounded-lg p-2 text-sm" value={text} maxLength={16000} onChange={event => { setText(event.target.value); setRequestId(crypto.randomUUID()); }} />
        <button className="cd-btn-primary rounded-lg px-3 py-2 text-xs" disabled={!text.trim()}>Capture</button>
      </form>
      <a className="cd-btn inline-block rounded-lg px-3 py-2 text-xs" href={`/api/boards/${encodeURIComponent(boardSlug)}/export`} download>Export portable snapshot</a>
      {error && <p role="alert" className="text-sm text-[var(--danger)]">{error}</p>}
      {!catchUp.hasUnseen && <p className="text-sm text-[var(--muted)]">You&apos;re caught up on changes.</p>}
      {coverage.length > 0 && <section className="cd-card rounded-xl p-4 space-y-3">
        <h2 className="text-sm font-semibold">Artifact review</h2>
        {coverage.map(item => <div className="flex flex-wrap items-center gap-2 text-xs" data-artifact-review={item.artifactId} key={`${item.artifactType}:${item.artifactId}`}>
          <StatusBadge status={item.state === 'outdated' ? 'stale' : 'proposed'} label={item.state === 'outdated' ? 'Outdated' : 'Needs review'} />
          <span className="min-w-0 break-words">{item.title}</span>
          <button className="cd-btn rounded-lg px-2 py-1" onClick={() => void act(() => api.acknowledgeCoverage(boardSlug, item.artifactId, item.artifactType, item.evaluationId))}>Still accurate</button>
          <button className="cd-btn rounded-lg px-2 py-1" onClick={() => void act(() => api.createRefreshJob(boardSlug, item.artifactType, item.artifactId, undefined, item.evaluationId))}>Queue refresh</button>
          <form className="flex flex-wrap gap-2 w-full" onSubmit={event => { event.preventDefault(); const value = String(new FormData(event.currentTarget).get('scope') ?? '').trim(); void act(() => api.acknowledgeCoverage(boardSlug, item.artifactId, item.artifactType, item.evaluationId, value ? value.split(',').map(tag => tag.trim()).filter(Boolean) : null)); }}>
            <input className="cd-input rounded-lg p-2 max-w-full" name="scope" key={item.evaluationId} defaultValue={item.scopeTags?.join(', ') ?? ''} aria-label={`Relevance tags for ${item.title}`} placeholder="Tags, or blank for all decisions" />
            <button className="cd-btn rounded-lg px-2 py-1">Set relevance</button>
          </form>
        </div>)}
      </section>}
      {questions.length > 0 && <section className="cd-card rounded-xl p-4 space-y-3">
        <h2 className="text-sm font-semibold">Open questions</h2>
        {questions.map(question => <form key={question.id} className="text-xs space-y-2" onSubmit={event => { event.preventDefault(); const data = new FormData(event.currentTarget); void act(() => api.resolveOpenQuestion(boardSlug, question.id, question.version, String(data.get('decisionId')))); }}>
          <p>{question.title} <StatusBadge status={question.status === 'resolved' ? 'accepted' : 'proposed'} label={question.status} /></p>
          {question.status === 'open' ? <div className="flex flex-wrap gap-2"><input className="cd-input rounded-lg p-2" name="decisionId" aria-label={`Resolution decision for ${question.title}`} placeholder="Accepted decision ID" required /><button className="cd-btn rounded-lg px-2 py-1">Resolve question</button></div> : <p>Resolved by {question.resolutionDecisionId}</p>}
        </form>)}
      </section>}
      <div className="text-xs text-zinc-400 font-mono">
        Since you last looked · {formatRelativeTime(catchUp.lastReviewedAt)} · rev{' '}
        {catchUp.fromRevision} → {catchUp.toRevision}
      </div>

      {catchUp.decisionsChanged.length > 0 && (
        <section className="rounded-lg border border-zinc-800 bg-zinc-900 overflow-hidden">
          <div className="px-4 py-3 border-b border-zinc-800 flex items-center justify-between">
            <h2 className="text-sm font-semibold text-zinc-100">Decisions changed</h2>
            <span className="text-xs font-mono text-zinc-500">
              {catchUp.decisionsChanged.length}
            </span>
          </div>
          <div className="divide-y divide-zinc-800">
            {catchUp.decisionsChanged.map((d) => (
              <div key={d.decisionId} className="px-4 py-3 space-y-1">
                <div className="flex flex-wrap items-baseline gap-2 text-sm">
                  {d.previousTitle && (
                    <>
                      <span className="line-through text-zinc-500">{d.previousTitle}</span>
                      <span className="text-zinc-500">→</span>
                    </>
                  )}
                  <button className="font-medium text-zinc-100 text-left hover:underline break-words" onClick={() => onSelectDecision?.(d.decisionId)}>{d.title}</button>
                  <StatusBadge status={d.status} label={d.status} />
                  <span className="font-mono text-xs text-zinc-500 break-all">{d.decisionId}</span>
                </div>
                {d.provenance && <p className="text-xs text-zinc-400 break-all">Captured from {d.provenance.harness} · {d.provenance.evidence.map(ref => ref.messageId).join(', ')}</p>}
                {!!d.conflictsWith?.length && <p className="text-xs text-[var(--danger)]">Conflicts with accepted decisions. Open to review.</p>}
                {d.rationaleLine && (
                  <p className="text-xs text-zinc-400 truncate">{d.rationaleLine}</p>
                )}
              </div>
            ))}
          </div>
        </section>
      )}

      {catchUp.staleArtifacts.length > 0 && (
        <section className="rounded-lg border border-zinc-800 bg-zinc-900 overflow-hidden">
          <div className="px-4 py-3 border-b border-zinc-800 flex items-center justify-between">
            <h2 className="text-sm font-semibold text-zinc-100">Now out of date</h2>
            <span className="text-xs font-mono text-zinc-500">
              {catchUp.staleArtifacts.length}
            </span>
          </div>
          <div className="divide-y divide-zinc-800">
            {catchUp.staleArtifacts.map((art) => (
              <div
                key={`${art.artifactType}-${art.artifactId}`}
                className="px-4 py-3.5 space-y-2.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <StatusBadge status={art.activeJob ? 'refreshing' : 'stale'} label={art.activeJob ? 'Refreshing' : 'Stale'} />
                    <span className="text-xs uppercase font-mono text-zinc-400">
                      {art.artifactType}
                    </span>
                    <span className="text-sm font-medium text-zinc-100 truncate">
                      {art.title}
                    </span>
                  </div>
                </div>
                {art.reasons.length > 0 && (
                  <div className="text-xs text-zinc-400">{art.reasons[0]}</div>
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

      {catchUp.tasksMoved.length > 0 && (
        <section className="rounded-lg border border-zinc-800 bg-zinc-900 overflow-hidden">
          <div className="px-4 py-3 border-b border-zinc-800 flex items-center justify-between">
            <h2 className="text-sm font-semibold text-zinc-100">Tasks moved</h2>
            <span className="text-xs font-mono text-zinc-500">{catchUp.tasksMoved.length}</span>
          </div>
          <div className="divide-y divide-zinc-800">
            {catchUp.tasksMoved.map((t) => (
              <div
                key={t.taskId}
                className="px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-sm"
              >
                <span className="text-zinc-100 min-w-0 truncate">{t.title}</span>
                <span className="text-xs font-mono text-zinc-400 shrink-0">
                  {t.fromColumn ? COLUMN_LABEL[t.fromColumn] ?? t.fromColumn : 'New'} →{' '}
                  {COLUMN_LABEL[t.toColumn] ?? t.toColumn}
                </span>
              </div>
            ))}
          </div>
        </section>
      )}

      {catchUp.newSessions.length > 0 && (
        <section className="rounded-lg border border-zinc-800 bg-zinc-900 overflow-hidden">
          <div className="px-4 py-3 border-b border-zinc-800 flex items-center justify-between">
            <h2 className="text-sm font-semibold text-zinc-100">New sessions</h2>
            <span className="text-xs font-mono text-zinc-500">{catchUp.newSessions.length}</span>
          </div>
          <div className="divide-y divide-zinc-800">
            {catchUp.newSessions.map((s) => (
              <div key={s.sessionId} className="px-4 py-2.5 flex items-center gap-2.5 text-sm">
                <HarnessBadge harness={s.harness} />
                <span className="text-zinc-100 min-w-0 truncate">{s.title}</span>
              </div>
            ))}
          </div>
        </section>
      )}

      {(catchUp.otherChanges?.length ?? 0) > 0 && (
        <section className="rounded-lg border border-zinc-800 bg-zinc-900 overflow-hidden">
          <div className="px-4 py-3 border-b border-zinc-800 flex items-center justify-between">
            <h2 className="text-sm font-semibold text-zinc-100">Other changes</h2>
            <span className="text-xs font-mono text-zinc-500">
              {catchUp.otherChanges.length + (catchUp.otherChangesTruncated ?? 0)}
            </span>
          </div>
          <div className="divide-y divide-zinc-800">
            {catchUp.otherChanges.map((item, idx) => (
              <div
                key={`${item.kind}-${item.at}-${idx}`}
                className="px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-sm"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <span className="text-[11px] font-mono text-zinc-500 shrink-0">{item.kind}</span>
                  <span className="text-zinc-100 min-w-0 truncate">{item.title}</span>
                </div>
                <span className="text-xs font-mono text-zinc-500 shrink-0">{item.actor}</span>
              </div>
            ))}
            {(catchUp.otherChangesTruncated ?? 0) > 0 && (
              <div className="px-4 py-2 text-xs font-mono text-zinc-500">
                and {catchUp.otherChangesTruncated} more
              </div>
            )}
          </div>
        </section>
      )}

      <div className="pt-2">
        <button
          type="button"
          disabled={acking}
          onClick={() => void handleMarkCaughtUp()}
          className="px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-xs font-semibold text-white transition"
        >
          {acking ? 'Saving...' : 'Mark caught up'}
        </button>
      </div>
    </div>
  );
}
