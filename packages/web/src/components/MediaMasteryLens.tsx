import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Award,
  BookOpen,
  Bot,
  CheckCircle2,
  FileText,
  Film,
  HelpCircle,
  Loader2,
  MapPin,
  MessageCircleQuestion,
  Plus,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Trash2,
  Upload,
  User,
  X,
  XCircle,
} from 'lucide-react';
import type { Annotation, BoardSnapshot, Decision, MediaArtifact, Quiz, QuizQuestion } from '../types';
import { api } from '../api';
import { formatRegionLabel } from '../utils/regions';
import { DecisionChip, HarnessBadge, MarkdownView } from './Badge';
import { InfoHint, Tooltip } from './Tooltip';

interface MediaMasteryLensProps {
  snapshot: BoardSnapshot;
  initialSelection?: SelectedItem;
  inSheet?: boolean;
  onRefresh: () => void;
  onInspectDecision: (decisionId: string) => void;
}

type SelectedItem =
  | { kind: 'media'; id: string }
  | { kind: 'quiz'; id: string }
  | { kind: 'qa'; id: string }
  | null;

interface TranscriptCue {
  timeSec: number;
  label: string;
  text: string;
}

function formatTime(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

function parseTranscriptCues(transcript: string): TranscriptCue[] {
  const blocks = transcript.split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean);
  const cues: TranscriptCue[] = [];
  for (const block of blocks) {
    const m = block.match(/^\[(\d+):(\d{2})\]\s*([^\n]*)\n?([\s\S]*)$/);
    if (!m) return [];
    const timeSec = Number(m[1]) * 60 + Number(m[2]);
    cues.push({
      timeSec,
      label: m[3].trim(),
      text: m[4].trim(),
    });
  }
  return cues;
}

function isQuestionCorrect(
  q: QuizQuestion,
  chosen: number | string | boolean | undefined,
): boolean {
  if (q.type === 'multiple_choice') return Number(chosen) === q.correctIndex;
  if (q.type === 'true_false') {
    return String(chosen).toLowerCase() === String(q.correctAnswer).toLowerCase();
  }
  return Boolean(
    typeof chosen === 'string' &&
      q.correctAnswer &&
      chosen.toLowerCase().includes(q.correctAnswer.toLowerCase()),
  );
}

