import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  Clock,
  Layers,
  Loader2,
  MessageSquare,
  Moon,
  Radio,
  RefreshCw,
  Sun,
} from 'lucide-react';
import type { BoardDossier, BoardSummary } from '../../src/schema';
import { api, type Capabilities } from './api';
import { StatePage } from './components/StatePage';
import { LearnPage } from './components/LearnPage';
import { Drawers } from './components/Drawers';
import { AnnotatorBar } from './components/AnnotatorBar';
import { THEMES, getThemeDefinition, normalizeThemeId, type ThemeDefinition, type ThemeId } from './themes';

type PageKey = 'state' | 'learn';
type DepthLevel = 1 | 2 | 3;
type FontScale = 100 | 115 | 130 | 145;

const FONT_SCALES: FontScale[] = [100, 115, 130, 145];
const DEPTH_OPTIONS: Array<{ level: DepthLevel; label: string }> = [
  { level: 1, label: '1 · Glance' },
  { level: 2, label: '2 · Detail' },
  { level: 3, label: '3 · Deep' },
];

const STORAGE_BOARD = 'contextdeck_last_board';
const STORAGE_THEME = 'contextdeck_theme';
const STORAGE_FONT = 'contextdeck_font_scale';
const STORAGE_DEPTH = 'contextdeck_depth';

