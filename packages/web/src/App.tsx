import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BookOpen,
  ClipboardCopy,
  Clock,
  GitBranch,
  Inbox,
  Kanban,
  Layers,
  Loader2,
  Lock,
  MessageSquarePlus,
  Moon,
  MoreHorizontal,
  Network,
  PlayCircle,
  Search,
  Sparkles,
  Sun,
  Upload,
  X,
} from 'lucide-react';
import { AuthExpiredError, api, setAuthExpiredHandler } from './api';
import { buildBoardTreeOptions } from './board-tree';
import { FONT_SIZES, useFontSize, useTheme } from './theme';
import type {
  BoardConfig,
  BoardSnapshot,
  CatchUpReport,
  DepthLevel,
  RunnersResponse,
} from './types';
import { CatchUpLens } from './components/CatchUpLens';
import { BoardLens, type MediaJumpTarget } from './components/BoardLens';
import { DecisionsCanvasLens } from './components/DecisionsCanvasLens';
import { TasksLens } from './components/TasksLens';
import { MediaMasteryLens } from './components/MediaMasteryLens';
import { ContextPackModal } from './components/ContextPackModal';
import { AnnotatorLayer } from './components/AnnotatorLayer';
import { AnnotationsDrawer } from './components/AnnotationsDrawer';
import { ReferenceSheetDrawer } from './components/ReferenceSheetDrawer';
import { DecisionDrawer } from './components/DecisionDrawer';
import { HistoryDrawer } from './components/HistoryDrawer';
import { CommandPalette } from './components/CommandPalette';
import { ThemePicker } from './components/ThemePicker';
import { Tooltip } from './components/Tooltip';

const SessionsLensLazy = lazy(() => import('./components/SessionsLens'));

const VALID_LENSES = new Set(['brief', 'sessions', 'catchup', 'decisions', 'tasks', 'media']);
const LAST_BOARD_STORAGE_KEY = 'contextdeck_last_board';

function readStoredBoardSlug(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage.getItem(LAST_BOARD_STORAGE_KEY);
  } catch {
    return null;
  }
}

function writeStoredBoardSlug(slug: string | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (slug) {
      window.localStorage.setItem(LAST_BOARD_STORAGE_KEY, slug);
    } else {
      window.localStorage.removeItem(LAST_BOARD_STORAGE_KEY);
    }
  } catch {
    // ignore storage errors
  }
}

function pickInitialBoardSlug(
  boards: BoardConfig[],
  currentSlug: string | null,
  defaultBoard: string | null,
): string | null {
  if (currentSlug && boards.some((b) => b.slug === currentSlug)) return currentSlug;
  const saved = readStoredBoardSlug();
  if (saved && boards.some((b) => b.slug === saved)) return saved;

  const defaultEntry = defaultBoard ? boards.find((b) => b.slug === defaultBoard) : undefined;
  const otherBoards = boards.filter((b) => b.slug !== defaultBoard);
  if (
    defaultEntry &&
    (defaultEntry.slug === 'main' || defaultEntry.slug === 'general') &&
    defaultEntry.revision <= 1 &&
    otherBoards.length > 0
  ) {
    const mostRecent = [...otherBoards].sort((a, b) =>
      String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')),
    )[0];
    if (mostRecent) return mostRecent.slug;
  }

  return defaultBoard ?? boards[0]?.slug ?? null;
}

function ContextDeckMark() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="3" y="4" width="14" height="10" rx="2" stroke="currentColor" strokeWidth="1.75" />
      <path
        d="M7 18H19C20.1 18 21 17.1 21 16V8"
        stroke="var(--accent)"
        strokeWidth="1.75"
        strokeLinecap="round"
      />
      <circle cx="7.5" cy="9" r="1.5" fill="var(--accent)" />
      <path d="M11 9H14" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

