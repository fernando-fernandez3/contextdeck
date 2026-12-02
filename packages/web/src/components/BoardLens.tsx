import { Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  ChevronDown,
  Code2,
  Edit3,
  Eye,
  FileText,
  Film,
  GitCommitHorizontal,
  HelpCircle,
  Layers,
  Loader2,
  MessageCircleQuestion,
  Minus,
  Plus,
  RefreshCw,
  Save,
  Sparkles,
} from 'lucide-react';
import type {
  Annotation,
  BoardConfig,
  BoardSnapshot,
  DepthLevel,
  MediaArtifact,
  Quiz,
} from '../types';
import type { ThemeId, ThemeMode } from '../theme';
import { ApiError, api } from '../api';
import { buildBoardTreeOptions } from '../board-tree';
import { isSafeHttpsUrl } from '../security';
import { DEPTH_META, deriveDepthSectionsFromMarkdown } from '../utils/depth';
import { MermaidViewport } from './DecisionsCanvasLens';
import { TasksLens } from './TasksLens';
import { DecisionChip, HarnessBadge, MarkdownView, StatusBadge } from './Badge';
import { AnnotatedMarkdown, AnnotatedText } from './AnnotatedText';
import { SectionNotesPin } from './SectionNotesPin';
import { Tooltip } from './Tooltip';

const ExcalidrawCanvasLazy = lazy(() => import('./ExcalidrawCanvas'));

export type MediaJumpTarget =
  | { kind: 'media'; id: string }
  | { kind: 'quiz'; id: string }
  | { kind: 'qa'; id: string };

interface BoardLensProps {
  boards?: BoardConfig[];
  snapshot: BoardSnapshot;
  theme: ThemeMode;
  themeId: ThemeId;
  globalDepth: DepthLevel;
  onSelectBoard?: (slug: string) => void;
  onChangeGlobalDepth: (depth: DepthLevel) => void;
  onRefresh: () => void;
  onInspectDecision: (decisionId: string) => void;
  onNavigateLens?: (lens: string) => void;
  onOpenReference: (target?: MediaJumpTarget | null) => void;
  onOpenNote: (annotationId: string) => void;
}

