import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BookOpen,
  ClipboardCopy,
  Clock,
  Compass,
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
import { useTheme } from './theme';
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

const LENS_TABS: Array<{
  id: string;
  label: string;
  shortLabel: string;
  icon: typeof Compass;
}> = [
  { id: 'catchup', label: 'Catch up', shortLabel: 'Catch up', icon: Inbox },
  { id: 'brief', label: 'Brief', shortLabel: 'Brief', icon: Compass },
  { id: 'sessions', label: 'Sessions', shortLabel: 'Sessions', icon: GitBranch },
  { id: 'decisions', label: 'Architecture & Decisions', shortLabel: 'Architecture', icon: Network },
  { id: 'tasks', label: 'Tasks', shortLabel: 'Tasks', icon: Kanban },
  { id: 'media', label: 'Media & Mastery', shortLabel: 'Media', icon: PlayCircle },
];

export function App() {
  const { themeId, theme, setThemeId, toggleTheme } = useTheme();

  const [boards, setBoards] = useState<BoardConfig[]>([]);
  const [selectedSlug, setSelectedSlug] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<BoardSnapshot | null>(null);
  const [catchUp, setCatchUp] = useState<CatchUpReport | null>(null);
  const [activeLens, setActiveLens] = useState<string>('catchup');
  const [globalDepth, setGlobalDepth] = useState<DepthLevel>(1);

  const [loading, setLoading] = useState(true);
  const [authenticated, setAuthenticated] = useState(false);
  const [authExpired, setAuthExpired] = useState(false);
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
  const initialLensChosenForSlugRef = useRef<string | null>(null);
  const userPickedLensRef = useRef<boolean>(false);
  const selectedSlugRef = useRef<string | null>(null);
  const boardLoadGenRef = useRef<number>(0);
  selectedSlugRef.current = selectedSlug;

  const navigateLens = useCallback((lens: string) => {
    const normalized = lens === 'board' ? 'brief' : lens;
    const valid = LENS_TABS.some((t) => t.id === normalized) ? normalized : 'brief';
    userPickedLensRef.current = true;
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

  const loadBoard = useCallback(async (slug: string, options?: { autoPickInitialLens?: boolean }) => {
    // P2 #20: Ignore late refresh calls for non-selected boards BEFORE bumping request generation
    // so a stale callback from board A can never invalidate board B's in-flight load.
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
      if (options?.autoPickInitialLens || initialLensChosenForSlugRef.current !== slug) {
        initialLensChosenForSlugRef.current = slug;
        if (options?.autoPickInitialLens || !userPickedLensRef.current) {
          setActiveLens(report.hasUnseen ? 'catchup' : 'brief');
        }
      }
      api
        .getRunners(slug)
        .then((res) => {
          if (isCurrentRequest()) setRunners(res);
        })
        .catch(() => {});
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
      const nextSlug =
        (selectedSlugRef.current && list.some((b) => b.slug === selectedSlugRef.current)
          ? selectedSlugRef.current
          : defaultBoard) ??
        list[0]?.slug ??
        null;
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
        await loadBoard(nextSlug, { autoPickInitialLens: true });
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

  // Live SSE reload on backend / CLI / MCP / file changes (wait for session cookie before subscribing!)
  useEffect(() => {
    if (!authenticated || authExpired) return;
    const es = new EventSource('/api/events');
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
    es.addEventListener('board.changed', handleRefresh);
    es.addEventListener('board.created', handleRefresh);
    es.addEventListener('fs.changed', handleRefresh);
    return () => {
      es.close();
    };
  }, [authenticated, authExpired, loadBoard]);

  // Close mobile More menu on outside click / Escape
  useEffect(() => {
    if (!moreMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (!moreMenuRef.current?.contains(e.target as Node)) {
        setMoreMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMoreMenuOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [moreMenuOpen]);

  // Global keyboard shortcuts: Cmd/Ctrl+K (Command Palette), Cmd+. / Cmd+, (Depth Zoom), A (Region Annotator)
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

      if ((e.metaKey || e.ctrlKey) && e.key === '.') {
        e.preventDefault();
        setGlobalDepth((d) => Math.min(3, d + 1) as DepthLevel);
        return;
      }

      if ((e.metaKey || e.ctrlKey) && e.key === ',') {
        e.preventDefault();
        setGlobalDepth((d) => Math.max(1, d - 1) as DepthLevel);
        return;
      }

      if (
        !isTyping &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        e.key.toLowerCase() === 'a' &&
        !paletteOpen &&
        !packModal &&
        !showNewBoard
      ) {
        e.preventDefault();
        setRegionMode((v) => !v);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [paletteOpen, packModal, showNewBoard]);

  const handleSelectBoard = (slug: string) => {
    // P2 #20 / Round 7 P2: Update active slug ref immediately & close ALL board-scoped overlays,
    // drawers, decision inspections, and drafts before loading target board.
    selectedSlugRef.current = slug;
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
    initialLensChosenForSlugRef.current = null;
    userPickedLensRef.current = false;
    void loadBoard(slug, { autoPickInitialLens: true });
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
      // Round 2 P2 #8: Keep selectedSlugRef synchronized before awaiting loadBoard so the stale-board guard keeps the result.
      selectedSlugRef.current = snap.config.slug;
      setSelectedSlug(snap.config.slug);
      initialLensChosenForSlugRef.current = null;
      await loadBoard(snap.config.slug, { autoPickInitialLens: true });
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

  const annotationsCount = snapshot?.annotations?.length ?? 0;
  const runningAnnotations = (snapshot?.annotations ?? []).filter((a) => a.status === 'running').length;
  const unseenCount = catchUp?.unseenCount ?? 0;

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
    <div className="cd-app-shell min-h-screen flex flex-col max-w-full overflow-x-clip">
      {/* Top Studio Header */}
      <header className="sticky top-0 z-30 border-b border-[var(--border)] bg-[var(--surface)]">
        <div className="max-w-[1480px] mx-auto px-3 sm:px-5 h-13 flex items-center justify-between gap-2 min-w-0">
          {/* Left: Brand + Board Tree Selector + Unseen Badge */}
          <div className="flex items-center gap-2 min-w-0">
            <div className="flex items-center gap-2 shrink-0">
              <div className="w-7 h-7 rounded-lg bg-[var(--accent)] text-[var(--accent-fg)] flex items-center justify-center font-bold text-xs shadow-sm">
                CD
              </div>
              <span className="hidden sm:inline text-sm font-bold tracking-tight text-[var(--ink)]">
                ContextDeck
              </span>
            </div>

            {boards.length > 0 && (
              <div className="flex items-center gap-1 min-w-0">
                <select
                  aria-label="Select board"
                  value={selectedSlug ?? ''}
                  onChange={(e) => e.target.value === '__create__' ? setShowNewBoard(true) : handleSelectBoard(e.target.value)}
                  className="cd-input rounded-lg px-2 py-1 text-xs font-medium max-w-[155px] sm:max-w-[230px] truncate"
                >
                  {boardOptions.map((opt) => (
                    <option key={opt.board.slug} value={opt.board.slug}>
                      {opt.label}
                    </option>
                  ))}
                  <option value="__create__">Create board…</option>
                </select>
              </div>
            )}

            {unseenCount > 0 && (
              <button
                type="button"
                aria-label={`${unseenCount} unseen updates`}
                onClick={() => navigateLens('catchup')}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-mono font-semibold bg-indigo-600 text-white hover:bg-indigo-500 transition shrink-0"
              >
                <span>{unseenCount}</span>
                <span className="hidden sm:inline">unseen</span>
              </button>
            )}
          </div>

          {/* Right: Desktop Studio Controls + Mobile Overflow Menu */}
          <div className="flex items-center gap-1.5 shrink-0">
            {/* Desktop Action Cluster */}
            <div className="hidden md:flex items-center gap-1.5">
              {snapshot && (
                <>
                  <Tooltip
                    title="Annotate Anywhere (A)"
                    content="Highlight text or press A to circle any card, diagram, or drawer to pin a note, ask Q&A, or dispatch a 2-way change request."
                  >
                    <button
                      type="button"
                      onClick={() => setRegionMode((v) => !v)}
                      className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium border transition ${
                        regionMode
                          ? 'bg-[var(--accent)] text-[var(--accent-fg)] border-[var(--accent)]'
                          : 'cd-btn-secondary'
                      }`}
                    >
                      <MessageSquarePlus className="w-3.5 h-3.5" />
                      <span className="hidden lg:inline">Annotate</span>
                      <kbd className="font-mono text-[10px] opacity-75">A</kbd>
                    </button>
                  </Tooltip>

                  <button
                    type="button"
                    onClick={() => {
                      setFocusAnnotationId(null);
                      setNotesDrawerOpen(true);
                    }}
                    className="cd-btn-secondary inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs"
                    title="Notes & Q&A Inbox"
                  >
                    {runningAnnotations > 0 ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-[var(--accent-ink)]" />
                    ) : (
                      <Sparkles className="w-3.5 h-3.5 text-[var(--accent-ink)]" />
                    )}
                    <span className="hidden lg:inline">Notes</span>
                    {annotationsCount > 0 && (
                      <span className="font-mono text-[10px] text-[var(--muted)]">
                        {annotationsCount}
                      </span>
                    )}
                  </button>

                  <button
                    type="button"
                    onClick={() => handleOpenReference(null)}
                    className="cd-btn-ghost p-1.5 rounded-lg"
                    title="Reference Material Drawer"
                    aria-label="Reference Material"
                  >
                    <BookOpen className="w-4 h-4" />
                  </button>

                  <button
                    type="button"
                    onClick={() => setHistoryOpen(true)}
                    className="cd-btn-ghost p-1.5 rounded-lg"
                    title="Revision History"
                    aria-label="Revision History"
                  >
                    <Clock className="w-4 h-4" />
                  </button>

                  <button
                    type="button"
                    onClick={() => setPaletteOpen(true)}
                    className="cd-btn-ghost p-1.5 rounded-lg"
                    title="Command Palette (Cmd+K)"
                    aria-label="Command Palette"
                  >
                    <Search className="w-4 h-4" />
                  </button>

                  <button
                    type="button"
                    onClick={() => setPackModal('export')}
                    className="cd-btn-secondary inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs"
                  >
                    <ClipboardCopy className="w-3.5 h-3.5" />
                    <span className="hidden xl:inline">Copy Pack</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setPackModal('import')}
                    className="cd-btn-secondary inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs"
                  >
                    <Upload className="w-3.5 h-3.5" />
                    <span className="hidden xl:inline">Paste Update</span>
                  </button>
                </>
              )}

              <ThemePicker
                themeId={themeId}
                onSelectTheme={setThemeId}
                compact
                placement="down"
              />

              <button
                type="button"
                aria-label="Toggle theme"
                onClick={toggleTheme}
                className="cd-btn-secondary p-1.5 rounded-lg"
                title={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
              >
                {theme === 'dark' ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
              </button>
            </div>

            {/* Mobile Overflow Menu (390px phone ready) */}
            <div ref={moreMenuRef} className="relative md:hidden">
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
                          setNotesDrawerOpen(true);
                        }}
                        className="cd-btn-ghost w-full flex items-center gap-2 px-3 py-2 rounded-lg text-xs text-left"
                      >
                        <Sparkles className="w-3.5 h-3.5" /> Notes &amp; Q&amp;A ({annotationsCount})
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setMoreMenuOpen(false);
                          handleOpenReference(null);
                        }}
                        className="cd-btn-ghost w-full flex items-center gap-2 px-3 py-2 rounded-lg text-xs text-left"
                      >
                        <BookOpen className="w-3.5 h-3.5" /> Reference Material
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
        </div>

        {/* Lens Navigation Bar (horizontal scroll on mobile, zero page overflow) */}
        {snapshot && (
          <div className="border-t border-[var(--border)] bg-[var(--surface)]">
            <nav
              aria-label="Board lenses"
              className="max-w-[1480px] mx-auto px-2 sm:px-5 flex items-center gap-1 overflow-x-auto no-scrollbar"
            >
              {LENS_TABS.map((tab) => {
                const Icon = tab.icon;
                const active = activeLens === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    data-lens={tab.id}
                    onClick={() => navigateLens(tab.id)}
                    className={`inline-flex items-center gap-1.5 px-3 py-2.5 text-xs font-medium border-b-2 transition whitespace-nowrap shrink-0 ${
                      active
                        ? 'border-indigo-500 text-[var(--ink)]'
                        : 'border-transparent text-[var(--muted)] hover:text-[var(--ink)]'
                    }`}
                  >
                    <Icon className="w-3.5 h-3.5 shrink-0" />
                    <span className="hidden sm:inline">{tab.label}</span>
                    <span className="sm:hidden">{tab.shortLabel}</span>
                    {tab.id === 'catchup' && unseenCount > 0 && (
                      <span className="font-mono text-[10px] px-1.5 py-0.2 rounded-full bg-[var(--accent-soft)] text-[var(--accent-ink)]">
                        {unseenCount}
                      </span>
                    )}
                  </button>
                );
              })}
            </nav>
          </div>
        )}
      </header>

      {/* Main Content Stage */}
      <main className="flex-1 w-full max-w-[1480px] mx-auto px-3 sm:px-5 py-4 sm:py-6 min-w-0">
        {loading ? (
          <div className="py-24 text-center text-xs text-[var(--muted)]">Loading...</div>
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
            snapshot={snapshot}
            theme={theme}
            themeId={themeId}
            globalDepth={globalDepth}
            onChangeGlobalDepth={setGlobalDepth}
            onRefresh={() => void loadBoard(snapshot.config.slug)}
            onInspectDecision={(id) => setInspectedDecisionId(id)}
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

      {/* 2-Way Highlight & Region Annotator Layer (works everywhere, including drawers) */}
      {snapshot && selectedSlug === snapshot.config.slug && (
        <AnnotatorLayer
          key={snapshot.config.slug}
          boardSlug={snapshot.config.slug}
          activeLens={activeLens}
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
        onSelectBoard={handleSelectBoard}
        onNavigateLens={navigateLens}
        onInspectDecision={(id) => setInspectedDecisionId(id)}
        onOpenPack={(mode) => setPackModal(mode)}
        onToggleTheme={toggleTheme}
        onSelectTheme={setThemeId}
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