export function App() {
  const { themeId, theme, setThemeId, toggleTheme } = useTheme();
  const { fontSize, setFontSize } = useFontSize();

  const [boards, setBoards] = useState<BoardConfig[]>([]);
  const [selectedSlug, setSelectedSlug] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<BoardSnapshot | null>(null);
  const [catchUp, setCatchUp] = useState<CatchUpReport | null>(null);
  const [coverageAttentionCount, setCoverageAttentionCount] = useState(0);
  const [activeLens, setActiveLens] = useState<string>('brief');
  const [globalDepth, setGlobalDepth] = useState<DepthLevel>(1);

  const [loading, setLoading] = useState(true);
  const [authenticated, setAuthenticated] = useState(false);
  const [authExpired, setAuthExpired] = useState(false);
  const [sseConnected, setSseConnected] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [seedingDemo, setSeedingDemo] = useState(false);

  // Studio drawers, modals & 2-way annotator state
  const [packModal, setPackModal] = useState<'export' | 'import' | null>(null);
  const [showNewBoard, setShowNewBoard] = useState(false);
  const [newBoardTitle, setNewBoardTitle] = useState('');
  const [newBoardDesc, setNewBoardDesc] = useState('');
  const [newBoardParent, setNewBoardParent] = useState('');
  const [newBoardPaths, setNewBoardPaths] = useState('');

  const [regionMode, setRegionMode] = useState(false);
  const [runners, setRunners] = useState<RunnersResponse | null>(null);
  const [notesDrawerOpen, setNotesDrawerOpen] = useState(false);
  const [notesFilter, setNotesFilter] = useState<'all' | 'question' | 'change_request' | 'note'>('all');
  const [focusAnnotationId, setFocusAnnotationId] = useState<string | null>(null);
  const [referenceDrawerOpen, setReferenceDrawerOpen] = useState(false);
  const [referenceTarget, setReferenceTarget] = useState<MediaJumpTarget | null>(null);
  const [inspectedDecisionId, setInspectedDecisionId] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);

  const moreMenuRef = useRef<HTMLDivElement | null>(null);
  const selectedSlugRef = useRef<string | null>(null);
  const boardLoadGenRef = useRef<number>(0);
  selectedSlugRef.current = selectedSlug;

  const navigateLens = useCallback((lens: string) => {
    const normalized = lens === 'board' ? 'brief' : lens;
    const valid = VALID_LENSES.has(normalized) ? normalized : 'brief';
    setReferenceDrawerOpen(false);
    setActiveLens(valid);
  }, []);

  const boardOptions = useMemo(() => buildBoardTreeOptions(boards), [boards]);

  useEffect(() => {
    setAuthExpiredHandler(() => {
      setAuthenticated(false);
      setAuthExpired(true);
    });
    return () => setAuthExpiredHandler(null);
  }, []);

  const loadBoard = useCallback(async (slug: string) => {
    // Ignore late refresh calls for non-selected boards before bumping request generation
    if (selectedSlugRef.current !== slug) return;
    const reqGen = ++boardLoadGenRef.current;
    const isCurrentRequest = () =>
      reqGen === boardLoadGenRef.current && selectedSlugRef.current === slug;

    try {
      const [snap, report] = await Promise.all([
        api.getBoard(slug),
        api.getCatchUp(slug),
      ]);
      if (!isCurrentRequest()) return;
      setSnapshot(snap);
      setCatchUp(report);
      setError(null);
      api
        .getRunners(slug)
        .then((res) => {
          if (isCurrentRequest()) setRunners(res);
        })
        .catch(() => {});
      api
        .getCoverage(slug)
        .then((rows) => {
          if (isCurrentRequest()) {
            setCoverageAttentionCount(rows.length);
          }
        })
        .catch(() => {
          if (isCurrentRequest()) setCoverageAttentionCount(0);
        });
    } catch (err) {
      if (!isCurrentRequest()) return;
      if (err instanceof AuthExpiredError) {
        setAuthenticated(false);
        setAuthExpired(true);
      } else {
        setError(err instanceof Error ? err.message : String(err));
      }
    }
  }, []);

  const loadWorkspace = useCallback(async () => {
    setLoading(true);
    try {
      await api.initSession();
      setAuthenticated(true);
      const { boards: list, defaultBoard } = await api.listBoards();
      setBoards(list);
      const nextSlug = pickInitialBoardSlug(list, selectedSlugRef.current, defaultBoard);
      if (nextSlug !== selectedSlugRef.current) {
        setRegionMode(false);
        setPackModal(null);
        setInspectedDecisionId(null);
        setNotesDrawerOpen(false);
        setFocusAnnotationId(null);
        setReferenceDrawerOpen(false);
        setReferenceTarget(null);
        setHistoryOpen(false);
      }
      selectedSlugRef.current = nextSlug;
      setSelectedSlug(nextSlug);
      if (nextSlug) {
        await loadBoard(nextSlug);
      } else {
        setSnapshot(null);
        setCatchUp(null);
      }
      setAuthExpired(false);
    } catch (err) {
      if (err instanceof AuthExpiredError) {
        setAuthenticated(false);
        setAuthExpired(true);
      } else {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setLoading(false);
    }
  }, [loadBoard]);

  useEffect(() => {
    void loadWorkspace();
  }, [loadWorkspace]);

  // Live SSE reload on backend / CLI / MCP / file changes (wait for session cookie before subscribing)
  useEffect(() => {
    if (!authenticated || authExpired) return;
    const es = new EventSource('/api/events');
    const handleConnected = () => setSseConnected(true);
    const handleRefresh = () => {
      const slug = selectedSlugRef.current;
      if (slug) {
        void loadBoard(slug);
      }
      api
        .listBoards()
        .then((res) => setBoards(res.boards))
        .catch(() => {});
    };
    es.onopen = handleConnected;
    es.onerror = () => setSseConnected(false);
    es.addEventListener('connected', handleConnected);
    es.addEventListener('board.changed', handleRefresh);
    es.addEventListener('board.created', handleRefresh);
    es.addEventListener('fs.changed', handleRefresh);
    return () => {
      es.close();
      setSseConnected(false);
    };
  }, [authenticated, authExpired, loadBoard]);

  // Close mobile More menu on outside click / Escape
  useEffect(() => {
    if (!moreMenuOpen) return;
    const onDown = (e: PointerEvent) => {
      if (!moreMenuRef.current?.contains(e.target as Node)) {
        setMoreMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMoreMenuOpen(false);
    };
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [moreMenuOpen]);

  // Global keyboard shortcuts:
  // Cmd/Ctrl+K palette | ] / [ (or Cmd+Shift+. / Cmd+Shift+,) zoom depth IN / OUT
  // 1 Board | 2 Sessions | 3 Reference Material Sheet | 4 Catch up | A Annotate Region
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isTyping =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen((v) => !v);
        return;
      }

      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.code === 'Period') {
        e.preventDefault();
        setGlobalDepth((d) => Math.min(3, d + 1) as DepthLevel);
        return;
      }

      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.code === 'Comma') {
        e.preventDefault();
        setGlobalDepth((d) => Math.max(1, d - 1) as DepthLevel);
        return;
      }

      if (isTyping || e.metaKey || e.ctrlKey || e.altKey || paletteOpen || packModal || showNewBoard) {
        return;
      }

      if (e.key === '1') {
        setReferenceDrawerOpen(false);
        setActiveLens('brief');
      } else if (e.key === '2') {
        setReferenceDrawerOpen(false);
        setActiveLens('sessions');
      } else if (e.key === '3') {
        setReferenceDrawerOpen((v) => !v);
      } else if (e.key === '4') {
        setReferenceDrawerOpen(false);
        setActiveLens('catchup');
      } else if (e.key === ']') {
        e.preventDefault();
        setGlobalDepth((d) => Math.min(3, d + 1) as DepthLevel);
      } else if (e.key === '[') {
        e.preventDefault();
        setGlobalDepth((d) => Math.max(1, d - 1) as DepthLevel);
      } else if (e.key.toLowerCase() === 'a' && snapshot) {
        e.preventDefault();
        setRegionMode((v) => !v);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [paletteOpen, packModal, showNewBoard, snapshot]);

  const handleSelectBoard = (slug: string) => {
    selectedSlugRef.current = slug;
    writeStoredBoardSlug(slug);
    setSelectedSlug(slug);
    setRegionMode(false);
    setPackModal(null);
    setInspectedDecisionId(null);
    setNotesDrawerOpen(false);
    setFocusAnnotationId(null);
    setReferenceDrawerOpen(false);
    setReferenceTarget(null);
    setHistoryOpen(false);
    setSnapshot((prev) => (prev?.config.slug === slug ? prev : null));
    setCatchUp(null);
    setCoverageAttentionCount(0);
    void loadBoard(slug);
  };

  const handleCreateBoard = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newBoardTitle.trim()) return;
    const paths = newBoardPaths
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const created = await api.createBoard({
      title: newBoardTitle.trim(),
      description: newBoardDesc.trim(),
      ...(newBoardParent ? { parentBoard: newBoardParent } : {}),
      ...(paths.length > 0 ? { paths } : {}),
    });
    setNewBoardTitle('');
    setNewBoardDesc('');
    setNewBoardParent('');
    setNewBoardPaths('');
    setShowNewBoard(false);
    const { boards: updatedBoards } = await api.listBoards();
    setBoards(updatedBoards);
    handleSelectBoard(created.slug);
  };

  const handleSeedDemo = async () => {
    setSeedingDemo(true);
    try {
      const snap = await api.seedDemo();
      const { boards: updatedBoards } = await api.listBoards();
      setBoards(updatedBoards);
      selectedSlugRef.current = snap.config.slug;
      setSelectedSlug(snap.config.slug);
      await loadBoard(snap.config.slug);
    } finally {
      setSeedingDemo(false);
    }
  };

  const handleOpenReference = (target?: MediaJumpTarget | null) => {
    setReferenceTarget(target ?? null);
    setReferenceDrawerOpen(true);
  };

  const handleOpenNote = (annotationId: string) => {
    setNotesFilter('all');
    setFocusAnnotationId(annotationId);
    setNotesDrawerOpen(true);
  };

  const behindSessions = snapshot?.drift.driftedSessions.length ?? 0;
  const staleArtifacts = snapshot?.drift.staleArtifacts.length ?? 0;
  const totalDrift = behindSessions + staleArtifacts;
  const runningAnnotations = (snapshot?.annotations ?? []).filter((a) => a.status === 'running').length;
  const failedAnnotations = (snapshot?.annotations ?? []).filter((a) => a.status === 'error').length;
  const catchUpDecisionsCount = catchUp?.decisionsChanged.length ?? 0;
  const catchUpStaleCount = catchUp?.staleArtifacts.length ?? 0;
  const catchUpReviewCount = catchUp?.hasUnseen
    ? Math.max(catchUpStaleCount, coverageAttentionCount)
    : catchUpStaleCount;
  const catchUpAttentionCount = catchUpDecisionsCount + catchUpReviewCount;

  if (authExpired) {
    return (
      <div className="cd-app-shell min-h-screen flex items-center justify-center p-6">
        <div className="cd-card max-w-md w-full rounded-xl p-6 space-y-4 text-center">
          <div className="w-10 h-10 rounded-full bg-[var(--accent-soft)] border border-[var(--accent-border)] text-[var(--accent-ink)] flex items-center justify-center mx-auto">
            <Lock className="w-5 h-5" />
          </div>
          <div className="space-y-1.5">
            <h1 className="text-base font-semibold text-[var(--ink)]">Session expired</h1>
            <p className="text-xs text-[var(--ink-2)] leading-relaxed">
              ContextDeck requires a fresh single-use launch URL from your local terminal.
            </p>
          </div>
          <pre className="cd-well rounded-lg px-3 py-2 text-xs font-mono text-[var(--ink)]">
            cdeck open
          </pre>
        </div>
      </div>
    );
  }

  return (
    <div className="cd-app-shell min-h-screen flex max-w-full overflow-x-clip">
      {/* ── COLLAPSED 56px ICON-ONLY LEFT RAIL (DESKTOP) ── */}
      <aside
        aria-label="Primary navigation"
        className="hidden sm:flex w-14 shrink-0 sticky top-0 h-screen flex-col items-center justify-between py-3 bg-[var(--surface)] border-r border-[var(--border)] select-none z-30"
      >
        <div className="flex flex-col items-center gap-2">
          <Tooltip
            title="ContextDeck"
            content="Main visual board: Architecture, Depth Brief, and Reference Material. Shortcut: 1"
            placement="right"
          >
            <button
              type="button"
              data-lens="brief"
              data-active={activeLens === 'brief' && !referenceDrawerOpen ? 'true' : 'false'}
              onClick={() => navigateLens('brief')}
              aria-label="ContextDeck Board"
              className="w-9 h-9 rounded-lg flex items-center justify-center transition"
              style={{
                background: activeLens === 'brief' && !referenceDrawerOpen ? 'var(--accent-soft)' : 'transparent',
                color: activeLens === 'brief' && !referenceDrawerOpen ? 'var(--accent-ink)' : 'var(--ink)',
              }}
            >
              <ContextDeckMark />
            </button>
          </Tooltip>

          <Tooltip
            title="Search · ⌘K"
            content="Jump to boards, decisions, tasks, themes, or Web Chat Bridge."
            placement="right"
          >
            <button
              type="button"
              onClick={() => setPaletteOpen(true)}
              aria-label="Search (Cmd+K)"
              className="w-9 h-9 rounded-lg flex items-center justify-center text-[var(--ink-2)] hover:text-[var(--ink)] hover:bg-[var(--surface-2)] transition"
            >
              <Search className="w-4 h-4" />
            </button>
          </Tooltip>

          <div className="w-6 border-t border-[var(--border)] my-0.5" />

          <Tooltip
            title="Sessions"
            content={
              behindSessions > 0
                ? `${behindSessions} local session(s) behind current decisions. Shortcut: 2`
                : 'Live session graph, local discovery, and auto-backfill. Shortcut: 2'
            }
            placement="right"
          >
            <button
              type="button"
              data-lens="sessions"
              data-active={activeLens === 'sessions' && !referenceDrawerOpen ? 'true' : 'false'}
              onClick={() => navigateLens('sessions')}
              aria-label="Sessions"
              className="relative w-9 h-9 rounded-lg flex items-center justify-center transition"
              style={{
                background: activeLens === 'sessions' && !referenceDrawerOpen ? 'var(--accent-soft)' : 'transparent',
                color: activeLens === 'sessions' && !referenceDrawerOpen ? 'var(--accent-ink)' : 'var(--ink-2)',
              }}
            >
              <GitBranch className="w-4 h-4" />
              {behindSessions > 0 && (
                <span className="absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-[var(--warn)]" />
              )}
            </button>
          </Tooltip>

          <Tooltip
            title="Reference Material"
            content="Slide in videos, cheat sheets, saved Q&A, and mastery quizzes from the right without leaving your board. Shortcut: 3"
            placement="right"
          >
            <button
              type="button"
              onClick={() => setReferenceDrawerOpen((v) => !v)}
              aria-label="Reference Material"
              className="relative w-9 h-9 rounded-lg flex items-center justify-center transition"
              style={{
                background: referenceDrawerOpen ? 'var(--accent-soft)' : 'transparent',
                color: referenceDrawerOpen ? 'var(--accent-ink)' : 'var(--ink-2)',
              }}
            >
              <BookOpen className="w-4 h-4" />
              {staleArtifacts > 0 && (
                <span className="absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-[var(--warn)]" />
              )}
            </button>
          </Tooltip>

          <Tooltip
            title="Catch up"
            content={
              catchUpAttentionCount > 0
                ? `${[
                    catchUpDecisionsCount > 0
                      ? `${catchUpDecisionsCount} decision change(s)`
                      : null,
                    catchUpReviewCount > 0
                      ? `${catchUpReviewCount} artifact(s) needing review`
                      : null,
                  ]
                    .filter(Boolean)
                    .join(' and ')} since you last looked. Shortcut: 4`
                : 'All caught up. Review decision changes or outdated artifacts anytime. Shortcut: 4'
            }
            placement="right"
          >
            <button
              type="button"
              data-lens="catchup"
              data-active={activeLens === 'catchup' && !referenceDrawerOpen ? 'true' : 'false'}
              onClick={() => navigateLens('catchup')}
              aria-label="Catch up"
              className="relative w-9 h-9 rounded-lg flex items-center justify-center transition"
              style={{
                background: activeLens === 'catchup' && !referenceDrawerOpen ? 'var(--accent-soft)' : 'transparent',
                color: activeLens === 'catchup' && !referenceDrawerOpen ? 'var(--accent-ink)' : 'var(--ink-2)',
              }}
            >
              <Sparkles className="w-4 h-4" />
              {catchUpAttentionCount > 0 && (
                <span className="absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-[var(--accent)]" />
              )}
            </button>
          </Tooltip>

          <div className="w-6 border-t border-[var(--border)] my-0.5" />

          {snapshot && (
            <>
              <Tooltip
                title="Annotate Region · A"
                content={`Highlight text or press A to drag a box anywhere (even inside drawers) to pin a board note, ask Q&A, or request a change via ${runners?.autoDetected ?? 'local runner'}.`}
                placement="right"
              >
                <button
                  type="button"
                  onClick={() => setRegionMode((v) => !v)}
                  aria-label="Annotate Region (A)"
                  className={`w-9 h-9 rounded-lg flex items-center justify-center transition ${
                    regionMode ? 'cd-btn-primary ring-2 ring-[var(--accent-border)]' : 'cd-btn-primary'
                  }`}
                >
                  <MessageSquarePlus className="w-4 h-4" />
                </button>
              </Tooltip>

              <Tooltip
                title="Notes & Agent Inbox"
                content={
                  failedAnnotations > 0
                    ? `${failedAnnotations} agent request(s) failed. Click to review or retry.`
                    : 'View your pinned board notes, Q&A chats, and change requests in a resizable right-side drawer.'
                }
                placement="right"
              >
                <button
                  type="button"
                  onClick={() => {
                    setNotesFilter('all');
                    setFocusAnnotationId(null);
                    setNotesDrawerOpen(true);
                  }}
                  aria-label="Notes & Agent Inbox"
                  className="relative w-9 h-9 rounded-lg flex items-center justify-center border border-[var(--border)] bg-[var(--surface-2)] text-[var(--ink-2)] hover:text-[var(--ink)] hover:border-[var(--border-strong)] transition"
                >
                  {runningAnnotations > 0 ? (
                    <Loader2 className="w-4 h-4 animate-spin text-[var(--accent-ink)]" />
                  ) : (
                    <Inbox className="w-4 h-4" />
                  )}
                  {failedAnnotations > 0 && runningAnnotations === 0 && (
                    <span className="absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-[var(--danger)]" />
                  )}
                </button>
              </Tooltip>
            </>
          )}
        </div>

        {/* Bottom: Revision History + Theme Picker + Light/Dark Toggle */}
        <div className="flex flex-col items-center gap-2">
          {snapshot && (
            <Tooltip
              title={`Revision History (rev ${snapshot.config.revision})`}
              content={
                totalDrift > 0
                  ? `${sseConnected ? 'Live sync connected.' : 'Reconnecting...'} ${totalDrift} item(s) out of sync. Click to view revision log.`
                  : `${sseConnected ? 'Live sync connected.' : 'Reconnecting...'} Click to inspect revision history.`
              }
              placement="right"
            >
              <button
                type="button"
                onClick={() => setHistoryOpen(true)}
                aria-label="Revision History"
                className="relative w-9 h-9 rounded-lg flex items-center justify-center text-[var(--ink-2)] hover:text-[var(--ink)] hover:bg-[var(--surface-2)] transition"
              >
                <Clock className="w-4 h-4" />
                <span
                  className="absolute bottom-1.5 right-1.5 w-2 h-2 rounded-full border border-[var(--surface)]"
                  style={{ backgroundColor: sseConnected ? 'var(--ok)' : 'var(--warn)' }}
                />
              </button>
            </Tooltip>
          )}

          <ThemePicker
            themeId={themeId}
            onSelectTheme={setThemeId}
            fontSize={fontSize}
            onSelectFontSize={setFontSize}
            compact
            placement="up"
          />

          <button
            type="button"
            aria-label="Toggle theme"
            onClick={toggleTheme}
            className="w-9 h-9 rounded-lg flex items-center justify-center text-[var(--ink-2)] hover:text-[var(--ink)] hover:bg-[var(--surface-2)] transition"
            title={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
          >
            {theme === 'dark' ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
          </button>
        </div>
      </aside>

      {/* ── MAIN WORKSPACE STAGE ── */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Compact Mobile Top Bar (390px phone ready, hidden on sm+ desktop) */}
        <header className="sm:hidden sticky top-0 z-30 h-12 px-3 flex items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--surface)]">
          <div className="flex items-center gap-2 min-w-0">
            <button
              type="button"
              onClick={() => navigateLens('brief')}
              aria-label="ContextDeck Board"
              className="w-8 h-8 rounded-lg flex items-center justify-center text-[var(--ink)] shrink-0"
            >
              <ContextDeckMark />
            </button>
            {boards.length > 0 ? (
              <select
                aria-label="Select board"
                value={selectedSlug ?? ''}
                onChange={(e) => handleSelectBoard(e.target.value)}
                className="cd-input rounded-lg px-2 py-1 text-xs font-medium max-w-[165px] truncate"
              >
                {boardOptions.map((opt) => (
                  <option key={opt.board.slug} value={opt.board.slug}>
                    {opt.label}
                  </option>
                ))}
              </select>
            ) : (
              <span className="text-xs font-semibold truncate text-[var(--ink)]">ContextDeck</span>
            )}
          </div>

          <div className="flex items-center gap-1 shrink-0">
            {snapshot && (
              <>
                <button
                  type="button"
                  onClick={() => handleOpenReference(null)}
                  aria-label="Reference Material"
                  className="cd-btn-ghost p-1.5 rounded-lg"
                >
                  <BookOpen className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setNotesFilter('all');
                    setFocusAnnotationId(null);
                    setNotesDrawerOpen(true);
                  }}
                  aria-label="Notes & Agent Inbox"
                  className="cd-btn-ghost p-1.5 rounded-lg"
                >
                  <Inbox className="w-4 h-4" />
                </button>
              </>
            )}

            <div ref={moreMenuRef} className="relative">
              <button
                type="button"
                aria-label="More actions"
                onClick={() => setMoreMenuOpen((v) => !v)}
                className="cd-btn-secondary p-1.5 rounded-lg"
              >
                <MoreHorizontal className="w-4 h-4" />
              </button>

              {moreMenuOpen && (
                <div
                  className="absolute right-0 top-full mt-1.5 w-52 cd-card rounded-xl p-1.5 space-y-0.5 z-50"
                  style={{ boxShadow: 'var(--shadow-modal)' }}
                >
                  {snapshot && (
                    <>
                      <button
                        type="button"
                        onClick={() => {
                          setMoreMenuOpen(false);
                          navigateLens('brief');
                        }}
                        className="cd-btn-ghost w-full flex items-center gap-2 px-3 py-2 rounded-lg text-xs text-left"
                      >
                        <Layers className="w-3.5 h-3.5" /> Board
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setMoreMenuOpen(false);
                          navigateLens('sessions');
                        }}
                        className="cd-btn-ghost w-full flex items-center gap-2 px-3 py-2 rounded-lg text-xs text-left"
                      >
                        <GitBranch className="w-3.5 h-3.5" /> Sessions
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setMoreMenuOpen(false);
                          navigateLens('catchup');
                        }}
                        className="cd-btn-ghost w-full flex items-center gap-2 px-3 py-2 rounded-lg text-xs text-left"
                      >
                        <Sparkles className="w-3.5 h-3.5" /> Catch up
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setMoreMenuOpen(false);
                          navigateLens('decisions');
                        }}
                        className="cd-btn-ghost w-full flex items-center gap-2 px-3 py-2 rounded-lg text-xs text-left"
                      >
                        <Network className="w-3.5 h-3.5" /> Architecture &amp; Decisions
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setMoreMenuOpen(false);
                          navigateLens('tasks');
                        }}
                        className="cd-btn-ghost w-full flex items-center gap-2 px-3 py-2 rounded-lg text-xs text-left"
                      >
                        <Kanban className="w-3.5 h-3.5" /> Tasks
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setMoreMenuOpen(false);
                          navigateLens('media');
                        }}
                        className="cd-btn-ghost w-full flex items-center gap-2 px-3 py-2 rounded-lg text-xs text-left"
                      >
                        <PlayCircle className="w-3.5 h-3.5" /> Media &amp; Mastery
                      </button>
                      <div className="my-1 border-t border-[var(--border)]" />
                      <button
                        type="button"
                        onClick={() => {
                          setMoreMenuOpen(false);
                          setRegionMode((v) => !v);
                        }}
                        className="cd-btn-ghost w-full flex items-center gap-2 px-3 py-2 rounded-lg text-xs text-left"
                      >
                        <MessageSquarePlus className="w-3.5 h-3.5 text-[var(--accent-ink)]" />{' '}
                        {regionMode ? 'Exit Annotate Mode' : 'Annotate Region'}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setMoreMenuOpen(false);
                          setPackModal('export');
                        }}
                        className="cd-btn-ghost w-full flex items-center gap-2 px-3 py-2 rounded-lg text-xs text-left"
                      >
                        <ClipboardCopy className="w-3.5 h-3.5" /> Copy Context Pack
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setMoreMenuOpen(false);
                          setPackModal('import');
                        }}
                        className="cd-btn-ghost w-full flex items-center gap-2 px-3 py-2 rounded-lg text-xs text-left"
                      >
                        <Upload className="w-3.5 h-3.5" /> Paste Update
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setMoreMenuOpen(false);
                          setHistoryOpen(true);
                        }}
                        className="cd-btn-ghost w-full flex items-center gap-2 px-3 py-2 rounded-lg text-xs text-left"
                      >
                        <Clock className="w-3.5 h-3.5" /> Revision History
                      </button>
                      <div className="my-1 border-t border-[var(--border)]" />
                    </>
                  )}
                  <div className="px-2 py-1.5 space-y-1">
                    <div className="text-[10px] font-mono uppercase tracking-wider text-[var(--muted)] font-semibold">
                      Font Size
                    </div>
                    <div className="grid grid-cols-4 gap-1">
                      {FONT_SIZES.map((f) => {
                        const active = f.id === fontSize;
                        return (
                          <button
                            key={f.id}
                            type="button"
                            onClick={() => setFontSize(f.id)}
                            className="px-1 py-1 rounded-md border text-[10px] font-mono font-medium transition"
                            style={
                              active
                                ? {
                                    background: 'var(--accent)',
                                    borderColor: 'var(--accent)',
                                    color: 'var(--accent-fg)',
                                  }
                                : {
                                    background: 'var(--surface-2)',
                                    borderColor: 'var(--border)',
                                    color: 'var(--ink-2)',
                                  }
                            }
                          >
                            {f.shortLabel}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      toggleTheme();
                      setMoreMenuOpen(false);
                    }}
                    className="cd-btn-ghost w-full flex items-center gap-2 px-3 py-2 rounded-lg text-xs text-left"
                  >
                    {theme === 'dark' ? (
                      <>
                        <Sun className="w-3.5 h-3.5" /> Light theme
                      </>
                    ) : (
                      <>
                        <Moon className="w-3.5 h-3.5" /> Dark theme
                      </>
                    )}
                  </button>
                </div>
              )}
            </div>
          </div>
        </header>

        {/* Main Content Stage */}
        <main className="flex-1 w-full max-w-[1520px] mx-auto px-4 sm:px-7 py-5 min-w-0">
          {loading ? (
            <div className="py-24 text-center text-xs text-[var(--muted)] font-mono">Loading...</div>
          ) : error ? (
            <div className="cd-card max-w-lg mx-auto rounded-xl p-5 border-[var(--danger-border)] text-xs text-[var(--danger)] space-y-3">
              <div>{error}</div>
              <button
                type="button"
                onClick={() => void loadWorkspace()}
                className="cd-btn-secondary px-3 py-1.5 rounded-lg text-xs"
              >
                Retry
              </button>
            </div>
          ) : !snapshot && selectedSlug && boards.length > 0 ? (
            <div className="py-24 text-center text-sm text-[var(--muted)]">
              Loading board...
            </div>
          ) : !snapshot ? (
            <div className="cd-card max-w-lg mx-auto rounded-xl p-8 text-center space-y-4">
              <Layers className="w-8 h-8 text-[var(--accent-ink)] mx-auto" />
              <div className="space-y-1">
                <h2 className="text-base font-semibold text-[var(--ink)]">No boards initialized yet</h2>
                <p className="text-xs text-[var(--ink-2)]">
                  Create your first board or load the interactive demo workspace to explore ContextDeck.
                </p>
              </div>
              <div className="flex items-center justify-center gap-2.5 pt-1">
                <button
                  type="button"
                  onClick={() => setShowNewBoard(true)}
                  className="cd-btn-secondary px-3.5 py-2 rounded-lg text-xs"
                >
                  Create Board
                </button>
                <button
                  type="button"
                  disabled={seedingDemo}
                  onClick={() => void handleSeedDemo()}
                  className="cd-btn-primary px-3.5 py-2 rounded-lg text-xs"
                >
                  {seedingDemo ? 'Loading Demo...' : 'Load Demo Board'}
                </button>
              </div>
            </div>
          ) : activeLens === 'catchup' && catchUp ? (
            <CatchUpLens
              key={snapshot.config.slug}
              boardSlug={snapshot.config.slug}
              catchUp={catchUp}
              onSelectDecision={setInspectedDecisionId}
              onUpdated={() => void loadBoard(snapshot.config.slug)}
            />
          ) : activeLens === 'brief' ? (
            <BoardLens
              key={snapshot.config.slug}
              boards={boards}
              snapshot={snapshot}
              theme={theme}
              themeId={themeId}
              globalDepth={globalDepth}
              onSelectBoard={handleSelectBoard}
              onChangeGlobalDepth={setGlobalDepth}
              onRefresh={() => void loadBoard(snapshot.config.slug)}
              onInspectDecision={(id) => setInspectedDecisionId(id)}
              onNavigateLens={navigateLens}
              onOpenReference={handleOpenReference}
              onOpenNote={handleOpenNote}
            />
          ) : activeLens === 'sessions' ? (
            <Suspense
              fallback={
                <div className="py-20 text-center text-xs text-[var(--muted)]">
                  Loading sessions graph...
                </div>
              }
            >
              <SessionsLensLazy
                key={snapshot.config.slug}
                snapshot={snapshot}
                onRefresh={() => void loadBoard(snapshot.config.slug)}
                onInspectDecision={(id) => setInspectedDecisionId(id)}
                onNavigateLens={navigateLens}
                onOpenReference={handleOpenReference}
                onOpenNote={handleOpenNote}
              />
            </Suspense>
          ) : activeLens === 'decisions' ? (
            <DecisionsCanvasLens
              key={snapshot.config.slug}
              snapshot={snapshot}
              theme={theme}
              themeId={themeId}
              onRefresh={() => void loadBoard(snapshot.config.slug)}
              onInspectDecision={(id) => setInspectedDecisionId(id)}
            />
          ) : activeLens === 'tasks' ? (
            <TasksLens
              key={snapshot.config.slug}
              snapshot={snapshot}
              onRefresh={() => void loadBoard(snapshot.config.slug)}
              onInspectDecision={(id) => setInspectedDecisionId(id)}
            />
          ) : activeLens === 'media' ? (
            <MediaMasteryLens
              key={snapshot.config.slug}
              snapshot={snapshot}
              onRefresh={() => void loadBoard(snapshot.config.slug)}
              onInspectDecision={(id) => setInspectedDecisionId(id)}
            />
          ) : null}
        </main>
      </div>

      {/* 2-Way Highlight & Region Annotator Layer (works everywhere, including drawers) */}
      {snapshot && selectedSlug === snapshot.config.slug && (
        <AnnotatorLayer
          key={snapshot.config.slug}
          boardSlug={snapshot.config.slug}
          activeLens={referenceDrawerOpen ? 'media' : activeLens}
          regionMode={regionMode}
          runners={runners}
          onExitRegionMode={() => setRegionMode(false)}
          onSubmitted={(kind) => {
            void loadBoard(snapshot.config.slug);
            if (kind === 'question' || kind === 'change_request') {
              setNotesFilter(kind);
              setNotesDrawerOpen(true);
            }
          }}
        />
      )}

      {/* Slide-in Studio Drawers */}
      {snapshot && selectedSlug === snapshot.config.slug && (
        <>
          <AnnotationsDrawer
            key={`notes-${snapshot.config.slug}`}
            open={notesDrawerOpen}
            snapshot={snapshot}
            initialFilter={notesFilter}
            focusAnnotationId={focusAnnotationId}
            onClose={() => {
              setNotesDrawerOpen(false);
              setFocusAnnotationId(null);
            }}
            onRefresh={() => void loadBoard(snapshot.config.slug)}
            onNavigateLens={navigateLens}
            onOpenReference={handleOpenReference}
          />

          <ReferenceSheetDrawer
            key={`ref-${snapshot.config.slug}`}
            open={referenceDrawerOpen}
            snapshot={snapshot}
            initialSelection={referenceTarget}
            onClose={() => setReferenceDrawerOpen(false)}
            onRefresh={() => void loadBoard(snapshot.config.slug)}
            onInspectDecision={(id) => setInspectedDecisionId(id)}
          />

          <DecisionDrawer
            key={`dec-${snapshot.config.slug}`}
            snapshot={snapshot}
            decisionId={inspectedDecisionId}
            onClose={() => setInspectedDecisionId(null)}
            onSelectDecision={(id) => setInspectedDecisionId(id)}
            onNavigateLens={(lens) => {
              setInspectedDecisionId(null);
              navigateLens(lens);
            }}
            onOpenReference={handleOpenReference}
            onRefresh={() => void loadBoard(snapshot.config.slug)}
          />

          <HistoryDrawer
            key={`hist-${snapshot.config.slug}`}
            open={historyOpen}
            snapshot={snapshot}
            onClose={() => setHistoryOpen(false)}
          />
        </>
      )}

      {/* Command Palette (Cmd+K) */}
      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        boards={boards}
        snapshot={snapshot}
        theme={theme}
        themeId={themeId}
        fontSize={fontSize}
        onSelectBoard={handleSelectBoard}
        onNavigateLens={navigateLens}
        onOpenReference={(target) => handleOpenReference(target ?? null)}
        onCreateBoard={() => setShowNewBoard(true)}
        onInspectDecision={(id) => setInspectedDecisionId(id)}
        onOpenPack={(mode) => setPackModal(mode)}
        onToggleTheme={toggleTheme}
        onSelectTheme={setThemeId}
        onSelectFontSize={setFontSize}
      />

      {/* Context Pack Export / Import Modal */}
      {packModal && selectedSlug && (
        <ContextPackModal
          key={selectedSlug}
          boardSlug={selectedSlug}
          initialMode={packModal}
          onClose={() => setPackModal(null)}
          onApplied={() => void loadBoard(selectedSlug)}
        />
      )}

      {/* New Board Modal */}
      {showNewBoard && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
          onClick={() => setShowNewBoard(false)}
        >
          <form
            onSubmit={handleCreateBoard}
            onClick={(e) => e.stopPropagation()}
            className="cd-card w-full max-w-md rounded-xl p-5 space-y-4"
            style={{ boxShadow: 'var(--shadow-modal)' }}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-[var(--ink)]">Create Board</h3>
              <button
                type="button"
                onClick={() => setShowNewBoard(false)}
                className="cd-btn-ghost p-1 rounded"
                aria-label="Close"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="space-y-3">
              <div>
                <label className="block text-xs font-medium text-[var(--ink-2)] mb-1">Title</label>
                <input
                  required
                  value={newBoardTitle}
                  onChange={(e) => setNewBoardTitle(e.target.value)}
                  placeholder="e.g. Realtime Sync v2"
                  className="cd-input w-full rounded-lg px-3 py-2 text-xs"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-[var(--ink-2)] mb-1">
                  Description
                </label>
                <input
                  value={newBoardDesc}
                  onChange={(e) => setNewBoardDesc(e.target.value)}
                  placeholder="Short board summary"
                  className="cd-input w-full rounded-lg px-3 py-2 text-xs"
                />
              </div>
              {boards.length > 0 && (
                <div>
                  <label className="block text-xs font-medium text-[var(--ink-2)] mb-1">
                    Parent Board (optional)
                  </label>
                  <select
                    value={newBoardParent}
                    onChange={(e) => setNewBoardParent(e.target.value)}
                    className="cd-input w-full rounded-lg px-2.5 py-2 text-xs"
                  >
                    <option value="">None (top-level)</option>
                    {boardOptions.map((opt) => (
                      <option key={opt.board.slug} value={opt.board.slug}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>
              )}
              <div>
                <label className="block text-xs font-medium text-[var(--ink-2)] mb-1">
                  Path Globs (optional, comma separated)
                </label>
                <input
                  value={newBoardPaths}
                  onChange={(e) => setNewBoardPaths(e.target.value)}
                  placeholder="packages/web/**, apps/mobile/**"
                  className="cd-input w-full rounded-lg px-3 py-2 text-xs"
                />
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowNewBoard(false)}
                className="cd-btn-ghost px-3 py-1.5 rounded-lg text-xs"
              >
                Cancel
              </button>
              <button type="submit" className="cd-btn-primary px-4 py-1.5 rounded-lg text-xs">
                Create Board
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}

export default App;