function formatDuration(sec?: number): string {
  if (!sec || !Number.isFinite(sec)) return '';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

function SectionDepthStepper({
  depth,
  onChange,
  label,
}: {
  depth: DepthLevel;
  onChange: (next: DepthLevel) => void;
  label: string;
}) {
  return (
    <Tooltip
      title={`${label} Depth (${DEPTH_META[depth].label})`}
      content={DEPTH_META[depth].desc}
      impact="Use − / + to zoom just this section, or [ / ] for the whole board."
    >
      <div
        data-cd-ignore="true"
        className="inline-flex items-center rounded-md border border-[var(--border)] bg-[var(--surface-2)] p-0.5 text-[10px] font-mono"
      >
        <button
          type="button"
          disabled={depth <= 1}
          onClick={() => onChange(Math.max(1, depth - 1) as DepthLevel)}
          className="p-0.5 rounded hover:bg-[var(--surface)] disabled:opacity-30 text-[var(--ink-2)]"
          aria-label={`Zoom out ${label}`}
        >
          <Minus className="w-3 h-3" />
        </button>
        <span className="px-1.5 text-[var(--ink-2)] select-none">{DEPTH_META[depth].label}</span>
        <button
          type="button"
          disabled={depth >= 3}
          onClick={() => onChange(Math.min(3, depth + 1) as DepthLevel)}
          className="p-0.5 rounded hover:bg-[var(--surface)] disabled:opacity-30 text-[var(--ink-2)]"
          aria-label={`Zoom in ${label}`}
        >
          <Plus className="w-3 h-3" />
        </button>
      </div>
    </Tooltip>
  );
}

type HoverCardItem =
  | { kind: 'media'; item: MediaArtifact }
  | { kind: 'quiz'; item: Quiz }
  | { kind: 'qa'; item: Annotation };

interface HoverPreviewState {
  entry: HoverCardItem;
  rect: { left: number; top: number; right: number; bottom: number; width: number; height: number };
}

export function BoardLens({
  boards = [],
  snapshot,
  theme,
  themeId,
  globalDepth,
  onSelectBoard,
  onChangeGlobalDepth,
  onRefresh,
  onInspectDecision,
  onNavigateLens,
  onOpenReference,
  onOpenNote,
}: BoardLensProps) {
  const boardOptions = useMemo(() => buildBoardTreeOptions(boards), [boards]);
  // Per-section depth overrides reset whenever globalDepth changes
  const [sectionDepths, setSectionDepths] = useState<Record<string, DepthLevel>>({});
  const [expandedBriefSec, setExpandedBriefSec] = useState<Record<string, DepthLevel>>({});
  useEffect(() => {
    setSectionDepths({});
    setExpandedBriefSec({});
  }, [globalDepth]);

  const depthOf = (key: string): DepthLevel => sectionDepths[key] ?? globalDepth;
  const setDepthOf = (key: string, d: DepthLevel) =>
    setSectionDepths((prev) => ({ ...prev, [key]: d }));

  // Diagram state (P2 #6: capture version on edit entry, preserve dirty drafts across SSE refreshes)
  const [selectedDiagId, setSelectedDiagId] = useState<string | null>(
    snapshot.diagrams[0]?.id ?? null,
  );
  const [mermaidDirty, setMermaidDirty] = useState(false);
  // A dirty draft belongs to the selected ID even if a refresh deletes that artifact.
  const selectedDiagram =
    snapshot.diagrams.find((d) => d.id === selectedDiagId) ??
    (mermaidDirty ? null : snapshot.diagrams[0] ?? null);
  const mermaidDeleted = mermaidDirty && !selectedDiagram;
  const [editingMermaid, setEditingMermaid] = useState(false);
  const [mermaidDraft, setMermaidDraft] = useState(selectedDiagram?.content ?? '');
  const [mermaidBaseVersion, setMermaidBaseVersion] = useState<number>(selectedDiagram?.version ?? 1);
  const [mermaidConflict, setMermaidConflict] = useState<{
    currentVersion: number;
    currentContent: string;
  } | null>(null);
  const [savingDiag, setSavingDiag] = useState(false);
  const prevDiagIdRef = useRef<string | null>(selectedDiagram?.id ?? null);

  useEffect(() => {
    if (!selectedDiagram) return;
    setSelectedDiagId(selectedDiagram.id);
    const switchedDiagram = prevDiagIdRef.current !== selectedDiagram.id;
    prevDiagIdRef.current = selectedDiagram.id;
    if (switchedDiagram || (!mermaidDirty && (selectedDiagram.version ?? 1) >= mermaidBaseVersion)) {
      setMermaidDraft(selectedDiagram.content);
      setMermaidBaseVersion(selectedDiagram.version ?? 1);
      setMermaidDirty(false);
      setMermaidConflict(null);
    }
  }, [
    selectedDiagram?.id,
    selectedDiagram?.version,
    selectedDiagram?.updatedAt,
    selectedDiagram?.content,
    mermaidDirty,
    mermaidBaseVersion,
  ]);

  // Raw brief edit state (available at Depth 3)
  // P1 #6: Capture baseRevision on entering edit mode so concurrent edits trigger 409 reconciliation.
  const [editingBrief, setEditingBrief] = useState(false);
  const [briefDraft, setBriefDraft] = useState(snapshot.brief);
  const [briefBaseRevision, setBriefBaseRevision] = useState<number>(snapshot.config.revision);
  const [briefConflict, setBriefConflict] = useState<{
    currentRevision: number;
    currentBrief: string;
  } | null>(null);
  const [savingBrief, setSavingBrief] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    setEditingBrief(false);
    setEditingMermaid(false);
    setMermaidDirty(false);
    setMermaidConflict(null);
    setActionError(null);
    setBriefConflict(null);
    setBriefDraft(snapshot.brief);
    setBriefBaseRevision(snapshot.config.revision);
  }, [snapshot.config.slug]);

  // Zero-layout-shift floating hover preview (portal + pointer-events-none + gentle delay)
  const [hoverPreview, setHoverPreview] = useState<HoverPreviewState | null>(null);
  const hoverTimer = useRef<number | null>(null);

  // Compact top-right Depth Layer icon that expands on hover/tap and snaps back cleanly
  const [depthOpen, setDepthOpen] = useState(false);
  const depthCloseTimer = useRef<number | null>(null);
  const depthContainerRef = useRef<HTMLDivElement | null>(null);

  const openDepthMenu = () => {
    if (depthCloseTimer.current) {
      window.clearTimeout(depthCloseTimer.current);
      depthCloseTimer.current = null;
    }
    setDepthOpen(true);
  };

  const scheduleCloseDepthMenu = () => {
    if (depthCloseTimer.current) window.clearTimeout(depthCloseTimer.current);
    depthCloseTimer.current = window.setTimeout(() => {
      setDepthOpen(false);
    }, 120);
  };

  useEffect(() => {
    if (!depthOpen) return;
    const onDown = (e: PointerEvent) => {
      if (!depthContainerRef.current?.contains(e.target as Node)) {
        setDepthOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setDepthOpen(false);
    };
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [depthOpen]);

  useEffect(() => {
    return () => {
      if (depthCloseTimer.current) window.clearTimeout(depthCloseTimer.current);
    };
  }, []);

  const scheduleHoverPreview = (entry: HoverCardItem, el: HTMLElement) => {
    if (hoverTimer.current) window.clearTimeout(hoverTimer.current);
    const r = el.getBoundingClientRect();
    const rect = {
      left: r.left,
      top: r.top,
      right: r.right,
      bottom: r.bottom,
      width: r.width,
      height: r.height,
    };
    hoverTimer.current = window.setTimeout(() => {
      setHoverPreview({ entry, rect });
    }, 110);
  };

  const clearHoverPreview = () => {
    if (hoverTimer.current) {
      window.clearTimeout(hoverTimer.current);
      hoverTimer.current = null;
    }
    setHoverPreview(null);
  };

  useEffect(() => {
    return () => {
      if (hoverTimer.current) window.clearTimeout(hoverTimer.current);
    };
  }, []);

  const depthSections = useMemo(() => {
    if (snapshot.briefDepth && snapshot.briefDepth.length > 0) return snapshot.briefDepth;
    return deriveDepthSectionsFromMarkdown(snapshot.brief, snapshot.config.title);
  }, [snapshot.briefDepth, snapshot.brief, snapshot.config.title]);

  const activeDecisions = snapshot.decisions.filter((d) => d.status === 'accepted');
  const openTasks = snapshot.tasks.filter((t) => t.column !== 'done');
  const qaItems = (snapshot.annotations ?? []).filter((a) => a.kind === 'question');
  const briefNotes = useMemo(
    () =>
      (snapshot.annotations ?? []).filter(
        (a) =>
          a.kind === 'note' &&
          (['brief-document', 'brief', 'board'].includes(a.regionLabel) ||
            ['brief', 'board'].includes(a.lens)),
      ),
    [snapshot.annotations],
  );
  const runningJobs = (snapshot.backfillJobs ?? []).filter((j) => j.status === 'running');
  const staleCount = snapshot.drift.staleArtifacts.length;
  const behindSessionsCount = snapshot.drift.driftedSessions.length;
  const behindSessionTitles = useMemo(
    () =>
      snapshot.drift.driftedSessions.map(
        (d) => snapshot.sessions.find((s) => s.id === d.sessionId)?.title ?? d.sessionId,
      ),
    [snapshot.drift.driftedSessions, snapshot.sessions],
  );

  const archDepth = depthOf('arch');
  const briefDepth = depthOf('brief');
  const workDepth = depthOf('work');

  const showMermaidSplit = mermaidDeleted || editingMermaid || archDepth === 3;

  const handleCopyMermaidDraft = async () => {
    try {
      await navigator.clipboard.writeText(mermaidDraft);
      setActionError(null);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDiscardMermaidDraft = () => {
    setMermaidDraft('');
    setMermaidBaseVersion(1);
    setMermaidDirty(false);
    setMermaidConflict(null);
    setEditingMermaid(false);
    setSelectedDiagId(null);
    prevDiagIdRef.current = null;
    setActionError(null);
  };

  const handleSaveMermaid = async (overrideExpectedVersion?: number) => {
    if (!selectedDiagram) return;
    const versionToSubmit = overrideExpectedVersion ?? mermaidBaseVersion;
    setSavingDiag(true);
    setActionError(null);
    try {
      const saved = await api.upsertDiagram(snapshot.config.slug, {
        id: selectedDiagram.id,
        title: selectedDiagram.title,
        kind: 'mermaid',
        content: mermaidDraft,
        description: selectedDiagram.description,
        basedOnDecisions: selectedDiagram.basedOnDecisions,
        expectedVersion: versionToSubmit,
      });
      setMermaidBaseVersion(saved?.version ?? versionToSubmit + 1);
      setEditingMermaid(false);
      setMermaidDirty(false);
      setMermaidConflict(null);
      onRefresh();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        const details = (err.data?.details ?? err.data) as Record<string, unknown> | undefined;
        const currentVersion =
          typeof details?.currentVersion === 'number'
            ? details.currentVersion
            : (selectedDiagram.version ?? 1);
        const currentContent =
          typeof details?.currentContent === 'string'
            ? details.currentContent
            : selectedDiagram.content;
        setMermaidConflict({
          currentVersion,
          currentContent,
        });
        setActionError(
          `Conflict: Diagram changed on the server (now v${currentVersion}) while you were editing from v${versionToSubmit}. Your Mermaid draft is preserved below.`,
        );
        onRefresh();
      } else {
        setActionError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setSavingDiag(false);
    }
  };

  const handleSaveBrief = async (overrideBaseRevision?: number) => {
    const revToSubmit = overrideBaseRevision ?? briefBaseRevision;
    setSavingBrief(true);
    setActionError(null);
    try {
      await api.updateBrief(snapshot.config.slug, briefDraft, revToSubmit);
      setEditingBrief(false);
      setBriefConflict(null);
      onRefresh();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        const details = (err.data?.details ?? err.data) as Record<string, unknown> | undefined;
        const currentRevision =
          typeof details?.currentRevision === 'number'
            ? details.currentRevision
            : snapshot.config.revision;
        const currentBrief =
          typeof details?.currentBrief === 'string' ? details.currentBrief : snapshot.brief;
        setBriefConflict({ currentRevision, currentBrief });
        setActionError(
          `Conflict: Brief changed on the server (now r${currentRevision}) while you were editing from r${revToSubmit}. Your draft is preserved below.`,
        );
      } else {
        setActionError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setSavingBrief(false);
    }
  };

  const handleOpenSyncStatus = () => {
    if (staleCount > 0) {
      onNavigateLens?.('catchup');
    } else if (behindSessionsCount > 0) {
      onNavigateLens?.('sessions');
    }
  };

  const staleMediaIds = new Set(
    snapshot.drift.staleArtifacts.filter((s) => s.artifactType === 'media').map((s) => s.artifactId),
  );

  // Reference Material cards: Videos -> Cheat Sheets -> Quizzes -> Q&As
  const referenceCards: HoverCardItem[] = useMemo(() => {
    const videos = snapshot.media.filter((m) => m.kind === 'video');
    const docs = snapshot.media.filter((m) => m.kind !== 'video');
    return [
      ...videos.map((item) => ({ kind: 'media' as const, item })),
      ...docs.map((item) => ({ kind: 'media' as const, item })),
      ...snapshot.quizzes.slice(0, 1).map((item) => ({ kind: 'quiz' as const, item })),
      ...qaItems.slice(0, 2).map((item) => ({ kind: 'qa' as const, item })),
    ];
  }, [snapshot.media, snapshot.quizzes, qaItems]);

  return (
    <div className="space-y-5">
      {/* ── SLIM HEADER: Board Switcher Title + 1-Line Goal + Honest Status Pill + Hover-Expand Depth Icon ── */}
      <div className="flex items-start justify-between gap-3 pb-3 border-b border-[var(--border)]">
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2.5 flex-wrap">
            {boardOptions.length > 1 && onSelectBoard ? (
              <div className="relative hidden sm:inline-flex items-center max-w-full">
                <select
                  aria-label="Select board"
                  value={snapshot.config.slug}
                  onChange={(e) => onSelectBoard(e.target.value)}
                  className="appearance-none bg-transparent pr-7 py-0.5 text-xl font-bold tracking-tight text-[var(--ink)] cursor-pointer focus:outline-none hover:text-[var(--accent-ink)] transition max-w-full truncate"
                >
                  {boardOptions.map((opt) => (
                    <option
                      key={opt.board.slug}
                      value={opt.board.slug}
                      className="bg-[var(--surface)] text-[var(--ink)] text-sm"
                    >
                      {opt.depth > 0 ? `${'  '.repeat(opt.depth)}↳ ` : ''}
                      {opt.board.title}
                    </option>
                  ))}
                </select>
                <ChevronDown className="w-4 h-4 text-[var(--muted)] pointer-events-none absolute right-1" />
              </div>
            ) : (
              <h1 className="hidden sm:block text-xl font-bold tracking-tight text-[var(--ink)] truncate">
                {snapshot.config.title}
              </h1>
            )}

            {staleCount > 0 || behindSessionsCount > 0 || runningJobs.length > 0 ? (
              <Tooltip
                title={
                  runningJobs.length > 0
                    ? 'Syncing in background'
                    : staleCount > 0 && behindSessionsCount > 0
                      ? `${staleCount} outdated · ${behindSessionsCount} behind`
                      : behindSessionsCount > 0
                        ? `${behindSessionsCount} session${behindSessionsCount === 1 ? '' : 's'} behind`
                        : `${staleCount} outdated artifact${staleCount === 1 ? '' : 's'}`
                }
                content={
                  runningJobs.length > 0
                    ? `Updating ${runningJobs.length} item(s) automatically...`
                    : staleCount > 0
                      ? 'A governing decision changed after these artifacts were written.'
                      : `Active AI thread (${behindSessionTitles.slice(0, 2).join(', ')}) last synced at an older board revision and hasn't seen newer decisions yet.`
                }
                impact={
                  runningJobs.length > 0
                    ? undefined
                    : staleCount > 0
                      ? 'Click to open Catch up and review or queue a refresh.'
                      : 'Click to open Sessions to sync this thread or mark it completed.'
                }
              >
                <button
                  type="button"
                  onClick={handleOpenSyncStatus}
                  disabled={runningJobs.length > 0}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border border-[var(--warn-border)] bg-[var(--warn-soft)] text-[11px] font-medium text-[var(--warn)] hover:opacity-90 transition whitespace-nowrap shrink-0"
                >
                  {runningJobs.length > 0 ? (
                    <>
                      <Loader2 className="w-3 h-3 animate-spin" /> Syncing...
                    </>
                  ) : (
                    <>
                      <Sparkles className="w-3 h-3" />{' '}
                      {staleCount > 0 && behindSessionsCount > 0
                        ? `${staleCount} outdated · ${behindSessionsCount} behind`
                        : behindSessionsCount > 0
                          ? `${behindSessionsCount} session${behindSessionsCount === 1 ? '' : 's'} behind`
                          : `${staleCount} outdated`}
                    </>
                  )}
                </button>
              </Tooltip>
            ) : (
              <Tooltip
                title="Board Synced"
                content="Diagrams, cheat sheets, and active sessions match the latest governing decisions."
              >
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border border-[var(--ok-border)] bg-[var(--ok-soft)] text-[10px] font-medium text-[var(--ok)] cursor-help whitespace-nowrap shrink-0">
                  <CheckCircle2 className="w-3 h-3" /> Synced
                </span>
              </Tooltip>
            )}
          </div>
          {snapshot.config.description && (
            <div
              data-cd-region="board-goal"
              className="mt-1.5 flex items-baseline gap-2 min-w-0 max-w-5xl"
            >
              <span className="text-[10px] font-mono font-semibold uppercase tracking-wider text-[var(--muted)] shrink-0">
                Goal
              </span>
              <p
                title={snapshot.config.description}
                className={`text-xs text-[var(--ink-2)] leading-relaxed ${
                  globalDepth === 1 ? 'line-clamp-2 sm:line-clamp-none sm:truncate' : ''
                }`}
              >
                {snapshot.config.description}
              </p>
            </div>
          )}
        </div>

        {/* Compact Top-Right Layer Icon -> Expands Full Depth Card on Hover/Tap, Snaps Back on Leave */}
        <div
          ref={depthContainerRef}
          data-cd-ignore="true"
          onMouseEnter={openDepthMenu}
          onMouseLeave={scheduleCloseDepthMenu}
          className="relative shrink-0 h-9 w-9"
        >
          <button
            type="button"
            aria-label={`Depth Zoom: ${DEPTH_META[globalDepth].label} (hover to expand)`}
            aria-expanded={depthOpen}
            onClick={() => setDepthOpen((v) => !v)}
            title={`Depth: ${globalDepth} · ${DEPTH_META[globalDepth].label} ([ / ])`}
            className={`w-9 h-9 rounded-xl border border-[var(--border-strong)] bg-[var(--surface)] text-[var(--accent-ink)] hover:border-[var(--accent-border)] hover:bg-[var(--surface-hover)] flex items-center justify-center transition ${
              depthOpen ? 'opacity-0 pointer-events-none' : 'opacity-100'
            }`}
            style={{ boxShadow: 'var(--shadow-card)' }}
          >
            <Layers className="w-4 h-4" />
          </button>

          {depthOpen && (
            <div
              className="absolute right-0 top-0 z-30 inline-flex items-center gap-1 rounded-xl border border-[var(--border-strong)] bg-[var(--surface)] p-1 whitespace-nowrap max-w-[calc(100vw-2rem)] overflow-x-auto"
              style={{ boxShadow: 'var(--shadow-modal)' }}
            >
              <span className="inline-flex items-center gap-1 pl-2 pr-1 text-[10px] font-mono uppercase tracking-wider text-[var(--muted)] shrink-0">
                <Layers className="w-3.5 h-3.5 text-[var(--accent-ink)]" /> Depth
              </span>
              <div className="inline-flex items-center gap-0.5">
                {([1, 2, 3] as DepthLevel[]).map((lvl) => (
                  <button
                    key={lvl}
                    type="button"
                    onClick={() => {
                      onChangeGlobalDepth(lvl);
                    }}
                    className="px-2 sm:px-2.5 py-1 rounded-lg text-[11px] font-medium transition whitespace-nowrap"
                    style={{
                      background: globalDepth === lvl ? 'var(--accent)' : 'transparent',
                      color: globalDepth === lvl ? 'var(--accent-fg)' : 'var(--ink-2)',
                    }}
                  >
                    {lvl} · {DEPTH_META[lvl].label}
                  </button>
                ))}
              </div>
              <kbd className="hidden sm:inline-block font-mono text-[10px] px-1.5 py-0.5 mr-1 rounded bg-[var(--surface-2)] text-[var(--muted)]">
                [ ]
              </kbd>
            </div>
          )}
        </div>
      </div>

      {actionError && (
        <div
          role="alert"
          className="rounded-lg border border-[var(--danger-border)] bg-[var(--danger-soft)] px-3.5 py-2.5 text-xs text-[var(--danger)] flex items-center justify-between gap-2"
        >
          <span>{actionError}</span>
          <button
            type="button"
            onClick={() => setActionError(null)}
            className="cd-btn-ghost px-1.5 py-0.5 rounded text-[11px]"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* ── ROW 1 (VISUAL HERO FIRST): ARCHITECTURE DIAGRAM ── */}
      <section className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2 px-0.5">
          <div className="flex items-center gap-2 flex-wrap min-w-0">
            {snapshot.diagrams.length > 1 && !mermaidDeleted ? (
              <select
                aria-label="Select Architecture Diagram"
                value={selectedDiagram?.id ?? ''}
                onChange={(e) => setSelectedDiagId(e.target.value)}
                className="cd-input rounded-lg px-2.5 py-1 text-xs font-semibold"
              >
                {snapshot.diagrams.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.title}
                  </option>
                ))}
              </select>
            ) : (
              <h2 className="text-xs font-mono uppercase tracking-wider font-semibold text-[var(--muted)]">
                {selectedDiagram?.title ?? 'Architecture'}
              </h2>
            )}

            {archDepth >= 2 && selectedDiagram && selectedDiagram.basedOnDecisions.length > 0 && (
              <div className="flex items-center gap-1.5 flex-wrap">
                {selectedDiagram.basedOnDecisions.map((id) => (
                  <DecisionChip
                    key={id}
                    id={id}
                    decisions={snapshot.decisions}
                    onInspect={onInspectDecision}
                  />
                ))}
              </div>
            )}
            <SectionNotesPin
              regionIds={['architecture-diagram', 'architecture-excalidraw', 'decisions']}
              annotations={snapshot.annotations ?? []}
              onOpenNote={onOpenNote}
            />
          </div>

          <div className="flex items-center gap-1.5">
            {(selectedDiagram?.kind === 'mermaid' || mermaidDeleted) && (archDepth >= 2 || editingMermaid || mermaidDeleted) && (
              <>
                <button
                  type="button"
                  onClick={() => {
                    if (!editingMermaid && !mermaidDirty && selectedDiagram && (selectedDiagram.version ?? 1) >= mermaidBaseVersion) {
                      setMermaidDraft(selectedDiagram.content);
                      setMermaidBaseVersion(selectedDiagram.version ?? 1);
                      setMermaidConflict(null);
                    }
                    setEditingMermaid((v) => !v);
                  }}
                  className="cd-btn-ghost inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px]"
                >
                  {showMermaidSplit ? (
                    <>
                      <Eye className="w-3.5 h-3.5" /> Hide Source
                    </>
                  ) : (
                    <>
                      <Code2 className="w-3.5 h-3.5" /> Source
                    </>
                  )}
                </button>
                {showMermaidSplit && (
                  <button
                    type="button"
                    disabled={savingDiag || mermaidDeleted}
                    onClick={() => void handleSaveMermaid()}
                    className="cd-btn-primary inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px]"
                  >
                    <Save className="w-3 h-3" /> {savingDiag ? 'Saving...' : 'Save'}
                  </button>
                )}
              </>
            )}
            <SectionDepthStepper
              depth={archDepth}
              onChange={(d) => setDepthOf('arch', d)}
              label="Architecture"
            />
          </div>
        </div>

        {selectedDiagram?.kind === 'mermaid' || mermaidDeleted ? (
          <div className="space-y-2">
            {mermaidDeleted && (
              <div
                role="alert"
                className="rounded-lg border border-[var(--warn-border)] bg-[var(--warn-soft)] p-3 space-y-2"
              >
                <p className="text-xs font-semibold text-[var(--warn)]">
                  This diagram was deleted while you were editing. Your draft is preserved.
                </p>
                <div className="flex flex-wrap gap-2">
                  <button type="button" onClick={() => void handleCopyMermaidDraft()} className="cd-btn-secondary px-2.5 py-1 rounded text-[11px]">
                    Copy draft
                  </button>
                  <button type="button" onClick={handleDiscardMermaidDraft} className="cd-btn-secondary px-2.5 py-1 rounded text-[11px]">
                    Discard draft
                  </button>
                </div>
              </div>
            )}
            {showMermaidSplit && selectedDiagram && mermaidConflict && (
              <div
                role="alert"
                className="rounded-lg border border-[var(--warn-border)] bg-[var(--warn-soft)] p-3 space-y-2"
              >
                <div className="text-xs font-semibold text-[var(--warn)]">
                  Concurrent Diagram Edit Detected (server is at v{mermaidConflict.currentVersion})
                </div>
                <p className="text-[11px] text-[var(--ink-2)] leading-snug">
                  Your local Mermaid draft is preserved. Reload the server version or save your draft over v{mermaidConflict.currentVersion}.
                </p>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      const nextContent =
                        (selectedDiagram.version ?? 0) >= mermaidConflict.currentVersion
                          ? selectedDiagram.content
                          : mermaidConflict.currentContent;
                      const nextVersion = Math.max(
                        selectedDiagram.version ?? 1,
                        mermaidConflict.currentVersion,
                      );
                      setMermaidDraft(nextContent);
                      setMermaidBaseVersion(nextVersion);
                      setMermaidDirty(false);
                      setMermaidConflict(null);
                      setActionError(null);
                    }}
                    className="cd-btn-secondary px-2.5 py-1 rounded text-[11px]"
                  >
                    Reload v{Math.max(selectedDiagram.version ?? 1, mermaidConflict.currentVersion)}
                  </button>
                  <button
                    type="button"
                    disabled={savingDiag}
                    onClick={() => void handleSaveMermaid(mermaidConflict.currentVersion)}
                    className="cd-btn-primary px-2.5 py-1 rounded text-[11px]"
                  >
                    Save Over v{mermaidConflict.currentVersion}
                  </button>
                </div>
              </div>
            )}
            <div className={`grid gap-3 ${showMermaidSplit ? 'grid-cols-1 xl:grid-cols-12' : 'grid-cols-1'}`}>
              {showMermaidSplit && (
                <textarea
                  aria-label="Mermaid Diagram Source"
                  value={mermaidDraft}
                  onChange={(e) => {
                    if (!mermaidDirty && selectedDiagram && (selectedDiagram.version ?? 1) >= mermaidBaseVersion) {
                      setMermaidBaseVersion(selectedDiagram.version ?? 1);
                    }
                    setMermaidDirty(true);
                    setMermaidDraft(e.target.value);
                  }}
                  className="cd-input xl:col-span-4 w-full h-[460px] rounded-xl p-3.5 font-mono text-xs leading-relaxed"
                />
              )}
              <div className={showMermaidSplit ? 'xl:col-span-8' : ''}>
                <MermaidViewport
                  code={mermaidDraft}
                  theme={theme}
                  themeId={themeId}
                  heightClass={archDepth === 1 ? 'h-[500px]' : 'h-[560px]'}
                />
              </div>
            </div>
          </div>
        ) : selectedDiagram && selectedDiagram.kind === 'excalidraw' ? (
          <Suspense
            fallback={
              <div className="cd-well rounded-xl py-14 text-center text-xs text-[var(--muted)]">
                Loading Excalidraw canvas...
              </div>
            }
          >
            <ExcalidrawCanvasLazy
              diagram={selectedDiagram}
              onSave={async (content) => {
                await api.upsertDiagram(snapshot.config.slug, {
                  id: selectedDiagram.id,
                  title: selectedDiagram.title,
                  kind: 'excalidraw',
                  content,
                  description: selectedDiagram.description,
                  basedOnDecisions: selectedDiagram.basedOnDecisions,
                });
                onRefresh();
              }}
            />
          </Suspense>
        ) : (
          <div className="cd-well rounded-xl py-14 text-center text-xs text-[var(--muted)]">
            No architecture diagram yet. Ask your agent to add one.
          </div>
        )}
      </section>

      {/* ── ROW 2: DEPTH-ZOOMABLE BRIEF (LEFT) + ZERO-JITTER REFERENCE MATERIAL (RIGHT) ── */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-start">
        {/* Concise Depth-Zoomable Brief */}
        <section
          className="cd-card xl:col-span-7 rounded-xl p-5 space-y-3.5"
          data-cd-region="brief-document"
        >
          <div className="flex items-center justify-between gap-2 pb-2.5 border-b border-[var(--border)]">
            <div className="flex items-center gap-2">
              <h2 className="font-mono text-[11px] uppercase tracking-wider font-semibold text-[var(--muted)]">
                Brief
              </h2>
              <SectionNotesPin
                regionIds={['brief-document', 'brief', 'board']}
                annotations={snapshot.annotations ?? []}
                onOpenNote={onOpenNote}
              />
            </div>
            <div className="flex items-center gap-1.5">
              {briefDepth >= 3 && !editingBrief && (
                <button
                  type="button"
                  onClick={() => {
                    setBriefDraft(snapshot.brief);
                    setBriefBaseRevision(snapshot.config.revision);
                    setBriefConflict(null);
                    setActionError(null);
                    setEditingBrief(true);
                  }}
                  className="cd-btn-ghost inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px]"
                >
                  <Edit3 className="w-3 h-3" /> Edit
                </button>
              )}
              <SectionDepthStepper
                depth={briefDepth}
                onChange={(d) => setDepthOf('brief', d)}
                label="Brief"
              />
            </div>
          </div>

          {editingBrief ? (
            <div className="space-y-3">
              <div className="text-[11px] font-mono text-[var(--muted)]">
                Editing from base revision r{briefBaseRevision}
              </div>
              {briefConflict && (
                <div
                  role="alert"
                  className="rounded-lg border border-[var(--warn-border)] bg-[var(--warn-soft)] p-3 space-y-2"
                >
                  <div className="text-xs font-semibold text-[var(--warn)]">
                    Concurrent Brief Edit Detected (server is at r{briefConflict.currentRevision})
                  </div>
                  <p className="text-[11px] text-[var(--ink-2)] leading-snug">
                    Compare the latest saved brief below with your draft, then reload latest or save your reconciled draft over r{briefConflict.currentRevision}.
                  </p>
                  <pre className="max-h-40 overflow-y-auto rounded border border-[var(--border)] bg-[var(--surface)] p-2 font-mono text-[11px] text-[var(--ink-2)] whitespace-pre-wrap">
                    {briefConflict.currentBrief}
                  </pre>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setBriefDraft(briefConflict.currentBrief);
                        setBriefBaseRevision(briefConflict.currentRevision);
                        setBriefConflict(null);
                        setActionError(null);
                      }}
                      className="cd-btn-secondary px-2.5 py-1 rounded-md text-xs"
                    >
                      Reload Latest (r{briefConflict.currentRevision})
                    </button>
                    <button
                      type="button"
                      disabled={savingBrief}
                      onClick={() => {
                        const targetRev = briefConflict.currentRevision;
                        setBriefBaseRevision(targetRev);
                        void handleSaveBrief(targetRev);
                      }}
                      className="cd-btn-primary px-2.5 py-1 rounded-md text-xs"
                    >
                      Save My Draft Over r{briefConflict.currentRevision}
                    </button>
                  </div>
                </div>
              )}
              <textarea
                value={briefDraft}
                onChange={(e) => setBriefDraft(e.target.value)}
                className="cd-input w-full h-72 rounded-lg p-3 font-mono text-xs leading-relaxed"
              />
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setEditingBrief(false);
                    setBriefConflict(null);
                  }}
                  className="cd-btn-ghost px-2.5 py-1 rounded-md text-xs"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={savingBrief}
                  onClick={() => void handleSaveBrief()}
                  className="cd-btn-primary inline-flex items-center gap-1 px-3 py-1 rounded-md text-xs"
                >
                  <Save className="w-3 h-3" /> {savingBrief ? 'Saving...' : 'Save'}
                </button>
              </div>
            </div>
          ) : briefDepth === 3 ? (
            <div className="space-y-4">
              <AnnotatedMarkdown
                content={snapshot.brief}
                notes={briefNotes}
                onOpenNote={onOpenNote}
              />
              {depthSections.some((s) => s.deep) && (
                <div className="pt-3 border-t border-[var(--border)] space-y-2">
                  <div className="font-mono text-[10px] uppercase tracking-wider text-[var(--accent-ink)] font-semibold">
                    Deep Notes
                  </div>
                  {depthSections
                    .filter((s) => s.deep)
                    .map((s) => (
                      <div key={s.id} className="cd-well rounded-lg p-3">
                        <div className="text-xs font-semibold text-[var(--ink)] mb-1">{s.title}</div>
                        <AnnotatedMarkdown
                          content={s.deep || ''}
                          notes={briefNotes}
                          onOpenNote={onOpenNote}
                          className="md-prose-bubble"
                        />
                      </div>
                    ))}
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-3">
              {depthSections.map((sec) => {
                const localLvl = expandedBriefSec[sec.id] ?? briefDepth;
                const toggleLocal = () =>
                  setExpandedBriefSec((prev) => ({
                    ...prev,
                    [sec.id]: localLvl === 1 ? 2 : 1,
                  }));

                return (
                  <div
                    key={sec.id}
                    onDoubleClick={toggleLocal}
                    className="rounded-xl border border-[var(--border)] bg-[var(--surface-2)]/55 p-3.5 space-y-2 transition hover:border-[var(--border-strong)]"
                  >
                    <div className="space-y-1.5">
                      <div className="flex items-start justify-between gap-2">
                        <h3 className="text-xs font-semibold text-[var(--ink)] min-w-0 leading-snug">
                          <AnnotatedText text={sec.title} notes={briefNotes} onOpenNote={onOpenNote} />
                        </h3>
                        <button
                          type="button"
                          onClick={toggleLocal}
                          className="font-mono text-[10px] px-1.5 py-0.5 rounded border border-[var(--border)] bg-[var(--surface)] text-[var(--muted)] hover:text-[var(--ink)] transition shrink-0"
                        >
                          {localLvl === 1 ? '+ detail' : '− glance'}
                        </button>
                      </div>
                      {localLvl >= 2 && sec.linkedDecisionIds.length > 0 && (
                        <div className="flex items-center gap-1.5 flex-wrap">
                          {sec.linkedDecisionIds.map((id) => (
                            <DecisionChip
                              key={id}
                              id={id}
                              decisions={snapshot.decisions}
                              onInspect={onInspectDecision}
                            />
                          ))}
                        </div>
                      )}
                    </div>

                    {localLvl === 1 ? (
                      <ul className="space-y-1.5 pl-4 list-disc text-xs text-[var(--ink-2)] leading-relaxed">
                        {sec.glance.map((bullet, idx) => (
                          <li key={idx}>
                            <AnnotatedText
                              text={bullet}
                              notes={briefNotes}
                              onOpenNote={onOpenNote}
                            />
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <div className="pt-0.5">
                        <AnnotatedMarkdown
                          content={sec.detail}
                          notes={briefNotes}
                          onOpenNote={onOpenNote}
                          className="md-prose-bubble"
                        />
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Reference Material (Zero-Jitter Hover Preview + Slide-In Right Sheet on Click) */}
        <section
          className="cd-card xl:col-span-5 rounded-xl p-5 space-y-3"
          data-cd-region="media-shelf"
          onMouseLeave={clearHoverPreview}
        >
          <div className="flex items-center justify-between gap-2 pb-2.5 border-b border-[var(--border)]">
            <div className="flex items-center gap-2">
              <h2 className="font-mono text-[11px] uppercase tracking-wider font-semibold text-[var(--muted)]">
                Reference Material
              </h2>
              <SectionNotesPin
                regionIds={['media-shelf', 'reference-sheet-drawer', 'media']}
                annotations={snapshot.annotations ?? []}
                onOpenNote={onOpenNote}
              />
            </div>
            <Tooltip
              title="Open Reference Sheet"
              content="Slides in full videos, cheat sheets, Q&A, and quizzes from the right without leaving your Board."
            >
              <button
                type="button"
                onClick={() => {
                  clearHoverPreview();
                  onOpenReference(null);
                }}
                className="cd-btn-ghost inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] text-[var(--accent-ink)]"
              >
                Open <ArrowUpRight className="w-3 h-3" />
              </button>
            </Tooltip>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            {referenceCards.map((entry) => {
              const isHovered =
                hoverPreview?.entry.kind === entry.kind &&
                hoverPreview.entry.item.id === entry.item.id;

              const onEnter = (e: React.MouseEvent<HTMLButtonElement>) =>
                scheduleHoverPreview(entry, e.currentTarget);
              const onClick = () => {
                clearHoverPreview();
                onOpenReference({ kind: entry.kind, id: entry.item.id });
              };

              if (entry.kind === 'media') {
                const m = entry.item;
                const isStale = staleMediaIds.has(m.id);
                return (
                  <button
                    key={m.id}
                    type="button"
                    onMouseEnter={onEnter}
                    onClick={onClick}
                    className="text-left rounded-xl border p-3 space-y-1.5 transition"
                    style={{
                      background: isHovered ? 'var(--accent-soft)' : 'var(--surface-2)',
                      borderColor: isHovered ? 'var(--accent-border)' : 'var(--border)',
                    }}
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="inline-flex items-center gap-1 font-mono text-[10px] uppercase tracking-wider text-[var(--accent-ink)] font-semibold">
                        {m.kind === 'video' ? (
                          <Film className="w-3 h-3" />
                        ) : (
                          <FileText className="w-3 h-3" />
                        )}
                        {m.kind === 'doc' ? 'cheat sheet' : m.kind}
                      </span>
                      {isStale ? (
                        <span className="inline-flex items-center gap-0.5 text-[10px] text-[var(--warn)] font-medium">
                          <AlertTriangle className="w-3 h-3" /> stale
                        </span>
                      ) : m.kind === 'video' && m.chapters.length > 0 ? (
                        <span className="font-mono text-[10px] text-[var(--muted)]">
                          {m.chapters.length} ch {m.durationSec ? `· ${formatDuration(m.durationSec)}` : ''}
                        </span>
                      ) : null}
                    </div>
                    <div className="text-xs font-semibold text-[var(--ink)] line-clamp-2 leading-snug">
                      {m.title}
                    </div>
                  </button>
                );
              }

              if (entry.kind === 'quiz') {
                const q = entry.item;
                const latest = q.attempts[q.attempts.length - 1];
                return (
                  <button
                    key={q.id}
                    type="button"
                    onMouseEnter={onEnter}
                    onClick={onClick}
                    className="text-left rounded-xl border p-3 space-y-1.5 transition"
                    style={{
                      background: isHovered ? 'var(--accent-soft)' : 'var(--surface-2)',
                      borderColor: isHovered ? 'var(--accent-border)' : 'var(--border)',
                    }}
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="inline-flex items-center gap-1 font-mono text-[10px] uppercase tracking-wider text-[var(--accent-ink)] font-semibold">
                        <HelpCircle className="w-3 h-3" /> quiz
                      </span>
                      <span className="font-mono text-[10px] text-[var(--muted)]">
                        {latest ? `${latest.percentage}%` : `${q.questions.length} Qs`}
                      </span>
                    </div>
                    <div className="text-xs font-semibold text-[var(--ink)] line-clamp-2 leading-snug">
                      {q.title}
                    </div>
                  </button>
                );
              }

              const qa = entry.item;
              return (
                <button
                  key={qa.id}
                  type="button"
                  onMouseEnter={onEnter}
                  onClick={onClick}
                  className="text-left rounded-xl border p-3 space-y-1.5 transition"
                  style={{
                    background: isHovered ? 'var(--accent-soft)' : 'var(--surface-2)',
                    borderColor: isHovered ? 'var(--accent-border)' : 'var(--border)',
                  }}
                >
                  <div className="flex items-center justify-between gap-1.5">
                    <span className="inline-flex items-center gap-1 font-mono text-[10px] uppercase tracking-wider text-[var(--accent-ink)] font-semibold">
                      <MessageCircleQuestion className="w-3 h-3" /> Q&amp;A
                    </span>
                    <span className="font-mono text-[10px] text-[var(--muted)] truncate">
                      {qa.runnerHarness}
                    </span>
                  </div>
                  <div className="text-xs font-semibold text-[var(--ink)] line-clamp-2 leading-snug">
                    {qa.prompt}
                  </div>
                </button>
              );
            })}
          </div>
        </section>
      </div>

      {/* ── ROW 3: DECISIONS & TASKS (COMPACT STRIP AT GLANCE -> FULL KANBAN ON ZOOM) ── */}
      <section className="cd-card rounded-xl p-4 space-y-4" data-cd-region="brief-decisions">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3 flex-wrap">
            <span className="font-mono text-[11px] uppercase tracking-wider font-semibold text-[var(--muted)] flex items-center gap-1.5">
              <GitCommitHorizontal className="w-3.5 h-3.5 text-[var(--accent-ink)]" />
              Decisions &amp; Tasks
            </span>
            <SectionNotesPin
              regionIds={['brief-decisions', 'tasks-board']}
              annotations={snapshot.annotations ?? []}
              onOpenNote={onOpenNote}
            />
            <span className="text-xs text-[var(--ink-2)]">
              <strong className="font-mono text-[var(--ink)]">{activeDecisions.length}</strong> accepted decisions ·{' '}
              <strong className="font-mono text-[var(--ink)]">{openTasks.length}</strong> open tasks{' '}
              <span className="text-[var(--muted)]">({snapshot.tasks.length - openTasks.length} done)</span>
            </span>
          </div>
          <div className="flex items-center gap-2">
            {staleCount > 0 && (
              <button
                type="button"
                onClick={() => onNavigateLens?.('catchup')}
                className="cd-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] text-[var(--warn)]"
              >
                <RefreshCw className="w-3 h-3" /> Review {staleCount} stale
              </button>
            )}
            <SectionDepthStepper
              depth={workDepth}
              onChange={(d) => setDepthOf('work', d)}
              label="Decisions & Tasks"
            />
          </div>
        </div>

        {workDepth === 2 && (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 pt-2 border-t border-[var(--border)]">
            <div className="space-y-2">
              <div className="font-mono text-[10px] uppercase tracking-wider text-[var(--muted)] font-semibold">
                Governing Decisions
              </div>
              <div className="space-y-1.5">
                {snapshot.decisions.map((d) => (
                  <button
                    key={d.id}
                    onClick={() => onInspectDecision(d.id)}
                    className="w-full text-left cd-well rounded-lg px-3 py-2 flex items-center justify-between gap-2 hover:border-[var(--border-strong)] transition"
                  >
                    <div className="min-w-0">
                      <span
                        className={`text-xs font-medium block truncate ${
                          d.status === 'superseded'
                            ? 'line-through text-[var(--muted)]'
                            : 'text-[var(--ink)]'
                        }`}
                      >
                        {d.title}
                      </span>
                    </div>
                    <StatusBadge status={d.status} />
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-2">
              <div className="font-mono text-[10px] uppercase tracking-wider text-[var(--muted)] font-semibold">
                Open Tasks
              </div>
              <div className="space-y-1.5">
                {openTasks.length === 0 ? (
                  <div className="text-xs text-[var(--muted)]">All tasks complete.</div>
                ) : (
                  openTasks.map((t) => (
                    <div
                      key={t.id}
                      className="cd-well rounded-lg px-3 py-2 flex items-center justify-between gap-2 text-xs"
                    >
                      <span className="font-medium text-[var(--ink)] truncate">{t.title}</span>
                      <span className="font-mono text-[10px] text-[var(--muted)] shrink-0">
                        {t.column} · @{t.assignee}
                      </span>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        )}

        {workDepth === 3 && (
          <div className="pt-3 border-t border-[var(--border)] space-y-5">
            {snapshot.decisions.length > 0 && (
              <div className="space-y-2">
                <div className="font-mono text-[10px] uppercase tracking-wider text-[var(--muted)] font-semibold">
                  Governing Decisions ({snapshot.decisions.length})
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-1.5">
                  {snapshot.decisions.map((d) => (
                    <button
                      type="button"
                      key={d.id}
                      onClick={() => onInspectDecision(d.id)}
                      className="w-full text-left cd-well rounded-lg px-3 py-2 flex items-center justify-between gap-2 hover:border-[var(--border-strong)] transition"
                    >
                      <span
                        className={`text-xs font-medium truncate ${
                          d.status === 'superseded'
                            ? 'line-through text-[var(--muted)]'
                            : 'text-[var(--ink)]'
                        }`}
                      >
                        {d.title}
                      </span>
                      <StatusBadge status={d.status} />
                    </button>
                  ))}
                </div>
              </div>
            )}
            <TasksLens
              snapshot={snapshot}
              embedded
              onRefresh={onRefresh}
              onInspectDecision={onInspectDecision}
            />
          </div>
        )}
      </section>

      {/* Zero-Layout-Shift Floating Hover Preview Portal (NEVER shifts cards or causes jitter!) */}
      {hoverPreview &&
        typeof document !== 'undefined' &&
        createPortal(
          (() => {
            const { entry, rect } = hoverPreview;
            const popW = 370;
            const popH = 220;
            // Anchor cleanly to the LEFT of the hovered card (over the Brief side) if space allows, else above
            const placeLeft = rect.left > popW + 32;
            const left = placeLeft
              ? Math.max(72, rect.left - popW - 14)
              : Math.max(72, Math.min(window.innerWidth - popW - 16, rect.left));
            const top = placeLeft
              ? Math.max(16, Math.min(window.innerHeight - popH - 16, rect.top - 10))
              : Math.max(16, rect.top - popH - 12);

            return (
              <div
                className="fixed z-[65] pointer-events-none w-[370px] cd-card rounded-xl p-3.5 space-y-2.5 border-[var(--accent-border)]"
                style={{ left, top, boxShadow: 'var(--shadow-modal)' }}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-[var(--ink)] truncate">
                    {entry.kind === 'qa' ? entry.item.prompt : entry.item.title}
                  </span>
                  <span className="font-mono text-[10px] text-[var(--accent-ink)] shrink-0">
                    Click to open -&gt;
                  </span>
                </div>

                {entry.kind === 'media' && entry.item.kind === 'video' && (
                  <div className="grid grid-cols-12 gap-2.5 items-start">
                    {entry.item.filePath ? (
                      <video
                        muted
                        playsInline
                        preload="metadata"
                        className="col-span-6 w-full rounded-lg border border-[var(--border)] bg-black aspect-video object-cover"
                        src={`/api/boards/${encodeURIComponent(snapshot.config.slug)}/media/${encodeURIComponent(entry.item.id)}/file?v=${entry.item.version ?? 1}#t=1`}
                      />
                    ) : isSafeHttpsUrl(entry.item.externalUrl) ? (
                      <video
                        muted
                        playsInline
                        preload="none"
                        className="col-span-6 w-full rounded-lg border border-[var(--border)] bg-black aspect-video object-cover"
                        src={entry.item.externalUrl}
                      />
                    ) : null}
                    <div className="col-span-6 space-y-1">
                      <div className="font-mono text-[10px] uppercase tracking-wider text-[var(--muted)]">
                        {entry.item.chapters.length} Chapters
                      </div>
                      {entry.item.chapters.slice(0, 5).map((ch, idx) => (
                        <div key={idx} className="text-[11px] text-[var(--ink-2)] flex gap-1.5 truncate">
                          <span className="font-mono text-[var(--accent-ink)] shrink-0">
                            {formatDuration(ch.timeSec)}
                          </span>
                          <span className="truncate">{ch.title}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {entry.kind === 'media' && entry.item.kind !== 'video' && (
                  <div className="max-h-36 overflow-hidden">
                    <MarkdownView
                      content={(entry.item.content || '').slice(0, 520)}
                      className="md-prose-bubble"
                    />
                  </div>
                )}

                {entry.kind === 'quiz' && (
                  <div className="space-y-1.5 text-xs text-[var(--ink-2)]">
                    <p className="line-clamp-2">
                      {entry.item.description || `${entry.item.questions.length} mastery check questions.`}
                    </p>
                    <div className="cd-well rounded-lg px-2.5 py-1.5 text-[11px]">
                      <strong className="text-[var(--ink)]">Q1: </strong>
                      {entry.item.questions[0]?.prompt}
                    </div>
                  </div>
                )}

                {entry.kind === 'qa' && (
                  <div className="space-y-1.5">
                    <HarnessBadge harness={entry.item.runnerHarness} />
                    <div className="max-h-32 overflow-hidden">
                      <MarkdownView content={entry.item.response} className="md-prose-bubble" />
                    </div>
                  </div>
                )}
              </div>
            );
          })(),
          document.body,
        )}
    </div>
  );
}