function QuizRunner({
  slug,
  quiz,
  decisions,
  media,
  onSubmitted,
  onInspectDecision,
  onJumpToMedia,
  onJumpToQa,
}: {
  slug: string;
  quiz: Quiz;
  decisions: Decision[];
  media: MediaArtifact[];
  onSubmitted: () => void;
  onInspectDecision: (id: string) => void;
  onJumpToMedia: (mediaId: string) => void;
  onJumpToQa: (qaId: string) => void;
}) {
  const [answers, setAnswers] = useState<Record<string, number | string | boolean>>({});
  const [submittedResult, setSubmittedResult] = useState<{
    score: number;
    total: number;
    percentage: number;
    missedIds: string[];
  } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [coaching, setCoaching] = useState(false);

  const latestAttempt = quiz.attempts[quiz.attempts.length - 1];
  const cheatSheet = media.find((m) => m.kind === 'doc');
  const explainerVideo = media.find((m) => m.kind === 'video');

  const handleSubmit = async () => {
    setSubmitting(true);
    try {
      const res = await api.submitQuizAttempt(slug, quiz.id, answers);
      const missedIds = quiz.questions
        .filter((q) => !isQuestionCorrect(q, answers[q.id]))
        .map((q) => q.id);
      setSubmittedResult({
        score: res.attempt.score,
        total: res.attempt.total,
        percentage: res.attempt.percentage,
        missedIds,
      });
      onSubmitted();
    } finally {
      setSubmitting(false);
    }
  };

  const handleRetakeAll = () => {
    setAnswers({});
    setSubmittedResult(null);
  };

  const handleCoachMisses = async () => {
    if (!submittedResult || submittedResult.missedIds.length === 0) return;
    setCoaching(true);
    try {
      const missedDetails = quiz.questions
        .filter((q) => submittedResult.missedIds.includes(q.id))
        .map((q, i) => {
          const picked =
            q.type === 'multiple_choice' && q.options && typeof answers[q.id] === 'number'
              ? q.options[Number(answers[q.id])]
              : String(answers[q.id] ?? '(blank)');
          const right =
            q.type === 'multiple_choice' && q.options && typeof q.correctIndex === 'number'
              ? q.options[q.correctIndex]
              : String(q.correctAnswer ?? '');
          return `${i + 1}) "${q.prompt}" — I picked "${picked}", correct is "${right}".`;
        })
        .join('\n');

      const created = await api.createAnnotation(slug, {
        kind: 'question',
        lens: 'media',
        regionLabel: 'media-quiz-runner',
        selectedText: `${quiz.title} (${submittedResult.missedIds.length} missed)`,
        prompt: `Give me a tight, memorable 10-second mental anchor for the quiz question(s) I just missed so I never mix them up again:\n${missedDetails}`,
        runnerHarness: 'auto',
        dispatch: true,
      });
      onSubmitted();
      onJumpToQa(created.id);
    } finally {
      setCoaching(false);
    }
  };

  return (
    <div className="space-y-5" data-cd-region="media-quiz-runner">
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[var(--border)] pb-4">
        <div>
          <div className="inline-flex items-center gap-1.5 text-[11px] font-mono uppercase tracking-wider text-[var(--accent-ink)] font-semibold">
            <HelpCircle className="w-3.5 h-3.5" /> Mastery Check
          </div>
          <h3 className="text-base font-semibold text-[var(--ink)] mt-1">{quiz.title}</h3>
          {quiz.description && (
            <p className="text-xs text-[var(--ink-2)] mt-0.5">{quiz.description}</p>
          )}
        </div>

        {latestAttempt && (
          <div className="rounded-lg border border-[var(--ok-border)] bg-[var(--ok-soft)] px-3.5 py-2 text-right">
            <div className="text-[10px] font-mono uppercase tracking-wider text-[var(--ok)] flex items-center gap-1 justify-end">
              <Award className="w-3.5 h-3.5" /> Latest Score
            </div>
            <div className="text-lg font-bold tabular-nums text-[var(--ink)]">
              {latestAttempt.percentage}%
            </div>
            <div className="text-[10px] font-mono text-[var(--muted)]">
              {quiz.attempts.length} attempt(s)
            </div>
          </div>
        )}
      </div>

      <div className="space-y-4">
        {quiz.questions.map((q, idx) => {
          const chosen = answers[q.id];
          const showReveal = submittedResult !== null;
          const isCorrect = isQuestionCorrect(q, chosen);

          return (
            <div key={q.id} className="cd-well rounded-xl p-4 space-y-3">
              <div className="flex items-start justify-between gap-3">
                <div className="text-sm font-medium text-[var(--ink)]">
                  <span className="text-[var(--accent-ink)] font-mono mr-2">Q{idx + 1}.</span>
                  {q.prompt}
                </div>
                {showReveal &&
                  (isCorrect ? (
                    <CheckCircle2 className="w-4 h-4 text-[var(--ok)] shrink-0 mt-0.5" />
                  ) : (
                    <XCircle className="w-4 h-4 text-[var(--danger)] shrink-0 mt-0.5" />
                  ))}
              </div>

              {q.type === 'multiple_choice' && q.options && (
                <div className="space-y-2">
                  {q.options.map((opt, optIdx) => {
                    const selected = chosen === optIdx;
                    let style: React.CSSProperties = {
                      background: 'var(--surface)',
                      borderColor: 'var(--border)',
                      color: 'var(--ink)',
                    };
                    if (showReveal && optIdx === q.correctIndex) {
                      style = {
                        background: 'var(--ok-soft)',
                        borderColor: 'var(--ok-border)',
                        color: 'var(--ink)',
                      };
                    } else if (showReveal && selected && optIdx !== q.correctIndex) {
                      style = {
                        background: 'var(--danger-soft)',
                        borderColor: 'var(--danger-border)',
                        color: 'var(--ink)',
                      };
                    } else if (selected) {
                      style = {
                        background: 'var(--accent-soft)',
                        borderColor: 'var(--accent)',
                        color: 'var(--ink)',
                      };
                    }
                    return (
                      <button
                        key={optIdx}
                        type="button"
                        onClick={() => {
                          setSubmittedResult(null);
                          setAnswers((prev) => ({ ...prev, [q.id]: optIdx }));
                        }}
                        style={style}
                        className="w-full text-left rounded-lg border px-3.5 py-2.5 text-xs transition"
                      >
                        <span className="font-mono text-[var(--muted)] mr-2.5">
                          {String.fromCharCode(65 + optIdx)}.
                        </span>
                        {opt}
                      </button>
                    );
                  })}
                </div>
              )}

              {q.type === 'short_answer' && (
                <input
                  value={String(chosen ?? '')}
                  onChange={(e) => {
                    setSubmittedResult(null);
                    setAnswers((prev) => ({ ...prev, [q.id]: e.target.value }));
                  }}
                  placeholder="Type your answer..."
                  className="cd-input w-full rounded-lg px-3 py-2 text-xs"
                />
              )}

              {showReveal && q.explanation && (
                <div className="rounded-lg bg-[var(--surface)] border border-[var(--border)] px-3.5 py-2.5 text-xs text-[var(--ink-2)] space-y-1.5">
                  <div>
                    <strong className="text-[var(--ink)]">Why: </strong>
                    {q.explanation}
                  </div>
                  {q.relatedDecisionIds.length > 0 && (
                    <div className="flex flex-wrap gap-1.5 pt-1">
                      {q.relatedDecisionIds.map((d) => (
                        <DecisionChip
                          key={d}
                          id={d}
                          decisions={decisions}
                          onInspect={onInspectDecision}
                        />
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      <div className="flex justify-end pt-3 border-t border-[var(--border)]">
        <button
          disabled={submitting}
          onClick={() => void handleSubmit()}
          className="cd-btn-primary px-4 py-2 rounded-lg text-xs"
        >
          {submitting ? 'Checking...' : 'Check Answers'}
        </button>
      </div>

      {submittedResult && (
        <div className="rounded-xl border border-[var(--accent-border)] bg-[var(--accent-soft)] p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-sm font-semibold text-[var(--ink)]">
              Score: {submittedResult.score} / {submittedResult.total} ({submittedResult.percentage}%)
              {submittedResult.missedIds.length === 0 && (
                <span className="ml-2 text-xs font-medium text-[var(--ok)]">All locked in</span>
              )}
            </div>
            <button
              type="button"
              onClick={handleRetakeAll}
              className="cd-btn-ghost inline-flex items-center gap-1 px-2 py-1 rounded text-[11px]"
            >
              <RotateCcw className="w-3 h-3" /> Retake Full Quiz
            </button>
          </div>

          {submittedResult.missedIds.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-[var(--accent-border)]/60">
              <button
                type="button"
                disabled={coaching}
                onClick={() => void handleCoachMisses()}
                className="cd-btn-primary inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs"
              >
                {coaching ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" /> Coaching...
                  </>
                ) : (
                  <>
                    <Sparkles className="w-3.5 h-3.5" /> Coach Me on Misses
                  </>
                )}
              </button>
              {cheatSheet && (
                <button
                  type="button"
                  onClick={() => onJumpToMedia(cheatSheet.id)}
                  className="cd-btn-secondary inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs"
                >
                  <FileText className="w-3.5 h-3.5" /> Open Cheat Sheet
                </button>
              )}
              {explainerVideo && (
                <button
                  type="button"
                  onClick={() => onJumpToMedia(explainerVideo.id)}
                  className="cd-btn-secondary inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs"
                >
                  <Film className="w-3.5 h-3.5" /> Review Video
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function MediaMasteryLens({
  snapshot,
  initialSelection,
  inSheet = false,
  onRefresh,
  onInspectDecision,
}: MediaMasteryLensProps) {
  const [selected, setSelected] = useState<SelectedItem>(() => {
    if (initialSelection) return initialSelection;
    const firstVideo = snapshot.media.find((m) => m.kind === 'video');
    if (firstVideo) return { kind: 'media', id: firstVideo.id };
    if (snapshot.media[0]) return { kind: 'media', id: snapshot.media[0].id };
    if (snapshot.quizzes[0]) return { kind: 'quiz', id: snapshot.quizzes[0].id };
    return null;
  });

  useEffect(() => {
    if (initialSelection) {
      setSelected(initialSelection);
      setConfirmDelete(false);
      setCurrentTime(0);
    }
  }, [initialSelection?.kind, initialSelection?.id]);
  const [showUpload, setShowUpload] = useState(false);
  const [showAddDoc, setShowAddDoc] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);

  const [upTitle, setUpTitle] = useState('');
  const [upKind, setUpKind] = useState<'video' | 'audio'>('video');
  const [upTranscript, setUpTranscript] = useState('');
  const [upDecisions, setUpDecisions] = useState('');
  const [upFile, setUpFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);

  const [docTitle, setDocTitle] = useState('');
  const [docContent, setDocContent] = useState('');
  const [docDecisions, setDocDecisions] = useState('');

  const videoRef = useRef<HTMLVideoElement | null>(null);

  const qaItems: Annotation[] = useMemo(
    () => (snapshot.annotations ?? []).filter((a) => a.kind === 'question'),
    [snapshot.annotations],
  );

  const staleMediaMap = new Map(
    snapshot.drift.staleArtifacts
      .filter((s) => s.artifactType === 'media')
      .map((s) => [s.artifactId, s]),
  );
  const staleQuizMap = new Map(
    snapshot.drift.staleArtifacts
      .filter((s) => s.artifactType === 'quiz')
      .map((s) => [s.artifactId, s]),
  );

  const activeMedia: MediaArtifact | null =
    selected?.kind === 'media'
      ? snapshot.media.find((m) => m.id === selected.id) ?? null
      : null;
  const activeQuiz: Quiz | null =
    selected?.kind === 'quiz'
      ? snapshot.quizzes.find((q) => q.id === selected.id) ?? null
      : null;
  const activeQa: Annotation | null =
    selected?.kind === 'qa'
      ? qaItems.find((q) => q.id === selected.id) ?? null
      : null;

  const transcriptCues = useMemo(
    () => (activeMedia?.transcript ? parseTranscriptCues(activeMedia.transcript) : []),
    [activeMedia?.transcript],
  );

  const activeCueIndex = useMemo(() => {
    if (transcriptCues.length === 0) return -1;
    let idx = 0;
    for (let i = 0; i < transcriptCues.length; i++) {
      if (currentTime >= transcriptCues[i].timeSec - 0.15) idx = i;
    }
    return idx;
  }, [transcriptCues, currentTime]);

  const activeChapterIndex = useMemo(() => {
    if (!activeMedia || activeMedia.chapters.length === 0) return -1;
    let idx = 0;
    for (let i = 0; i < activeMedia.chapters.length; i++) {
      if (currentTime >= activeMedia.chapters[i].timeSec - 0.15) idx = i;
    }
    return idx;
  }, [activeMedia, currentTime]);

  const seekTo = (sec: number) => {
    if (!videoRef.current) return;
    videoRef.current.currentTime = sec;
    setCurrentTime(sec);
    void videoRef.current.play();
  };

  const handleUpload = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!upFile) return;
    setUploading(true);
    try {
      const form = new FormData();
      form.append('file', upFile);
      form.append('title', upTitle.trim() || upFile.name);
      form.append('kind', upKind);
      if (upTranscript.trim()) form.append('transcript', upTranscript.trim());
      if (upDecisions.trim()) form.append('basedOnDecisions', upDecisions.trim());
      const created = await api.uploadMediaFile(snapshot.config.slug, form);
      setUpTitle('');
      setUpTranscript('');
      setUpDecisions('');
      setUpFile(null);
      setShowUpload(false);
      setSelected({ kind: 'media', id: created.id });
      onRefresh();
    } finally {
      setUploading(false);
    }
  };

  const handleAddDoc = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!docTitle.trim()) return;
    const created = await api.addMediaJson(snapshot.config.slug, {
      title: docTitle.trim(),
      kind: 'doc',
      content: docContent,
      basedOnDecisions: docDecisions
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    });
    setDocTitle('');
    setDocContent('');
    setDocDecisions('');
    setShowAddDoc(false);
    setSelected({ kind: 'media', id: created.id });
    onRefresh();
  };

  return (
    <div className="space-y-4">
      {!inSheet && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="text-lg font-bold tracking-tight text-[var(--ink)]">Reference Material</h1>
          <div className="flex items-center gap-2">
            <button
              onClick={() => setShowAddDoc(true)}
              className="cd-btn-secondary inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs"
            >
              <Plus className="w-3.5 h-3.5" /> Note
            </button>
            <button
              onClick={() => setShowUpload(true)}
              className="cd-btn-primary inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs"
            >
              <Upload className="w-3.5 h-3.5" /> Upload
            </button>
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
        {/* Left Library Rail */}
        <div className="xl:col-span-3 space-y-5">
          <div className="space-y-2">
            <div className="text-[11px] font-mono uppercase tracking-wider text-[var(--muted)] font-semibold px-1 flex items-center gap-1.5">
              <BookOpen className="w-3.5 h-3.5 text-[var(--accent-ink)]" /> Videos &amp; Docs
            </div>
            {snapshot.media.map((m) => {
              const isStale = staleMediaMap.has(m.id);
              const isSelected = selected?.kind === 'media' && selected.id === m.id;
              return (
                <button
                  key={m.id}
                  onClick={() => {
                    setSelected({ kind: 'media', id: m.id });
                    setConfirmDelete(false);
                    setCurrentTime(0);
                  }}
                  className="w-full text-left rounded-xl border p-3 transition"
                  style={{
                    background: isSelected ? 'var(--accent-soft)' : 'var(--surface)',
                    borderColor: isSelected ? 'var(--accent-border)' : 'var(--border)',
                  }}
                >
                  <div className="flex items-center justify-between gap-2 mb-1">
                    <span className="inline-flex items-center gap-1.5 font-mono text-[10px] uppercase tracking-wider text-[var(--ink-2)] font-semibold">
                      {m.kind === 'video' ? (
                        <Film className="w-3 h-3 text-[var(--accent-ink)]" />
                      ) : (
                        <FileText className="w-3 h-3 text-[var(--muted)]" />
                      )}
                      {m.kind}
                    </span>
                    {isStale && (
                      <Tooltip
                        title="Stale Artifact"
                        content="A decision linked to this item was updated or superseded after this artifact was created."
                      >
                        <span className="inline-flex items-center gap-1 text-[10px] font-medium text-[var(--warn)]">
                          <AlertTriangle className="w-3 h-3" /> Stale
                        </span>
                      </Tooltip>
                    )}
                  </div>
                  <div className="text-xs font-semibold text-[var(--ink)] leading-snug">{m.title}</div>
                </button>
              );
            })}
          </div>

          <div className="space-y-2">
            <div className="text-[11px] font-mono uppercase tracking-wider text-[var(--muted)] font-semibold px-1 flex items-center gap-1.5">
              <MessageCircleQuestion className="w-3.5 h-3.5 text-[var(--accent-ink)]" />
              <span>Q&amp;A</span>
              <InfoHint
                title="Saved Q&A Library"
                content="Every time you highlight a term anywhere in ContextDeck and click Ask, your question and the agent's answer are saved here permanently."
              />
            </div>
            {qaItems.length === 0 ? (
              <div className="cd-well rounded-xl p-3 text-[11px] text-[var(--muted)] leading-snug">
                Highlight any term anywhere and click <strong>Ask</strong> to build your Q&amp;A library here.
              </div>
            ) : (
              qaItems.map((qa) => {
                const isSelected = selected?.kind === 'qa' && selected.id === qa.id;
                return (
                  <button
                    key={qa.id}
                    onClick={() => {
                      setSelected({ kind: 'qa', id: qa.id });
                      setConfirmDelete(false);
                    }}
                    className="w-full text-left rounded-xl border p-3 transition"
                    style={{
                      background: isSelected ? 'var(--accent-soft)' : 'var(--surface)',
                      borderColor: isSelected ? 'var(--accent-border)' : 'var(--border)',
                    }}
                  >
                    <div className="flex items-center justify-between gap-2 mb-1">
                      <span className="font-mono text-[10px] text-[var(--accent-ink)] truncate">
                        {qa.selectedText
                          ? `"${qa.selectedText.slice(0, 26)}"`
                          : formatRegionLabel(qa.regionLabel, qa.lens)}
                      </span>
                      {qa.status === 'running' && (
                        <Loader2 className="w-3 h-3 animate-spin text-[var(--accent-ink)] shrink-0" />
                      )}
                    </div>
                    <div className="text-xs font-semibold text-[var(--ink)] line-clamp-2 leading-snug">
                      {qa.prompt}
                    </div>
                  </button>
                );
              })
            )}
          </div>

          <div className="space-y-2">
            <div className="text-[11px] font-mono uppercase tracking-wider text-[var(--muted)] font-semibold px-1 flex items-center gap-1.5">
              <HelpCircle className="w-3.5 h-3.5 text-[var(--accent-ink)]" /> Mastery Quizzes
            </div>
            {snapshot.quizzes.map((q) => {
              const latest = q.attempts[q.attempts.length - 1];
              const isStale = staleQuizMap.has(q.id);
              const isSelected = selected?.kind === 'quiz' && selected.id === q.id;
              return (
                <button
                  key={q.id}
                  onClick={() => {
                    setSelected({ kind: 'quiz', id: q.id });
                    setConfirmDelete(false);
                  }}
                  className="w-full text-left rounded-xl border p-3 transition"
                  style={{
                    background: isSelected ? 'var(--accent-soft)' : 'var(--surface)',
                    borderColor: isSelected ? 'var(--accent-border)' : 'var(--border)',
                  }}
                >
                  <div className="flex items-center justify-between gap-2 mb-1">
                    <span className="font-mono text-[10px] uppercase tracking-wider text-[var(--ink-2)] font-semibold">
                      quiz · {q.questions.length} Qs
                    </span>
                    {latest && (
                      <span className="text-[11px] font-mono font-semibold text-[var(--ok)]">
                        {latest.percentage}%
                      </span>
                    )}
                  </div>
                  <div className="text-xs font-semibold text-[var(--ink)] leading-snug">{q.title}</div>
                  {isStale && (
                    <div className="mt-1 inline-flex items-center gap-1 text-[10px] text-[var(--warn)]">
                      <AlertTriangle className="w-3 h-3" /> Decision changed
                    </div>
                  )}
                </button>
              );
            })}
          </div>
        </div>

        {/* Right Detail / Player / Runner */}
        <div className="cd-card xl:col-span-9 rounded-xl p-6 min-h-[580px]">
          {activeQa ? (
            <div className="space-y-5" data-cd-region="media-qa-detail">
              <div className="flex items-start justify-between gap-3 border-b border-[var(--border)] pb-4">
                <div className="space-y-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="inline-flex items-center gap-1 font-mono text-[11px] uppercase tracking-wider text-[var(--accent-ink)] font-semibold">
                      Saved Q&amp;A
                    </span>
                    <span className="inline-flex items-center gap-1 text-xs text-[var(--muted)]">
                      <MapPin className="w-3 h-3" /> From {formatRegionLabel(activeQa.regionLabel, activeQa.lens)}
                    </span>
                  </div>
                  <h3 className="text-base font-semibold text-[var(--ink)]">{activeQa.prompt}</h3>
                </div>
                <button
                  onClick={async () => {
                    await api.deleteAnnotation(snapshot.config.slug, activeQa.id);
                    setSelected(null);
                    onRefresh();
                  }}
                  className="cd-btn-ghost p-1.5 rounded-lg hover:text-[var(--danger)]"
                  title="Delete Q&A"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>

              {/* Familiar 2-Sided Chat Layout */}
              <div className="space-y-4">
                {/* RIGHT SIDE: User Question */}
                <div className="flex justify-end items-end gap-2.5">
                  <div className="max-w-[82%] space-y-1 flex flex-col items-end">
                    <span className="text-[10px] font-mono text-[var(--muted)] px-1">
                      You · {new Date(activeQa.createdAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}
                    </span>
                    <div
                      className="rounded-2xl rounded-br-sm px-4 py-3 space-y-2 border"
                      style={{
                        background: 'var(--accent-soft)',
                        borderColor: 'var(--accent-border)',
                      }}
                    >
                      {activeQa.selectedText && (
                        <div className="text-xs text-[var(--accent-ink)] border-l-2 border-[var(--accent)] pl-2.5 italic">
                          &ldquo;{activeQa.selectedText}&rdquo;
                        </div>
                      )}
                      <div className="text-sm font-medium text-[var(--ink)] leading-relaxed">
                        {activeQa.prompt}
                      </div>
                    </div>
                  </div>
                  <div className="w-7 h-7 rounded-full bg-[var(--accent)] text-[var(--accent-fg)] flex items-center justify-center shrink-0 mb-0.5">
                    <User className="w-4 h-4" />
                  </div>
                </div>

                {/* LEFT SIDE: Agent Reply */}
                <div className="flex justify-start items-end gap-2.5">
                  <div className="w-7 h-7 rounded-full border border-[var(--border-strong)] bg-[var(--surface-2)] text-[var(--accent-ink)] flex items-center justify-center shrink-0 mb-0.5">
                    <Bot className="w-4 h-4" />
                  </div>
                  <div className="max-w-[86%] flex-1 space-y-1.5">
                    <div className="flex items-center gap-2 px-1">
                      <HarnessBadge harness={activeQa.runnerHarness} />
                      {activeQa.updatedAt && (
                        <span className="text-[10px] font-mono text-[var(--muted)]">
                          {new Date(activeQa.updatedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}
                        </span>
                      )}
                    </div>
                    {activeQa.status === 'running' ? (
                      <div className="rounded-2xl rounded-bl-sm border border-[var(--border)] bg-[var(--surface-2)] p-4 flex items-center gap-2.5 text-xs text-[var(--accent-ink)]">
                        <Loader2 className="w-4 h-4 animate-spin" />
                        Waiting for {activeQa.runnerHarness} to answer...
                      </div>
                    ) : activeQa.response ? (
                      <div className="rounded-2xl rounded-bl-sm border border-[var(--border)] bg-[var(--surface-2)] p-4">
                        <MarkdownView content={activeQa.response} />
                      </div>
                    ) : (
                      <div className="rounded-2xl rounded-bl-sm border border-[var(--danger-border)] bg-[var(--danger-soft)] p-4 text-xs text-[var(--danger)]">
                        {activeQa.error || 'No answer recorded yet.'}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </div>
          ) : activeQuiz ? (
            <QuizRunner
              key={activeQuiz.id}
              slug={snapshot.config.slug}
              quiz={activeQuiz}
              decisions={snapshot.decisions}
              media={snapshot.media}
              onSubmitted={onRefresh}
              onInspectDecision={onInspectDecision}
              onJumpToMedia={(mediaId) => setSelected({ kind: 'media', id: mediaId })}
              onJumpToQa={(qaId) => setSelected({ kind: 'qa', id: qaId })}
            />
          ) : activeMedia ? (
            <div className="space-y-5">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-mono text-[11px] uppercase tracking-wider text-[var(--accent-ink)] font-semibold">
                      {activeMedia.kind}
                    </span>
                    {activeMedia.basedOnDecisions.map((d) => (
                      <DecisionChip
                        key={d}
                        id={d}
                        decisions={snapshot.decisions}
                        onInspect={onInspectDecision}
                      />
                    ))}
                  </div>
                  <h3 className="text-base font-semibold text-[var(--ink)] mt-1">
                    {activeMedia.title}
                  </h3>
                </div>

                {confirmDelete ? (
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      onClick={async () => {
                        await api.deleteMedia(snapshot.config.slug, activeMedia.id);
                        setSelected(null);
                        setConfirmDelete(false);
                        onRefresh();
                      }}
                      className="px-2.5 py-1 rounded text-xs font-semibold bg-[var(--danger-soft)] border border-[var(--danger-border)] text-[var(--danger)]"
                    >
                      Delete
                    </button>
                    <button
                      onClick={() => setConfirmDelete(false)}
                      className="cd-btn-ghost px-2 py-1 rounded text-xs"
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button
                    onClick={() => setConfirmDelete(true)}
                    className="cd-btn-ghost p-1.5 rounded-lg hover:text-[var(--danger)]"
                    title="Delete artifact"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                )}
              </div>

              {staleMediaMap.has(activeMedia.id) && (
                <div className="rounded-lg border border-[var(--warn-border)] bg-[var(--warn-soft)] px-4 py-3 flex flex-wrap items-center justify-between gap-3">
                  <div className="space-y-0.5">
                    <div className="text-xs font-semibold text-[var(--warn)] flex items-center gap-1.5">
                      <AlertTriangle className="w-3.5 h-3.5" />
                      Reference artifact predates a newer decision
                    </div>
                    <div className="text-[11px] text-[var(--ink-2)]">
                      {staleMediaMap.get(activeMedia.id)!.reasons.join(' · ')}
                    </div>
                  </div>
                  <button
                    onClick={async () => {
                      await api.refreshArtifact(snapshot.config.slug, 'media', activeMedia.id);
                      onRefresh();
                    }}
                    className="cd-btn-secondary inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs text-[var(--ok)]"
                  >
                    <RefreshCw className="w-3.5 h-3.5" /> Mark Aligned
                  </button>
                </div>
              )}

              {activeMedia.kind === 'video' && (
                <div className="space-y-4">
                  {/* Video + Vertical Stacked Chapters Sidebar */}
                  <div
                    className={`grid gap-4 ${
                      activeMedia.chapters.length > 0 ? 'grid-cols-1 lg:grid-cols-12' : 'grid-cols-1'
                    }`}
                  >
                    <div
                      className={activeMedia.chapters.length > 0 ? 'lg:col-span-8' : ''}
                      data-cd-region="media-video-player"
                    >
                      {activeMedia.filePath || activeMedia.externalUrl ? (
                        <video
                          ref={videoRef}
                          controls
                          onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
                          className="w-full rounded-xl border border-[var(--border)] bg-black max-h-[420px]"
                          src={
                            activeMedia.filePath
                              ? `/api/boards/${encodeURIComponent(snapshot.config.slug)}/media/${encodeURIComponent(activeMedia.id)}/file`
                              : activeMedia.externalUrl
                          }
                        />
                      ) : (
                        <div className="cd-well rounded-xl border-dashed p-8 text-center space-y-2">
                          <Film className="w-8 h-8 text-[var(--muted)] mx-auto" />
                          <div className="text-xs text-[var(--ink)] font-medium">
                            No video file attached yet
                          </div>
                        </div>
                      )}
                    </div>

                    {activeMedia.chapters.length > 0 && (
                      <div
                        className="lg:col-span-4 cd-well rounded-xl p-3 flex flex-col max-h-[420px]"
                        data-cd-region="media-chapters"
                      >
                        <div className="text-[10px] font-mono uppercase tracking-wider text-[var(--muted)] font-semibold px-2 pb-2 border-b border-[var(--border)]">
                          Chapters
                        </div>
                        <div className="flex-1 overflow-y-auto pt-2 space-y-1">
                          {activeMedia.chapters.map((ch, idx) => {
                            const isPlayingChapter = idx === activeChapterIndex;
                            return (
                              <button
                                key={idx}
                                onClick={() => seekTo(ch.timeSec)}
                                className="w-full text-left flex items-center gap-2.5 px-2.5 py-2 rounded-lg border text-xs transition"
                                style={{
                                  background: isPlayingChapter ? 'var(--accent-soft)' : 'transparent',
                                  borderColor: isPlayingChapter ? 'var(--accent-border)' : 'transparent',
                                  color: isPlayingChapter ? 'var(--ink)' : 'var(--ink-2)',
                                  fontWeight: isPlayingChapter ? 600 : 500,
                                }}
                              >
                                <span className="font-mono text-[11px] font-semibold text-[var(--accent-ink)] shrink-0 w-9">
                                  {formatTime(ch.timeSec)}
                                </span>
                                <span className="truncate">{ch.title}</span>
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>

                  {activeMedia.transcript && (
                    <div className="cd-well rounded-xl p-4 space-y-2.5" data-cd-region="media-transcript">
                      <div className="flex items-center justify-between">
                        <span className="text-[11px] font-mono uppercase tracking-wider text-[var(--muted)] font-semibold">
                          Interactive Transcript
                        </span>
                        {transcriptCues.length > 0 && (
                          <span className="font-mono text-[10px] text-[var(--muted)]">
                            Click any line to seek
                          </span>
                        )}
                      </div>

                      {transcriptCues.length > 0 ? (
                        <div className="space-y-1.5 max-h-64 overflow-y-auto pr-1">
                          {transcriptCues.map((cue, idx) => {
                            const isCurrent = idx === activeCueIndex;
                            return (
                              <button
                                key={idx}
                                type="button"
                                onClick={() => seekTo(cue.timeSec)}
                                className="w-full text-left rounded-lg px-3 py-2 flex items-start gap-3 transition border"
                                style={{
                                  background: isCurrent ? 'var(--surface)' : 'transparent',
                                  borderColor: isCurrent ? 'var(--accent-border)' : 'transparent',
                                }}
                              >
                                <span className="font-mono text-[11px] font-semibold text-[var(--accent-ink)] shrink-0 mt-0.5">
                                  {formatTime(cue.timeSec)}
                                </span>
                                <div className="min-w-0">
                                  {cue.label && (
                                    <div className="text-[11px] font-semibold text-[var(--ink)]">
                                      {cue.label}
                                    </div>
                                  )}
                                  <div className="text-xs text-[var(--ink-2)] leading-relaxed">
                                    {cue.text}
                                  </div>
                                </div>
                              </button>
                            );
                          })}
                        </div>
                      ) : (
                        <p className="text-xs text-[var(--ink-2)] leading-relaxed whitespace-pre-wrap">
                          {activeMedia.transcript}
                        </p>
                      )}
                    </div>
                  )}
                </div>
              )}

              {activeMedia.kind === 'audio' && activeMedia.filePath && (
                <audio
                  controls
                  className="w-full"
                  src={`/api/boards/${encodeURIComponent(snapshot.config.slug)}/media/${encodeURIComponent(activeMedia.id)}/file`}
                />
              )}

              {activeMedia.kind === 'doc' && (
                <div className="cd-well rounded-xl p-5" data-cd-region={`media-doc-${activeMedia.id}`}>
                  <MarkdownView content={activeMedia.content || ''} />
                </div>
              )}

              {(activeMedia.kind === 'json' || activeMedia.kind === 'custom') && (
                <pre className="cd-well rounded-xl p-4 text-xs font-mono text-[var(--ink)] overflow-auto">
                  {activeMedia.content || JSON.stringify(activeMedia.metadata, null, 2)}
                </pre>
              )}

              {activeMedia.kind === 'html' && activeMedia.content && (
                <iframe
                  sandbox="allow-scripts"
                  title={activeMedia.title}
                  srcDoc={activeMedia.content}
                  className="w-full h-[420px] rounded-xl border border-[var(--border)] bg-white"
                />
              )}

              {activeMedia.kind === 'link' && activeMedia.externalUrl && (
                <a
                  href={activeMedia.externalUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex text-sm text-[var(--accent-ink)] underline"
                >
                  {activeMedia.externalUrl}
                </a>
              )}
            </div>
          ) : (
            <div className="py-16 text-center text-xs text-[var(--muted)]">
              Select a video, reference doc, Q&amp;A, or quiz from the left column.
            </div>
          )}
        </div>
      </div>

      {showUpload && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <form
            onSubmit={handleUpload}
            className="cd-card w-full max-w-md rounded-xl p-5 space-y-4"
            style={{ boxShadow: 'var(--shadow-modal)' }}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-[var(--ink)]">Upload Media Artifact</h3>
              <button type="button" onClick={() => setShowUpload(false)} className="cd-btn-ghost p-1 rounded">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="space-y-3">
              <div>
                <label className="block text-xs font-medium text-[var(--ink-2)] mb-1">
                  Media File (.mp4, .webm, .mp3, .wav)
                </label>
                <input
                  required
                  type="file"
                  accept="video/*,audio/*"
                  onChange={(e) => setUpFile(e.target.files?.[0] ?? null)}
                  className="w-full text-xs text-[var(--ink-2)]"
                />
              </div>
              <div className="grid grid-cols-3 gap-2">
                <div className="col-span-2">
                  <label className="block text-xs font-medium text-[var(--ink-2)] mb-1">Title</label>
                  <input
                    value={upTitle}
                    onChange={(e) => setUpTitle(e.target.value)}
                    placeholder="Explainer title"
                    className="cd-input w-full rounded-lg px-3 py-2 text-xs"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-[var(--ink-2)] mb-1">Type</label>
                  <select
                    value={upKind}
                    onChange={(e) => setUpKind(e.target.value as 'video' | 'audio')}
                    className="cd-input w-full rounded-lg px-2 py-2 text-xs"
                  >
                    <option value="video">video</option>
                    <option value="audio">audio</option>
                  </select>
                </div>
              </div>
              <div>
                <label className="block text-xs font-medium text-[var(--ink-2)] mb-1">Transcript (optional)</label>
                <textarea
                  rows={3}
                  value={upTranscript}
                  onChange={(e) => setUpTranscript(e.target.value)}
                  className="cd-input w-full rounded-lg px-3 py-2 text-xs"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-[var(--ink-2)] mb-1">
                  Based on Decision IDs (optional)
                </label>
                <input
                  value={upDecisions}
                  onChange={(e) => setUpDecisions(e.target.value)}
                  placeholder="dec_001, dec_004"
                  className="cd-input w-full rounded-lg px-3 py-2 text-xs"
                />
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setShowUpload(false)} className="cd-btn-ghost px-3 py-1.5 rounded-lg text-xs">
                Cancel
              </button>
              <button
                disabled={uploading || !upFile}
                type="submit"
                className="cd-btn-primary px-4 py-1.5 rounded-lg text-xs disabled:opacity-50"
              >
                {uploading ? 'Uploading...' : 'Upload'}
              </button>
            </div>
          </form>
        </div>
      )}

      {showAddDoc && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <form
            onSubmit={handleAddDoc}
            className="cd-card w-full max-w-lg rounded-xl p-5 space-y-4"
            style={{ boxShadow: 'var(--shadow-modal)' }}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-[var(--ink)]">Add Reference Note</h3>
              <button type="button" onClick={() => setShowAddDoc(false)} className="cd-btn-ghost p-1 rounded">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="space-y-3">
              <div>
                <label className="block text-xs font-medium text-[var(--ink-2)] mb-1">Title</label>
                <input
                  required
                  value={docTitle}
                  onChange={(e) => setDocTitle(e.target.value)}
                  className="cd-input w-full rounded-lg px-3 py-2 text-xs"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-[var(--ink-2)] mb-1">Content (Markdown)</label>
                <textarea
                  rows={8}
                  value={docContent}
                  onChange={(e) => setDocContent(e.target.value)}
                  className="cd-input w-full rounded-lg p-3 font-mono text-xs"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-[var(--ink-2)] mb-1">
                  Based on Decision IDs (optional)
                </label>
                <input
                  value={docDecisions}
                  onChange={(e) => setDocDecisions(e.target.value)}
                  placeholder="dec_001, dec_002"
                  className="cd-input w-full rounded-lg px-3 py-2 text-xs"
                />
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setShowAddDoc(false)} className="cd-btn-ghost px-3 py-1.5 rounded-lg text-xs">
                Cancel
              </button>
              <button type="submit" className="cd-btn-primary px-4 py-1.5 rounded-lg text-xs">
                Save Note
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
