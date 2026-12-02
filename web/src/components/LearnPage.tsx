import React, { useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowUpRight,
  BookOpen,
  CheckCircle2,
  Clapperboard,
  Code2,
  Film,
  Lightbulb,
  Loader2,
  Play,
  RefreshCw,
  ShieldAlert,
  Sparkles,
} from 'lucide-react';
import type { BoardDossier } from '../../../src/schema';
import type { Capabilities } from '../api';

interface LearnPageProps {
  dossier: BoardDossier;
  depth: 1 | 2 | 3;
  capabilities: Capabilities | null;
  onAnswerMastery: (checkId: string, selectedIndex: number) => Promise<void>;
  onRenderVideo: () => Promise<void>;
  onInspectNodeOnPage1: (nodeId: string) => void;
}

const CATEGORY_LABEL: Record<string, string> = {
  'failure-mode': 'Failure Mode',
  tradeoff: 'Architectural Tradeoff',
  'data-flow': 'Data Flow',
  'recent-change': 'Recent Shift',
};

function formatTime(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function LearnPage({
  dossier,
  depth,
  capabilities,
  onAnswerMastery,
  onRenderVideo,
  onInspectNodeOnPage1,
}: LearnPageProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [videoTime, setVideoTime] = useState(0);
  const [activeModelIdx, setActiveModelIdx] = useState(0);
  const [openHints, setOpenHints] = useState<Record<string, boolean>>({});
  const [submittingCheckId, setSubmittingCheckId] = useState<string | null>(null);
  const [renderingTrigger, setRenderingTrigger] = useState(false);

  const video = dossier.learning.explainerVideo;
  const videoAvailable = Boolean(capabilities?.videoPlugin.available);
  const isRendering = video?.status === 'rendering' || renderingTrigger;

  const activeChapter = useMemo(() => {
    if (!video?.chapters?.length) return null;
    return (
      video.chapters.find((c) => videoTime >= c.startSec && videoTime < c.endSec) ??
      video.chapters[0] ??
      null
    );
  }, [video?.chapters, videoTime]);

  const jumpChapter = (startSec: number) => {
    const el = videoRef.current;
    if (!el) return;
    el.currentTime = startSec;
    void el.play().catch(() => {});
  };

  const models = dossier.learning.mentalModels;
  const activeModel = models[activeModelIdx] ?? models[0] ?? null;

  const checks = dossier.learning.masteryChecks;
  const progress = dossier.learning.masteryProgress;
  const masteredCount = checks.filter((c) => progress[c.id]?.status === 'nailed').length;

  const handleTriggerVideo = async () => {
    setRenderingTrigger(true);
    try {
      await onRenderVideo();
    } finally {
      window.setTimeout(() => setRenderingTrigger(false), 1500);
    }
  };

  return (
    <div className="space-y-6 pb-12">
      {/* Section 1: Narrated Motion-Graphics Architecture Explainer (Local Kokoro Plugin) */}
      {(video?.status === 'ready' || videoAvailable) && (
        <section className="card-surface overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border)] px-5 py-3.5">
            <div className="flex items-center gap-2.5">
              <Clapperboard className="h-4 w-4 text-[var(--accent)]" />
              <div>
                <h2 className="text-[0.95rem] font-semibold tracking-tight text-[var(--ink)]">
                  Narrated Architecture Explainer
                </h2>
                <p className="text-xs text-[var(--ink-secondary)]">
                  Auto-generated 1080p motion graphics + local Kokoro ONNX voice directly from this board&apos;s live dossier.
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2">
              {video?.revisionAtRender && video.revisionAtRender < dossier.revision && (
                <span className="rounded-md bg-[var(--amber-soft)] border border-[var(--amber-border)] px-2 py-0.5 font-mono-ui text-xs text-[var(--amber)]">
                  Rendered at rev {video.revisionAtRender} (board is rev {dossier.revision})
                </span>
              )}
              {videoAvailable && (
                <button
                  type="button"
                  disabled={isRendering}
                  onClick={() => void handleTriggerVideo()}
                  className="btn-secondary flex items-center gap-1.5 px-3 py-1.5 text-xs cursor-pointer disabled:opacity-60"
                >
                  {isRendering ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <RefreshCw className="h-3.5 w-3.5" />
                  )}
                  {video?.status === 'ready' ? 'Re-render from rev ' + dossier.revision : 'Generate 1080p Explainer'}
                </button>
              )}
            </div>
          </div>

          {video?.status === 'ready' && video.fileName ? (
            <div className="grid grid-cols-1 lg:grid-cols-12">
              <div className="lg:col-span-8 bg-[#0b0e12] flex flex-col">
                <video
                  ref={videoRef}
                  controls
                  preload="metadata"
                  poster={`/media/${encodeURIComponent(dossier.slug)}/${encodeURIComponent(video.fileName.replace(/\.mp4$/, '-poster.png'))}`}
                  onTimeUpdate={(e) => setVideoTime(e.currentTarget.currentTime)}
                  src={`/media/${encodeURIComponent(dossier.slug)}/${encodeURIComponent(video.fileName)}`}
                  className="w-full aspect-video bg-[#0b0e12]"
                />
                {activeChapter && (
                  <div className="border-t border-[#222833] bg-[#12161d] px-4 py-2.5 text-xs text-[#d6dde8]">
                    <span className="font-mono-ui text-[#6ed8c7] font-semibold mr-2">
                      [{formatTime(activeChapter.startSec)} · {activeChapter.label}]
                    </span>
                    {activeChapter.narration}
                  </div>
                )}
              </div>

              <div className="lg:col-span-4 p-4 border-t lg:border-t-0 lg:border-l border-[var(--border)] bg-[var(--surface)] flex flex-col justify-between gap-3">
                <div>
                  <div className="flex items-center justify-between mb-2">
                    <span className="font-mono-ui text-[0.7rem] uppercase tracking-wider text-[var(--ink-muted)] font-semibold">
                      Synced Chapters ({video.chapters.length})
                    </span>
                    {video.durationSec && (
                      <span className="font-mono-ui text-xs text-[var(--ink-muted)]">
                        {formatTime(video.durationSec)} · 1080p Narrated
                      </span>
                    )}
                  </div>
                  <div className="space-y-1.5">
                    {video.chapters.map((ch, idx) => {
                      const active = activeChapter?.id === ch.id;
                      return (
                        <button
                          key={ch.id}
                          type="button"
                          onClick={() => jumpChapter(ch.startSec)}
                          className={`w-full text-left flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs transition-colors cursor-pointer ${
                            active
                              ? 'bg-[var(--accent-soft)] border-[var(--accent-border)] text-[var(--accent)] font-semibold'
                              : 'bg-[var(--surface-subtle)] border-transparent text-[var(--ink)] hover:border-[var(--border-strong)]'
                          }`}
                        >
                          <span className="flex items-center gap-2 min-w-0">
                            <Play className="h-3 w-3 shrink-0" />
                            <span className="truncate">
                              {idx + 1}. {ch.label}
                            </span>
                          </span>
                          <span className="font-mono-ui text-[0.7rem] shrink-0 opacity-80">
                            {formatTime(ch.startSec)}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            </div>
          ) : (
            <div className="p-6 flex flex-wrap items-center justify-between gap-4 bg-[var(--surface-subtle)]/50">
              <div className="flex items-start gap-3">
                <Film className="h-5 w-5 text-[var(--accent)] mt-0.5 shrink-0" />
                <div>
                  <div className="text-sm font-semibold text-[var(--ink)]">
                    {isRendering
                      ? 'Rendering narrated 1080p motion-graphics explainer via Kokoro ONNX + Chrome CDP...'
                      : 'Ready to synthesize a 45-second narrated architecture video'}
                  </div>
                  <p className="mt-0.5 text-xs text-[var(--ink-secondary)]">
                    Generates frame-accurate narration + synced chapters from this project&apos;s live architecture, data flow, and decisions.
                  </p>
                </div>
              </div>
              {!isRendering && (
                <button
                  type="button"
                  onClick={() => void handleTriggerVideo()}
                  className="btn-primary flex items-center gap-1.5 px-4 py-2 text-xs cursor-pointer"
                >
                  <Sparkles className="h-3.5 w-3.5" />
                  Generate Explainer Video
                </button>
              )}
            </div>
          )}
        </section>
      )}

      {/* Section 2: Core Mental Models & Annotated Real Code Traces */}
      <section className="card-surface overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border)] px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <BookOpen className="h-4 w-4 text-[var(--accent)]" />
            <div>
              <h2 className="text-[0.95rem] font-semibold tracking-tight text-[var(--ink)]">
                Core Mental Models &amp; Code Traces
              </h2>
              <p className="text-xs text-[var(--ink-secondary)]">
                The non-obvious architectural principles that unlock deep understanding of this codebase.
              </p>
            </div>
          </div>

          {/* Model Selector Tabs (hidden at Depth 3 where all models render expanded) */}
          {depth < 3 && (
            <div className="flex flex-wrap gap-1.5">
              {models.map((m, idx) => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => setActiveModelIdx(idx)}
                  className={`px-3 py-1 rounded-md text-xs font-medium border transition-colors cursor-pointer ${
                    idx === activeModelIdx
                      ? 'bg-[var(--accent-soft)] text-[var(--accent)] border-[var(--accent-border)]'
                      : 'bg-[var(--surface)] text-[var(--ink-secondary)] border-[var(--border)] hover:bg-[var(--surface-subtle)]'
                  }`}
                >
                  {idx + 1}. {m.title}
                </button>
              ))}
            </div>
          )}
        </div>

        {(depth === 3 ? models : activeModel ? [activeModel] : []).map((model) => (
          <div key={model.id} className="p-6 space-y-5 border-b last:border-b-0 border-[var(--border)]">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div className="space-y-1.5 max-w-3xl">
                <h3 className="text-xl font-bold tracking-tight text-[var(--ink)]">{model.title}</h3>
                <p className="text-sm font-medium text-[var(--accent)]">{model.tagline}</p>
                {depth >= 2 && (
                  <p className="text-sm leading-relaxed text-[var(--ink-secondary)] pt-1">
                    {model.explanation}
                  </p>
                )}
              </div>
              {model.relatedNodeIds.length > 0 && (
                <div className="flex flex-wrap gap-1.5 shrink-0">
                  {model.relatedNodeIds.map((nid) => {
                    const node = dossier.architecture.nodes.find((n) => n.id === nid);
                    if (!node) return null;
                    return (
                      <button
                        key={nid}
                        type="button"
                        onClick={() => onInspectNodeOnPage1(nid)}
                        className="btn-secondary flex items-center gap-1 px-2.5 py-1.5 text-xs cursor-pointer"
                      >
                        Inspect {node.label}
                        <ArrowUpRight className="h-3.5 w-3.5" />
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {depth >= 2 && (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {model.analogy && (
                  <div className="card-subtle p-4 space-y-1">
                    <div className="flex items-center gap-1.5 font-mono-ui text-[0.68rem] font-semibold uppercase tracking-wider text-[var(--accent)]">
                      <Lightbulb className="h-3.5 w-3.5" />
                      Mental Hook
                    </div>
                    <p className="text-sm text-[var(--ink)] leading-relaxed">{model.analogy}</p>
                  </div>
                )}
                <div className="rounded-xl bg-[var(--amber-soft)] border border-[var(--amber-border)] p-4 space-y-1">
                  <div className="flex items-center gap-1.5 font-mono-ui text-[0.68rem] font-semibold uppercase tracking-wider text-[var(--amber)]">
                    <ShieldAlert className="h-3.5 w-3.5" />
                    Common Misconception
                  </div>
                  <p className="text-sm text-[var(--ink)] leading-relaxed">{model.commonMisconception}</p>
                </div>
              </div>
            )}

            {/* Annotated Real Code Traces */}
            {depth >= 2 && model.codeTraces.length > 0 && (
              <div className="space-y-3">
                <div className="flex items-center gap-1.5 font-mono-ui text-[0.7rem] font-semibold uppercase tracking-wider text-[var(--ink-muted)]">
                  <Code2 className="h-3.5 w-3.5" />
                  Annotated Code Trace
                </div>
                <div className={`grid grid-cols-1 ${model.codeTraces.length > 1 ? 'lg:grid-cols-2' : ''} gap-4`}>
                  {model.codeTraces.map((trace, i) => (
                    <div key={i} className="rounded-xl border border-[var(--border-strong)] overflow-hidden flex flex-col">
                      <div className="flex items-center justify-between bg-[var(--surface-subtle)] px-3.5 py-2 border-b border-[var(--border)]">
                        <span className="font-mono-ui text-xs font-medium text-[var(--ink)]">{trace.file}</span>
                        {trace.lines && (
                          <span className="font-mono-ui text-[0.68rem] text-[var(--ink-muted)]">{trace.lines}</span>
                        )}
                      </div>
                      <pre className="bg-[var(--code-bg)] text-[var(--code-ink)] p-4 font-mono-ui text-xs leading-relaxed whitespace-pre-wrap break-words overflow-x-auto flex-1">
                        {trace.snippet}
                      </pre>
                      <div className="bg-[var(--surface)] px-4 py-3 border-t border-[var(--border)] text-xs leading-relaxed text-[var(--ink-secondary)]">
                        {trace.annotation}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        ))}
      </section>

      {/* Section 3: Socratic Conceptual Mastery Check */}
      <section className="card-surface overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[var(--border)] px-5 py-4">
          <div>
            <h2 className="text-[0.95rem] font-semibold tracking-tight text-[var(--ink)]">
              Socratic Mastery Check
            </h2>
            <p className="text-xs text-[var(--ink-secondary)]">
              Stress-test your real understanding of failure modes, tradeoffs, and data flow.
            </p>
          </div>
          <div className="flex items-center gap-3">
            <div className="w-36 h-2 rounded-full bg-[var(--surface-subtle)] overflow-hidden border border-[var(--border)]">
              <div
                className="h-full bg-[var(--accent)] transition-all duration-300"
                style={{ width: `${checks.length ? (masteredCount / checks.length) * 100 : 0}%` }}
              />
            </div>
            <span className="font-mono-ui text-xs font-semibold text-[var(--ink)]">
              {masteredCount} / {checks.length} Mastered
            </span>
          </div>
        </div>

        <div className="divide-y divide-[var(--border)]">
          {checks.map((check, qIdx) => {
            const state = progress[check.id];
            const answered = state && state.lastSelectedIndex !== undefined;
            const isNailed = state?.status === 'nailed';
            const hintOpen = Boolean(openHints[check.id]);

            return (
              <div key={check.id} className="p-5 space-y-3.5">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono-ui text-xs font-semibold text-[var(--ink-muted)]">
                      Q{qIdx + 1}
                    </span>
                    <span className="rounded-md bg-[var(--surface-subtle)] border border-[var(--border)] px-2 py-0.5 font-mono-ui text-[0.68rem] text-[var(--ink-secondary)]">
                      {CATEGORY_LABEL[check.category] ?? check.category}
                    </span>
                    {isNailed && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-[var(--green-soft)] border border-[var(--green-border)] px-2 py-0.5 text-xs font-medium text-[var(--green)]">
                        <CheckCircle2 className="h-3 w-3" />
                        Nailed
                      </span>
                    )}
                    {state?.status === 'revisit' && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-[var(--amber-soft)] border border-[var(--amber-border)] px-2 py-0.5 text-xs font-medium text-[var(--amber)]">
                        <AlertCircle className="h-3 w-3" />
                        Revisit
                      </span>
                    )}
                  </div>

                  {!answered && (
                    <button
                      type="button"
                      onClick={() => setOpenHints((prev) => ({ ...prev, [check.id]: !prev[check.id] }))}
                      className="btn-secondary px-2.5 py-1 text-xs cursor-pointer"
                    >
                      {hintOpen ? 'Hide Socratic hint' : 'Need a hint?'}
                    </button>
                  )}
                </div>

                <p className="text-[0.95rem] font-semibold text-[var(--ink)] leading-snug">{check.prompt}</p>

                {hintOpen && !answered && (
                  <div className="rounded-lg bg-[var(--accent-soft)] border border-[var(--accent-border)] px-3.5 py-2 text-xs text-[var(--ink)]">
                    <span className="font-semibold text-[var(--accent)] mr-1.5">Hint:</span>
                    {check.contextHint}
                  </div>
                )}

                <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                  {check.options.map((opt, optIdx) => {
                    const isPicked = state?.lastSelectedIndex === optIdx;
                    const isCorrectOpt = optIdx === check.correctIndex;
                    let cls =
                      'bg-[var(--surface)] border-[var(--border)] text-[var(--ink)] hover:border-[var(--border-strong)] hover:bg-[var(--surface-subtle)]';
                    if (answered) {
                      if (isCorrectOpt) {
                        cls = 'bg-[var(--green-soft)] border-[var(--green-border)] text-[var(--green)] font-medium';
                      } else if (isPicked) {
                        cls = 'bg-[var(--red-soft)] border-[var(--red-border)] text-[var(--red)]';
                      } else {
                        cls = 'bg-[var(--surface)] border-[var(--border)] text-[var(--ink-muted)] opacity-65';
                      }
                    }

                    return (
                      <button
                        key={optIdx}
                        type="button"
                        disabled={submittingCheckId === check.id}
                        onClick={async () => {
                          setSubmittingCheckId(check.id);
                          try {
                            await onAnswerMastery(check.id, optIdx);
                          } finally {
                            setSubmittingCheckId(null);
                          }
                        }}
                        className={`text-left rounded-lg border px-3.5 py-2.5 text-sm transition-colors cursor-pointer ${cls}`}
                      >
                        <span className="font-mono-ui text-xs mr-2 opacity-70">
                          {String.fromCharCode(65 + optIdx)}.
                        </span>
                        {opt}
                      </button>
                    );
                  })}
                </div>

                {answered && (
                  <div className="rounded-lg bg-[var(--surface-subtle)] border border-[var(--border)] p-3.5 space-y-2">
                    <div className="text-sm leading-relaxed text-[var(--ink)]">
                      <span className="font-semibold text-[var(--accent)] mr-1.5">Deep Dive:</span>
                      {check.deepExplanation}
                    </div>
                    {check.relatedNodeIds.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5 pt-1">
                        {check.relatedNodeIds.map((nid) => {
                          const node = dossier.architecture.nodes.find((n) => n.id === nid);
                          if (!node) return null;
                          return (
                            <button
                              key={nid}
                              type="button"
                              onClick={() => onInspectNodeOnPage1(nid)}
                              className="inline-flex items-center gap-1 rounded-md bg-[var(--surface)] border border-[var(--border-strong)] px-2 py-0.5 text-xs font-medium text-[var(--accent)] hover:bg-[var(--accent-soft)] cursor-pointer"
                            >
                              Jump to {node.label}
                              <ArrowUpRight className="h-3 w-3" />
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
      </section>
    </div>
  );
}