export function App() {
  const [boards, setBoards] = useState<BoardSummary[]>([]);
  const [selectedSlug, setSelectedSlug] = useState<string | null>(() => localStorage.getItem(STORAGE_BOARD));
  const [dossier, setDossier] = useState<BoardDossier | null>(null);
  const [capabilities, setCapabilities] = useState<Capabilities | null>(null);
  const [page, setPage] = useState<PageKey>('state');
  const [depth, setDepth] = useState<DepthLevel>(() => {
    const raw = Number(localStorage.getItem(STORAGE_DEPTH));
    return raw === 1 || raw === 2 || raw === 3 ? raw : 2;
  });
  const [depthExpanded, setDepthExpanded] = useState(false);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [syncBanner, setSyncBanner] = useState<string | null>(null);
  const [openDrawer, setOpenDrawer] = useState<'sessions' | 'history' | 'notes' | null>(null);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [appearanceOpen, setAppearanceOpen] = useState(false);

  const [themeId, setThemeId] = useState<ThemeId>(() => normalizeThemeId(localStorage.getItem(STORAGE_THEME)));
  const currentTheme = getThemeDefinition(themeId);
  const lightThemes = THEMES.filter((t) => t.mode === 'light');
  const darkThemes = THEMES.filter((t) => t.mode === 'dark');
  const [fontScale, setFontScale] = useState<FontScale>(() => {
    const raw = Number(localStorage.getItem(STORAGE_FONT));
    return (FONT_SCALES.includes(raw as FontScale) ? raw : 115) as FontScale;
  });

  const mainRef = useRef<HTMLElement>(null);
  const switcherRef = useRef<HTMLDivElement>(null);
  const appearanceRef = useRef<HTMLDivElement>(null);
  const depthRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', themeId);
    document.documentElement.classList.toggle('dark', currentTheme.mode === 'dark');
    localStorage.setItem(STORAGE_THEME, themeId);
  }, [themeId, currentTheme.mode]);

  useEffect(() => {
    document.documentElement.style.fontSize = `${fontScale}%`;
    localStorage.setItem(STORAGE_FONT, String(fontScale));
  }, [fontScale]);

  useEffect(() => {
    localStorage.setItem(STORAGE_DEPTH, String(depth));
  }, [depth]);

  // Capture-phase pointerdown outside-click close for all popovers
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (switcherOpen && switcherRef.current && target && !switcherRef.current.contains(target)) {
        setSwitcherOpen(false);
      }
      if (appearanceOpen && appearanceRef.current && target && !appearanceRef.current.contains(target)) {
        setAppearanceOpen(false);
      }
      if (depthExpanded && depthRef.current && target && !depthRef.current.contains(target)) {
        setDepthExpanded(false);
      }
    };
    window.addEventListener('pointerdown', onDown, true);
    return () => window.removeEventListener('pointerdown', onDown, true);
  }, [switcherOpen, appearanceOpen, depthExpanded]);

  // Keyboard shortcuts (1 = State, 2 = Learn, [ / ] = Depth, S = Sessions, N = Notes, H = History, Escape = close)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;
      if (e.key === '1') setPage('state');
      else if (e.key === '2') setPage('learn');
      else if (e.key === '[') setDepth((d) => Math.max(1, d - 1) as DepthLevel);
      else if (e.key === ']') setDepth((d) => Math.min(3, d + 1) as DepthLevel);
      else if (e.key.toLowerCase() === 's') setOpenDrawer((d) => (d === 'sessions' ? null : 'sessions'));
      else if (e.key.toLowerCase() === 'n') setOpenDrawer((d) => (d === 'notes' ? null : 'notes'));
      else if (e.key.toLowerCase() === 'h') setOpenDrawer((d) => (d === 'history' ? null : 'history'));
      else if (e.key === 'Escape') {
        setSwitcherOpen(false);
        setAppearanceOpen(false);
        setDepthExpanded(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const loadBoard = useCallback(async (slug: string) => {
    const res = await api.getBoard(slug);
    setDossier(res.dossier);
    setSyncing(res.syncing);
    setSelectedNodeId((prev) =>
      prev && res.dossier.architecture.nodes.some((n) => n.id === prev)
        ? prev
        : res.dossier.architecture.nodes[0]?.id ?? null,
    );
  }, []);

  const loadAll = useCallback(async () => {
    const [caps, listRes] = await Promise.all([api.capabilities(), api.listBoards()]);
    setCapabilities(caps);
    setBoards(listRes.boards);
    const saved = localStorage.getItem(STORAGE_BOARD);
    const initial =
      (saved && listRes.boards.some((b) => b.slug === saved) ? saved : listRes.boards[0]?.slug) ?? null;
    setSelectedSlug(initial);
    if (initial) {
      localStorage.setItem(STORAGE_BOARD, initial);
      await loadBoard(initial);
    }
  }, [loadBoard]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  // Subscribe to live SSE Auto-Sync events
  useEffect(() => {
    const es = new EventSource('/api/events');
    es.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data) as { type: string; slug?: string; message?: string };
        if (msg.type === 'sync-start' && msg.slug === selectedSlug) {
          setSyncing(true);
          setSyncBanner(msg.message ?? 'Synthesizing updates...');
        } else if (msg.type === 'sync-complete' || msg.type === 'board-updated') {
          void api.listBoards().then((r) => setBoards(r.boards));
          if (!msg.slug || msg.slug === selectedSlug) {
            setSyncing(false);
            if (msg.message) {
              setSyncBanner(msg.message);
              window.setTimeout(() => setSyncBanner(null), 3500);
            }
            if (selectedSlug) void loadBoard(selectedSlug);
          }
        } else if (msg.type === 'sync-error' && msg.slug === selectedSlug) {
          setSyncing(false);
          setSyncBanner(msg.message ?? 'Sync error');
        }
      } catch {
        // ignore heartbeat
      }
    };
    return () => es.close();
  }, [selectedSlug, loadBoard]);

  const handleSelectBoard = (slug: string) => {
    setSwitcherOpen(false);
    setSelectedSlug(slug);
    localStorage.setItem(STORAGE_BOARD, slug);
    setSelectedNodeId(null);
    void loadBoard(slug);
  };

  const openNotesCount = dossier ? dossier.annotations.filter((a) => a.status !== 'resolved').length : 0;

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--ink)]">
      {/* Ultra-Clean Responsive Executive Header */}
      <header className="sticky top-0 z-40 border-b border-[var(--border)] bg-[var(--surface)]/95 backdrop-blur-sm">
        <div className="mx-auto max-w-7xl px-3 sm:px-6 h-14 flex items-center justify-between gap-2 sm:gap-3">
          {/* Left: Brand + Project Switcher */}
          <div className="flex items-center gap-2 min-w-0 flex-1 md:flex-initial">
            <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[var(--accent)] text-[var(--accent-fg)]">
              <Layers className="h-4 w-4" />
            </div>

            <div ref={switcherRef} className="relative min-w-0 flex-1 md:flex-initial">
              <button
                type="button"
                onClick={() => setSwitcherOpen((v) => !v)}
                className="flex items-center gap-1.5 sm:gap-2 rounded-lg border border-[var(--border)] bg-[var(--surface-subtle)] px-2.5 py-1.5 text-xs sm:text-sm font-semibold text-[var(--ink)] hover:border-[var(--border-strong)] cursor-pointer max-w-full md:max-w-xs"
              >
                <span className="truncate">{dossier?.title ?? 'Select project'}</span>
                <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
              </button>

              {switcherOpen && (
                <div className="absolute left-0 mt-1.5 w-72 sm:w-80 rounded-xl border border-[var(--border-strong)] bg-[var(--surface)] p-1.5 shadow-xl z-50">
                  <div className="px-2.5 py-1 font-mono-ui text-[0.65rem] uppercase tracking-wider text-[var(--ink-muted)]">
                    Project Dossiers ({boards.length})
                  </div>
                  {boards.map((b) => (
                    <button
                      key={b.slug}
                      type="button"
                      onClick={() => handleSelectBoard(b.slug)}
                      className={`w-full text-left rounded-lg px-2.5 py-2 transition-colors cursor-pointer ${
                        b.slug === selectedSlug
                          ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                          : 'hover:bg-[var(--surface-subtle)] text-[var(--ink)]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-sm truncate">{b.title}</span>
                        <span className="font-mono-ui text-[0.68rem] opacity-75 shrink-0">rev {b.revision}</span>
                      </div>
                      <div className="mt-0.5 flex items-center justify-between text-xs text-[var(--ink-muted)]">
                        <span className="font-mono-ui truncate">{b.branch}</span>
                        {b.hasVideo && <span className="font-mono-ui text-[0.65rem]">1080p video</span>}
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* Center (Desktop >= md): 2-Page Living Executive Dossier Segmented Control */}
          <nav
            aria-label="Dossier pages"
            className="hidden md:flex items-center rounded-lg border border-[var(--border)] bg-[var(--surface-subtle)] p-0.5 shrink-0"
          >
            <button
              type="button"
              onClick={() => setPage('state')}
              className={`px-3 py-1 rounded-md text-xs sm:text-sm font-medium transition-colors cursor-pointer whitespace-nowrap ${
                page === 'state'
                  ? 'bg-[var(--surface)] text-[var(--ink)] shadow-xs border border-[var(--border)]'
                  : 'text-[var(--ink-secondary)] hover:text-[var(--ink)]'
              }`}
            >
              <span className="font-mono-ui text-[0.7rem] opacity-60 mr-1.5">1</span>
              State &amp; Direction
            </button>
            <button
              type="button"
              onClick={() => setPage('learn')}
              className={`px-3 py-1 rounded-md text-xs sm:text-sm font-medium transition-colors cursor-pointer whitespace-nowrap ${
                page === 'learn'
                  ? 'bg-[var(--surface)] text-[var(--ink)] shadow-xs border border-[var(--border)]'
                  : 'text-[var(--ink-secondary)] hover:text-[var(--ink)]'
              }`}
            >
              <span className="font-mono-ui text-[0.7rem] opacity-60 mr-1.5">2</span>
              Learn &amp; Deep Dive
            </button>
          </nav>

          {/* Right: Hover-Expand Depth Icon, Sync, Notes, Sessions, History & Appearance */}
          <div className="flex items-center gap-1.5 shrink-0">
            {/* Hover-Expand Progressive Disclosure Depth Control (1 Glance / 2 Detail / 3 Deep) */}
            <div
              ref={depthRef}
              onMouseEnter={() => setDepthExpanded(true)}
              onMouseLeave={() => setDepthExpanded(false)}
              className="relative"
            >
              <button
                type="button"
                onClick={() => setDepthExpanded((v) => !v)}
                aria-label={`Depth level ${depth}`}
                title="Progressive Disclosure Depth ([ / ])"
                className={`btn-secondary flex items-center gap-1 px-2 py-1.5 text-xs cursor-pointer ${
                  depthExpanded ? 'border-[var(--accent)] text-[var(--accent)]' : ''
                }`}
              >
                <Layers className="h-3.5 w-3.5 text-[var(--accent)]" />
                <span className="font-mono-ui text-[0.7rem] font-semibold">{depth}</span>
              </button>

              {depthExpanded && (
                <div className="absolute right-0 top-full pt-1.5 z-50">
                  <div className="flex items-center gap-1 rounded-xl border border-[var(--border-strong)] bg-[var(--surface)] p-1.5 shadow-xl whitespace-nowrap">
                    <span className="px-1.5 font-mono-ui text-[0.65rem] uppercase tracking-wider text-[var(--ink-muted)]">
                      Depth
                    </span>
                    {DEPTH_OPTIONS.map((opt) => (
                      <button
                        key={opt.level}
                        type="button"
                        onClick={() => {
                          setDepth(opt.level);
                          setDepthExpanded(false);
                        }}
                        className={`px-2.5 py-1 rounded-lg text-xs font-medium border transition-colors cursor-pointer ${
                          depth === opt.level
                            ? 'bg-[var(--accent)] text-[var(--accent-fg)] border-[var(--accent)]'
                            : 'bg-[var(--surface-subtle)] text-[var(--ink)] border-[var(--border)] hover:bg-[var(--surface-hover)]'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                    <span className="px-1.5 font-mono-ui text-[0.65rem] text-[var(--ink-muted)] hidden sm:inline">
                      [ ]
                    </span>
                  </div>
                </div>
              )}
            </div>

            {dossier && (
              <button
                type="button"
                disabled={syncing}
                onClick={() => void api.triggerSync(dossier.slug, false)}
                title={`Auto-sync watching ${dossier.repoPath} (synthesizer: ${capabilities?.synthesizerCli ?? 'auto'}). Click to sync now.`}
                className="btn-secondary flex items-center gap-1.5 px-2 sm:px-2.5 py-1.5 text-xs cursor-pointer disabled:opacity-60"
              >
                {syncing ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />
                ) : (
                  <RefreshCw className="h-3.5 w-3.5 text-[var(--accent)]" />
                )}
                <span className="hidden lg:inline">{syncing ? 'Syncing…' : 'Sync'}</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => setOpenDrawer('notes')}
              className="btn-secondary flex items-center gap-1 px-2 py-1.5 text-xs cursor-pointer"
              title="Inline Notes & Q&A (N)"
              aria-label="Open Notes and Q&A"
            >
              <MessageSquare className="h-3.5 w-3.5" />
              {openNotesCount > 0 && (
                <span className="font-mono-ui text-[0.68rem] text-[var(--accent)] font-semibold">
                  {openNotesCount}
                </span>
              )}
            </button>

            <button
              type="button"
              onClick={() => setOpenDrawer('sessions')}
              className="btn-secondary flex items-center gap-1 sm:gap-1.5 px-2 sm:px-2.5 py-1.5 text-xs cursor-pointer"
              title="Cross-Harness Sessions (S)"
            >
              <Radio className="h-3.5 w-3.5" />
              <span className="hidden xl:inline">Sessions</span>
              {dossier && dossier.sessions.length > 0 && (
                <span className="font-mono-ui text-[0.68rem] text-[var(--ink-muted)]">
                  {dossier.sessions.length}
                </span>
              )}
            </button>

            <button
              type="button"
              onClick={() => setOpenDrawer('history')}
              className="btn-secondary p-1.5 cursor-pointer hidden sm:inline-flex"
              title="Auto-Sync History (H)"
              aria-label="Open History"
            >
              <Clock className="h-4 w-4" />
            </button>

            <div ref={appearanceRef} className="relative">
              <button
                type="button"
                onClick={() => setAppearanceOpen((v) => !v)}
                className="btn-secondary p-1.5 cursor-pointer flex items-center justify-center"
                title={`Appearance · ${currentTheme.name} (${fontScale}%)`}
                aria-label="Appearance settings"
              >
                <span
                  className="w-4 h-4 rounded-full border border-black/25 block"
                  style={{
                    background: `linear-gradient(135deg, ${currentTheme.swatches[0]} 50%, ${currentTheme.swatches[2]} 50%)`,
                  }}
                />
              </button>

              {appearanceOpen && (
                <div className="absolute right-0 mt-1.5 w-72 rounded-xl border border-[var(--border-strong)] bg-[var(--surface)] p-3 shadow-xl space-y-3 z-50 max-h-[82vh] overflow-y-auto">
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between font-mono-ui text-[0.68rem] uppercase tracking-wider text-[var(--ink-muted)]">
                      <span>Font Size</span>
                      <span>{fontScale}%</span>
                    </div>
                    <div className="grid grid-cols-4 gap-1">
                      {FONT_SCALES.map((scale) => (
                        <button
                          key={scale}
                          type="button"
                          onClick={() => setFontScale(scale)}
                          className={`rounded-md border py-1 text-xs font-medium cursor-pointer ${
                            fontScale === scale
                              ? 'bg-[var(--accent)] text-[var(--accent-fg)] border-[var(--accent)]'
                              : 'bg-[var(--surface-subtle)] text-[var(--ink)] border-[var(--border)] hover:bg-[var(--surface-hover)]'
                          }`}
                        >
                          {scale}%
                        </button>
                      ))}
                    </div>
                  </div>

                  {([
                    { label: 'Light Themes', icon: Sun, list: lightThemes },
                    { label: 'Dark Themes', icon: Moon, list: darkThemes },
                  ] as Array<{ label: string; icon: typeof Sun; list: ThemeDefinition[] }>).map(
                    ({ label, icon: Icon, list }) => (
                      <div key={label} className="space-y-1 pt-2 border-t border-[var(--border)]">
                        <div className="flex items-center gap-1.5 px-1 font-mono-ui text-[0.65rem] uppercase tracking-wider text-[var(--ink-muted)]">
                          <Icon className="h-3 w-3" />
                          <span>{label}</span>
                        </div>
                        <div className="space-y-0.5">
                          {list.map((t) => {
                            const active = t.id === themeId;
                            return (
                              <button
                                key={t.id}
                                type="button"
                                onClick={() => setThemeId(t.id)}
                                className={`w-full flex items-center justify-between gap-2.5 px-2.5 py-1.5 rounded-lg text-left transition-colors cursor-pointer ${
                                  active
                                    ? 'bg-[var(--accent-soft)] text-[var(--ink)]'
                                    : 'text-[var(--ink-secondary)] hover:bg-[var(--surface-subtle)]'
                                }`}
                              >
                                <div className="flex items-center gap-2.5 min-w-0">
                                  <span className="inline-flex items-center -space-x-1 shrink-0" aria-hidden="true">
                                    {t.swatches.map((hex, idx) => (
                                      <span
                                        key={idx}
                                        className="w-3.5 h-3.5 rounded-full border border-black/20"
                                        style={{ backgroundColor: hex }}
                                      />
                                    ))}
                                  </span>
                                  <div className="min-w-0">
                                    <div className="text-xs font-medium truncate leading-tight text-[var(--ink)]">
                                      {t.name}
                                    </div>
                                    <div className="font-mono-ui text-[0.65rem] text-[var(--ink-muted)] truncate">
                                      {t.origin}
                                    </div>
                                  </div>
                                </div>
                                {active && <Check className="h-3.5 w-3.5 text-[var(--accent)] shrink-0" />}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    ),
                  )}
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Mobile (< md) dedicated clean Row 2: 2-Page Switcher */}
        <div className="md:hidden border-t border-[var(--border)] px-3 py-2 bg-[var(--surface)]">
          <nav
            aria-label="Dossier pages mobile"
            className="grid grid-cols-2 rounded-lg border border-[var(--border)] bg-[var(--surface-subtle)] p-0.5"
          >
            <button
              type="button"
              onClick={() => setPage('state')}
              className={`py-1.5 rounded-md text-xs font-medium transition-colors cursor-pointer ${
                page === 'state'
                  ? 'bg-[var(--surface)] text-[var(--ink)] shadow-xs border border-[var(--border)]'
                  : 'text-[var(--ink-secondary)]'
              }`}
            >
              1 · State &amp; Direction
            </button>
            <button
              type="button"
              onClick={() => setPage('learn')}
              className={`py-1.5 rounded-md text-xs font-medium transition-colors cursor-pointer ${
                page === 'learn'
                  ? 'bg-[var(--surface)] text-[var(--ink)] shadow-xs border border-[var(--border)]'
                  : 'text-[var(--ink-secondary)]'
              }`}
            >
              2 · Learn &amp; Deep Dive
            </button>
          </nav>
        </div>
      </header>

      {/* Subtle Live Auto-Sync Toast */}
      {syncBanner && (
        <div className="mx-auto max-w-7xl px-4 sm:px-6 pt-3">
          <div className="inline-flex items-center gap-2 rounded-lg bg-[var(--accent-soft)] border border-[var(--accent-border)] px-3 py-1.5 text-xs font-medium text-[var(--accent)]">
            {syncing && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {syncBanner}
          </div>
        </div>
      )}

      {/* Main 2-Page Container */}
      <main ref={mainRef} className="mx-auto max-w-7xl px-4 sm:px-6 pt-6">
        {!dossier ? (
          <div className="card-surface p-10 text-center space-y-2">
            <h1 className="text-lg font-semibold text-[var(--ink)]">No Project Boards Yet</h1>
            <p className="text-sm text-[var(--ink-secondary)]">
              Run <code className="font-mono-ui">cdeck add /path/to/repo</code> to synthesize your first living project dossier.
            </p>
          </div>
        ) : page === 'state' ? (
          <StatePage
            dossier={dossier}
            depth={depth}
            selectedNodeId={selectedNodeId}
            onSelectNode={setSelectedNodeId}
            onMarkVisited={async () => {
              const res = await api.markVisited(dossier.slug);
              setDossier(res.dossier);
            }}
            onRecordDecision={async (payload) => {
              const res = await api.recordDecision(dossier.slug, payload);
              setDossier(res.dossier);
            }}
            onRecordQuestion={async (payload) => {
              const res = await api.recordQuestion(dossier.slug, payload);
              setDossier(res.dossier);
            }}
            onGoLearn={() => {
              setPage('learn');
              window.scrollTo({ top: 0, behavior: 'smooth' });
            }}
          />
        ) : (
          <LearnPage
            dossier={dossier}
            depth={depth}
            capabilities={capabilities}
            onAnswerMastery={async (checkId, idx) => {
              const res = await api.markMastery(dossier.slug, checkId, idx);
              setDossier(res.dossier);
            }}
            onRenderVideo={async () => {
              await api.renderVideo(dossier.slug);
              await loadBoard(dossier.slug);
            }}
            onInspectNodeOnPage1={(nodeId) => {
              setSelectedNodeId(nodeId);
              setPage('state');
              window.scrollTo({ top: 180, behavior: 'smooth' });
            }}
          />
        )}
      </main>

      {dossier && (
        <>
          <AnnotatorBar
            page={page}
            containerRef={mainRef}
            onSubmit={async (payload) => {
              const res = await api.addAnnotation(dossier.slug, payload);
              setDossier(res.dossier);
              setOpenDrawer('notes');
            }}
          />
          <Drawers
            dossier={dossier}
            openDrawer={openDrawer}
            onClose={() => setOpenDrawer(null)}
            onResolveAnnotation={async (id) => {
              const res = await api.resolveAnnotation(dossier.slug, id);
              setDossier(res.dossier);
            }}
            onAskAnnotation={async (id) => {
              const res = await api.askAnnotation(dossier.slug, id);
              setDossier(res.dossier);
            }}
          />
        </>
      )}
    </div>
  );
}
