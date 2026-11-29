import { useCallback, useEffect, useState } from 'react';
import {
  BookOpen,
  Clock,
  GitBranch,
  Inbox,
  Loader2,
  MessageSquarePlus,
  Moon,
  Search,
  Sun,
} from 'lucide-react';
import type { BoardConfig, BoardSnapshot, DepthLevel, RunnersResponse } from './types';
import { api } from './api';
import { useTheme } from './theme';
import { BoardLens, type MediaJumpTarget } from './components/BoardLens';
import { SessionsLens } from './components/SessionsLens';
import { ReferenceSheetDrawer } from './components/ReferenceSheetDrawer';
import { ContextPackModal } from './components/ContextPackModal';
import { DecisionDrawer } from './components/DecisionDrawer';
import { CommandPalette } from './components/CommandPalette';
import { AnnotatorLayer } from './components/AnnotatorLayer';
import { AnnotationsDrawer } from './components/AnnotationsDrawer';
import { HistoryDrawer } from './components/HistoryDrawer';
import { ThemePicker } from './components/ThemePicker';
import { Tooltip } from './components/Tooltip';

function ContextDeckMark() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="3" y="4" width="14" height="10" rx="2" stroke="currentColor" strokeWidth="1.75" />
      <path d="M7 18H19C20.1 18 21 17.1 21 16V8" stroke="var(--accent)" strokeWidth="1.75" strokeLinecap="round" />
      <circle cx="7.5" cy="9" r="1.5" fill="var(--accent)" />
      <path d="M11 9H14" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

export function App() {
  const { themeId, theme, setThemeId, toggleTheme } = useTheme();
  const [boards, setBoards] = useState<BoardConfig[]>([]);
  const [activeSlug, setActiveSlug] = useState<string>('');
  const [snapshot, setSnapshot] = useState<BoardSnapshot | null>(null);
  const [runners, setRunners] = useState<RunnersResponse | null>(null);
  const [activeLens, setActiveLens] = useState<'board' | 'sessions'>('board');
  const [globalDepth, setGlobalDepth] = useState<DepthLevel>(1);

  // Slide-out sheets (never navigate away from Board!)
  const [referenceOpen, setReferenceOpen] = useState(false);
  const [referenceSelection, setReferenceSelection] = useState<MediaJumpTarget | null>(null);
  const [annotationsOpen, setAnnotationsOpen] = useState(false);
  const [annotationsFilter, setAnnotationsFilter] = useState<'all' | 'question' | 'change_request' | 'note'>('all');
  const [focusAnnotationId, setFocusAnnotationId] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [inspectedDecisionId, setInspectedDecisionId] = useState<string | null>(null);

  const [sseConnected, setSseConnected] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [packModal, setPackModal] = useState<'export' | 'import' | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [regionMode, setRegionMode] = useState(false);

  const loadBoardsAndSnapshot = useCallback(
    async (preferredSlug?: string) => {
      try {
        const list = await api.listBoards();
        setBoards(list.boards);
        const slug = preferredSlug || activeSlug || list.defaultBoard || list.boards[0]?.slug;
        if (slug) {
          setActiveSlug(slug);
          const [snap, r] = await Promise.all([
            api.getBoard(slug),
            api.getRunners(slug).catch(() => null),
          ]);
          setSnapshot(snap);
          if (r) setRunners(r);
        }
        setError(null);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [activeSlug],
  );

  useEffect(() => {
    void loadBoardsAndSnapshot();
  }, []);

  useEffect(() => {
    const es = new EventSource('/api/events');
    es.addEventListener('connected', () => setSseConnected(true));
    es.addEventListener('board.changed', () => {
      void loadBoardsAndSnapshot(activeSlug);
    });
    es.addEventListener('board.created', () => {
      void loadBoardsAndSnapshot(activeSlug);
    });
    es.onerror = () => setSseConnected(false);
    return () => {
      es.close();
    };
  }, [activeSlug, loadBoardsAndSnapshot]);

  // Global keyboard shortcuts:
  // Cmd+K palette | Cmd+. / ] zoom depth IN | Cmd+, / [ zoom depth OUT
  // 1 Board | 2 Sessions | 3 Reference Material Sheet | A Annotate Region
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen((v) => !v);
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key === '.') {
        e.preventDefault();
        setGlobalDepth((d) => (d < 3 ? ((d + 1) as DepthLevel) : 3));
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key === ',') {
        e.preventDefault();
        setGlobalDepth((d) => (d > 1 ? ((d - 1) as DepthLevel) : 1));
        return;
      }

      const target = e.target as HTMLElement | null;
      const inInput =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);
      if (inInput || e.metaKey || e.ctrlKey || e.altKey || paletteOpen || packModal) {
        return;
      }
      if (e.key === '1') {
        setReferenceOpen(false);
        setActiveLens('board');
      } else if (e.key === '2') {
        setReferenceOpen(false);
        setActiveLens('sessions');
      } else if (e.key === '3') {
        setReferenceOpen((v) => !v);
      } else if (e.key === ']') {
        e.preventDefault();
        setGlobalDepth((d) => (d < 3 ? ((d + 1) as DepthLevel) : 3));
      } else if (e.key === '[') {
        e.preventDefault();
        setGlobalDepth((d) => (d > 1 ? ((d - 1) as DepthLevel) : 1));
      } else if (e.key.toLowerCase() === 'a' && snapshot) {
        e.preventDefault();
        setRegionMode((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [paletteOpen, packModal, snapshot]);

  const handleSelectBoard = async (slug: string) => {
    setActiveSlug(slug);
    setInspectedDecisionId(null);
    setReferenceSelection(null);
    setReferenceOpen(false);
    const [snap, r] = await Promise.all([
      api.getBoard(slug),
      api.getRunners(slug).catch(() => null),
    ]);
    setSnapshot(snap);
    if (r) setRunners(r);
  };

  const handleNavigate = (lens: string) => {
    if (lens === 'media') {
      setReferenceOpen(true);
      return;
    }
    setReferenceOpen(false);
    setActiveLens(lens === 'sessions' ? 'sessions' : 'board');
  };

  const handleOpenReference = (target?: MediaJumpTarget | null) => {
    if (target) setReferenceSelection(target);
    setReferenceOpen(true);
  };

  const handleOpenNote = (annotationId: string) => {
    setAnnotationsFilter('note');
    setFocusAnnotationId(annotationId);
    setAnnotationsOpen(true);
  };

  const behindSessions = snapshot?.drift.driftedSessions.length ?? 0;
  const staleArtifacts = snapshot?.drift.staleArtifacts.length ?? 0;
  const totalDrift = behindSessions + staleArtifacts;
  const runningAnnotations = (snapshot?.annotations ?? []).filter((a) => a.status === 'running').length;

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--ink)] flex">
      {/* ── COLLAPSED 56px ICON-ONLY RAIL (EVERY ICON EARNS ITS PLACE) ── */}
      <aside className="hidden sm:flex w-14 shrink-0 sticky top-0 h-screen flex-col items-center justify-between py-3 bg-[var(--surface)] border-r border-[var(--border)] select-none z-30">
        <div className="flex flex-col items-center gap-2">
          <Tooltip
            title="ContextDeck"
            content="Main visual board — Architecture, Brief, and Reference Material. Shortcut: 1"
            placement="right"
          >
            <button
              type="button"
              onClick={() => {
                setReferenceOpen(false);
                setActiveLens('board');
              }}
              aria-label="ContextDeck Board"
              className="w-9 h-9 rounded-lg flex items-center justify-center transition"
              style={{
                background: activeLens === 'board' && !referenceOpen ? 'var(--accent-soft)' : 'transparent',
                color: activeLens === 'board' && !referenceOpen ? 'var(--accent-ink)' : 'var(--ink)',
              }}
            >
              <ContextDeckMark />
            </button>
          </Tooltip>

          <Tooltip title="Search · ⌘K" content="Jump to boards, decisions, tasks, themes, or Web Chat Bridge." placement="right">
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
                ? `${behindSessions} local session(s) are behind the latest board updates. Click to view real sessions & auto-backfill. Shortcut: 2`
                : 'View real local Antigravity, Claude Code & Codex sessions and Auto-Backfill controls. Shortcut: 2'
            }
            placement="right"
          >
            <button
              type="button"
              onClick={() => {
                setReferenceOpen(false);
                setActiveLens('sessions');
              }}
              aria-label="Sessions"
              className="relative w-9 h-9 rounded-lg flex items-center justify-center transition"
              style={{
                background: activeLens === 'sessions' && !referenceOpen ? 'var(--accent-soft)' : 'transparent',
                color: activeLens === 'sessions' && !referenceOpen ? 'var(--accent-ink)' : 'var(--ink-2)',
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
              onClick={() => setReferenceOpen((v) => !v)}
              aria-label="Reference Material"
              className="relative w-9 h-9 rounded-lg flex items-center justify-center transition"
              style={{
                background: referenceOpen ? 'var(--accent-soft)' : 'transparent',
                color: referenceOpen ? 'var(--accent-ink)' : 'var(--ink-2)',
              }}
            >
              <BookOpen className="w-4 h-4" />
              {staleArtifacts > 0 && (
                <span className="absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-[var(--warn)]" />
              )}
            </button>
          </Tooltip>

          <div className="w-6 border-t border-[var(--border)] my-0.5" />

          {snapshot && (
            <>
              <Tooltip
                title="Annotate Region · A"
                content={`Drag a box anywhere (even inside slide-out sheets) or highlight text to save a Note, Ask, or Request a Change via ${runners?.autoDetected ?? 'auto'}.`}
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
                content="View your pinned margin notes, Q&A chats, and change requests in a resizable right-side drawer."
                placement="right"
              >
                <button
                  type="button"
                  onClick={() => {
                    setAnnotationsFilter('all');
                    setFocusAnnotationId(null);
                    setAnnotationsOpen(true);
                  }}
                  aria-label="Notes & Agent Inbox"
                  className="w-9 h-9 rounded-lg flex items-center justify-center border border-[var(--border)] bg-[var(--surface-2)] text-[var(--ink-2)] hover:text-[var(--ink)] hover:border-[var(--border-strong)] transition"
                >
                  {runningAnnotations > 0 ? (
                    <Loader2 className="w-4 h-4 animate-spin text-[var(--accent-ink)]" />
                  ) : (
                    <Inbox className="w-4 h-4" />
                  )}
                </button>
              </Tooltip>
            </>
          )}
        </div>

        {/* Bottom: Hidden Revision History + Theme Picker */}
        <div className="flex flex-col items-center gap-2">
          {snapshot && (
            <Tooltip
              title={`Revision History (rev ${snapshot.config.revision})`}
              content={
                totalDrift > 0
                  ? `${sseConnected ? 'Live sync connected.' : 'Reconnecting...'} ${totalDrift} item(s) out of sync. Click to view revision log.`
                  : `${sseConnected ? 'Live sync connected.' : 'Reconnecting...'} Click to inspect hidden revision history.`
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

          <ThemePicker themeId={themeId} onSelectTheme={setThemeId} compact />
        </div>
      </aside>

      {/* ── MAIN WORKSPACE CANVAS ── */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Compact mobile top bar */}
        <div className="sm:hidden sticky top-0 z-30 h-12 px-4 flex items-center justify-between border-b border-[var(--border)] bg-[var(--surface)]">
          <div className="flex items-center gap-2">
            <ContextDeckMark />
            <span className="text-xs font-semibold truncate">{snapshot?.config.title ?? 'ContextDeck'}</span>
          </div>
          <div className="flex items-center gap-1">
            <button onClick={() => setReferenceOpen(true)} className="cd-btn-ghost p-1.5 rounded-md">
              <BookOpen className="w-4 h-4" />
            </button>
            <button onClick={() => setAnnotationsOpen(true)} className="cd-btn-ghost p-1.5 rounded-md">
              <Inbox className="w-4 h-4" />
            </button>
            <button onClick={toggleTheme} className="cd-btn-ghost p-1.5 rounded-md">
              {theme === 'light' ? <Moon className="w-4 h-4" /> : <Sun className="w-4 h-4" />}
            </button>
          </div>
        </div>

        <main className="flex-1 w-full max-w-[1520px] mx-auto px-5 sm:px-7 py-5">
          {loading ? (
            <div className="py-24 text-center text-xs text-[var(--muted)] font-mono">
              Loading workspace...
            </div>
          ) : error ? (
            <div className="rounded-xl border border-[var(--danger-border)] bg-[var(--danger-soft)] p-5 text-xs text-[var(--danger)]">
              Error loading workspace: {error}
            </div>
          ) : snapshot ? (
            <>
              {activeLens === 'board' && (
                <BoardLens
                  boards={boards}
                  snapshot={snapshot}
                  theme={theme}
                  themeId={themeId}
                  globalDepth={globalDepth}
                  onSelectBoard={(slug) => void handleSelectBoard(slug)}
                  onChangeGlobalDepth={setGlobalDepth}
                  onRefresh={() => void loadBoardsAndSnapshot(activeSlug)}
                  onInspectDecision={setInspectedDecisionId}
                  onOpenReference={handleOpenReference}
                  onOpenNote={handleOpenNote}
                />
              )}
              {activeLens === 'sessions' && (
                <SessionsLens
                  snapshot={snapshot}
                  theme={theme}
                  themeId={themeId}
                  onRefresh={() => void loadBoardsAndSnapshot(activeSlug)}
                  onInspectDecision={setInspectedDecisionId}
                  onNavigateLens={handleNavigate}
                  onOpenNote={handleOpenNote}
                />
              )}
            </>
          ) : null}
        </main>
      </div>

      {/* Large Resizable Right-Side Reference Material Slide-In Sheet */}
      {snapshot && (
        <ReferenceSheetDrawer
          open={referenceOpen}
          snapshot={snapshot}
          initialSelection={referenceSelection}
          onClose={() => setReferenceOpen(false)}
          onRefresh={() => void loadBoardsAndSnapshot(activeSlug)}
          onInspectDecision={setInspectedDecisionId}
        />
      )}

      {/* Global Highlight + Drag-Region Annotator (works over main AND all slide-out sheets!) */}
      {snapshot && (
        <AnnotatorLayer
          boardSlug={snapshot.config.slug}
          activeLens={referenceOpen ? 'media' : activeLens}
          regionMode={regionMode}
          runners={runners}
          onExitRegionMode={() => setRegionMode(false)}
          onSubmitted={() => {
            setAnnotationsOpen(true);
            void loadBoardsAndSnapshot(activeSlug);
          }}
        />
      )}

      {/* Resizable Chat-Style Notes & Agent Inbox Drawer */}
      {snapshot && (
        <AnnotationsDrawer
          open={annotationsOpen}
          snapshot={snapshot}
          initialFilter={annotationsFilter}
          focusAnnotationId={focusAnnotationId}
          onClose={() => {
            setAnnotationsOpen(false);
            setFocusAnnotationId(null);
          }}
          onRefresh={() => void loadBoardsAndSnapshot(activeSlug)}
          onNavigateLens={handleNavigate}
        />
      )}

      {/* Hidden Revision History Drawer */}
      {snapshot && (
        <HistoryDrawer
          open={historyOpen}
          snapshot={snapshot}
          onClose={() => setHistoryOpen(false)}
        />
      )}

      {/* Global Resizable Slide-Over Decision Drawer */}
      {snapshot && (
        <DecisionDrawer
          snapshot={snapshot}
          decisionId={inspectedDecisionId}
          onClose={() => setInspectedDecisionId(null)}
          onSelectDecision={setInspectedDecisionId}
          onNavigateLens={handleNavigate}
          onRefresh={() => void loadBoardsAndSnapshot(activeSlug)}
        />
      )}

      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        boards={boards}
        snapshot={snapshot}
        theme={theme}
        themeId={themeId}
        onSelectBoard={(slug) => void handleSelectBoard(slug)}
        onNavigateLens={handleNavigate}
        onInspectDecision={setInspectedDecisionId}
        onOpenPack={setPackModal}
        onToggleTheme={toggleTheme}
        onSelectTheme={setThemeId}
      />

      {packModal && snapshot && (
        <ContextPackModal
          boardSlug={snapshot.config.slug}
          initialMode={packModal}
          onClose={() => setPackModal(null)}
          onApplied={() => void loadBoardsAndSnapshot(activeSlug)}
        />
      )}
    </div>
  );
}
