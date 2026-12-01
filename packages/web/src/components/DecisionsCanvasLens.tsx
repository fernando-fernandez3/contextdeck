import { Suspense, lazy, useEffect, useId, useMemo, useRef, useState } from 'react';
import mermaid from 'mermaid';
import {
  CheckCircle2,
  Code2,
  Eye,
  GitCommitHorizontal,
  GripVertical,
  Maximize2,
  Minimize2,
  Plus,
  RotateCcw,
  Save,
  Trash2,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type { BoardSnapshot, DecisionStatus, RefreshJob } from '../types';
import type { ThemeId, ThemeMode } from '../theme';
import { api } from '../api';
import { MERMAID_CONFIG, sanitizeMermaidSvg } from '../security';
import { useDrawerWidth } from '../utils/useDrawerWidth';
import { DecisionChip, StatusBadge } from './Badge';
import { ConfirmationBadges, StaleArtifactActions } from './ArtifactActions';
import { Tooltip } from './Tooltip';

const ExcalidrawCanvasLazy = lazy(() => import('./ExcalidrawCanvas'));

function readCssVar(name: string, fallback: string): string {
  if (typeof window === 'undefined') return fallback;
  const val = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return val || fallback;
}

function getMermaidThemeVars(theme: ThemeMode) {
  const isDark = theme === 'dark';
  const bg = readCssVar('--surface-2', isDark ? '#14171b' : '#efece5');
  const surface = readCssVar('--surface', isDark ? '#191c21' : '#ffffff');
  const pageBg = readCssVar('--bg', isDark ? '#121417' : '#f6f4ef');
  const ink = readCssVar('--ink', isDark ? '#eceae4' : '#16181d');
  const border = readCssVar('--border', isDark ? '#282d36' : '#e1dcd2');
  const borderStrong = readCssVar('--border-strong', isDark ? '#39404d' : '#cbc4b6');
  const accent = readCssVar('--accent', isDark ? '#4ecdc4' : '#0f6a62');

  return {
    darkMode: isDark,
    background: bg,
    primaryColor: surface,
    primaryTextColor: ink,
    primaryBorderColor: borderStrong,
    lineColor: accent,
    secondaryColor: pageBg,
    tertiaryColor: surface,
    clusterBkg: pageBg,
    clusterBorder: border,
    edgeLabelBackground: surface,
    nodeTextColor: ink,
    fontSize: '14px',
  };
}

export function MermaidViewport({
  code,
  theme,
  themeId,
  heightClass = 'h-[calc(100vh-150px)] min-h-[420px]',
}: {
  code: string;
  theme: ThemeMode;
  themeId: ThemeId;
  heightClass?: string;
}) {
  const reactId = useId().replace(/:/g, '');
  const [svg, setSvg] = useState<string>('');
  const [error, setError] = useState<string | null>(null);
  const [scale, setScale] = useState<number>(1);
  const [fitScale, setFitScale] = useState<number>(1);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const svgHostRef = useRef<HTMLDivElement | null>(null);
  const dragStart = useRef<{ x: number; y: number; px: number; py: number } | null>(null);

  useEffect(() => {
    let active = true;
    const raf = requestAnimationFrame(() => {
      if (!active) return;
      mermaid.initialize({
        ...MERMAID_CONFIG,
        theme: 'base',
        themeVariables: getMermaidThemeVars(theme),
        flowchart: { useMaxWidth: false, htmlLabels: true, curve: 'basis', padding: 16 },
      });
      mermaid
        .render(
          `mmd_${reactId}_${themeId.replace(/-/g, '_')}_${Date.now()}`,
          code || 'flowchart LR\n  A[Empty Diagram]',
        )
        .then((res) => {
          if (!active) return;
          setSvg(sanitizeMermaidSvg(res.svg));
          setError(null);
        })
        .catch((err) => {
          if (!active) return;
          setError(err instanceof Error ? err.message : String(err));
        });
    });
    return () => {
      active = false;
      cancelAnimationFrame(raf);
    };
  }, [code, reactId, theme, themeId]);

  useEffect(() => {
    if (!svg || !viewportRef.current || !svgHostRef.current) return;
    const raf = requestAnimationFrame(() => {
      const vp = viewportRef.current;
      const svgEl = svgHostRef.current?.querySelector('svg');
      if (!vp || !svgEl) return;
      const vb = svgEl.viewBox?.baseVal;
      const naturalW = (vb && vb.width > 0 ? vb.width : svgEl.getBoundingClientRect().width) || 900;
      const naturalH = (vb && vb.height > 0 ? vb.height : svgEl.getBoundingClientRect().height) || 500;
      const pad = 64;
      const nextFit = Math.min(
        1.25,
        Math.max(
          0.28,
          Math.min((vp.clientWidth - pad) / naturalW, (vp.clientHeight - pad) / naturalH),
        ),
      );
      const rounded = Number(nextFit.toFixed(2));
      setFitScale(rounded);
      setScale(rounded);
      setPan({ x: 0, y: 0 });
    });
    return () => cancelAnimationFrame(raf);
  }, [svg, fullscreen]);

  useEffect(() => {
    if (!fullscreen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setFullscreen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [fullscreen]);

  if (error) {
    return (
      <div className="rounded-xl border border-[var(--danger-border)] bg-[var(--danger-soft)] p-5 text-xs font-mono text-[var(--danger)] whitespace-pre-wrap break-words">
        Mermaid syntax error: {error}
      </div>
    );
  }

  const canvasBody = (
    <div
      ref={viewportRef}
      data-cd-region="architecture-diagram"
      className={`cd-well group relative overflow-hidden select-none max-w-full ${
        fullscreen
          ? 'w-full h-full rounded-none border-0'
          : `w-full ${heightClass} rounded-xl`
      } ${dragging ? 'cursor-grabbing' : 'cursor-grab'}`}
      onMouseDown={(e) => {
        setDragging(true);
        dragStart.current = { x: e.clientX, y: e.clientY, px: pan.x, py: pan.y };
      }}
      onMouseMove={(e) => {
        if (!dragging || !dragStart.current) return;
        setPan({
          x: dragStart.current.px + (e.clientX - dragStart.current.x),
          y: dragStart.current.py + (e.clientY - dragStart.current.y),
        });
      }}
      onMouseUp={() => setDragging(false)}
      onMouseLeave={() => setDragging(false)}
      onWheel={(e) => {
        if (e.ctrlKey || e.metaKey) {
          e.preventDefault();
          const factor = e.deltaY < 0 ? 1.1 : 0.9;
          setScale((s) => Math.min(2.6, Math.max(0.28, Number((s * factor).toFixed(2)))));
        }
      }}
    >
      {/* Floating Zoom / Pan Toolbar */}
      <div
        data-cd-ignore="true"
        className="absolute top-3 right-3 z-10 inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--surface)] p-1"
        style={{ boxShadow: 'var(--shadow-card)' }}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          onClick={() => setScale((s) => Math.max(0.28, Number((s - 0.15).toFixed(2))))}
          className="cd-btn-ghost p-1.5 rounded"
          title="Zoom out"
        >
          <ZoomOut className="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          onClick={() => {
            setScale(scale === 1 ? fitScale : 1);
            setPan({ x: 0, y: 0 });
          }}
          className="cd-btn-ghost font-mono text-[11px] text-[var(--ink-2)] px-1.5 py-1 rounded min-w-[46px] text-center"
          title="Toggle Fit / 100%"
        >
          {Math.round(scale * 100)}%
        </button>
        <button
          type="button"
          onClick={() => setScale((s) => Math.min(2.6, Number((s + 0.15).toFixed(2))))}
          className="cd-btn-ghost p-1.5 rounded"
          title="Zoom in"
        >
          <ZoomIn className="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          onClick={() => {
            setScale(fitScale);
            setPan({ x: 0, y: 0 });
          }}
          className="cd-btn-ghost p-1.5 rounded"
          title="Fit to view"
        >
          <RotateCcw className="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          onClick={() => setFullscreen((f) => !f)}
          className="cd-btn-ghost p-1.5 rounded"
          title={fullscreen ? 'Exit fullscreen' : 'Fullscreen diagram'}
        >
          {fullscreen ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
        </button>
      </div>

      <div
        data-cd-ignore="true"
        className="absolute bottom-3 left-3 z-10 font-mono text-[10px] text-[var(--muted)] bg-[var(--surface)]/90 border border-[var(--border)] rounded px-2 py-0.5 pointer-events-none opacity-0 group-hover:opacity-100 transition-opacity"
      >
        Drag to pan · Press A to annotate
      </div>

      <div className="w-full h-full flex items-center justify-center p-4 sm:p-6 overflow-hidden">
        <div
          ref={svgHostRef}
          data-mermaid-rendered={svg ? 'true' : 'false'}
          style={{
            transform: `translate(${pan.x}px, ${pan.y}px) scale(${scale})`,
            transformOrigin: 'center center',
            transition: dragging ? 'none' : 'transform 100ms ease-out',
          }}
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      </div>
    </div>
  );

  if (fullscreen) {
    return (
      <div className="fixed inset-0 z-50 bg-[var(--bg)] p-4 flex flex-col">
        {canvasBody}
      </div>
    );
  }

  return canvasBody;
}

interface DecisionsCanvasLensProps {
  snapshot: BoardSnapshot;
  theme: ThemeMode;
  themeId: ThemeId;
  onRefresh: () => void;
  onInspectDecision: (decisionId: string) => void;
}

export function DecisionsCanvasLens({
  snapshot,
  theme,
  themeId,
  onRefresh,
  onInspectDecision,
}: DecisionsCanvasLensProps) {
  const [selectedDiagId, setSelectedDiagId] = useState<string | null>(
    snapshot.diagrams[0]?.id ?? null,
  );
  const [mermaidMode, setMermaidMode] = useState<'split' | 'preview'>('preview');
  const [mermaidDraft, setMermaidDraft] = useState<string>(
    snapshot.diagrams[0]?.content ?? '',
  );
  const [savingDiag, setSavingDiag] = useState(false);
  const [confirmDeleteDiag, setConfirmDeleteDiag] = useState(false);
  const [ledgerOpen, setLedgerOpen] = useState(false);
  const {
    width: ledgerWidth,
    resizing: ledgerResizing,
    onResizeStart: onLedgerResizeStart,
  } = useDrawerWidth('contextdeck-drawer-width-ledger', 560, 380);

  const [showNewDecision, setShowNewDecision] = useState(false);
  const [decTitle, setDecTitle] = useState('');
  const [decSummary, setDecSummary] = useState('');
  const [decRationale, setDecRationale] = useState('');
  const [decStatus, setDecStatus] = useState<DecisionStatus>('accepted');
  const [decSupersedes, setDecSupersedes] = useState('');
  const [decTags, setDecTags] = useState('');

  const [showNewDiagram, setShowNewDiagram] = useState(false);
  const [newDiagTitle, setNewDiagTitle] = useState('');
  const [newDiagKind, setNewDiagKind] = useState<'mermaid' | 'excalidraw'>('mermaid');
  const [newDiagDecisions, setNewDiagDecisions] = useState('');

  const selectedDiagram =
    snapshot.diagrams.find((d) => d.id === selectedDiagId) ?? snapshot.diagrams[0] ?? null;

  useEffect(() => {
    if (selectedDiagram) {
      setMermaidDraft(selectedDiagram.content);
      setConfirmDeleteDiag(false);
    }
  }, [selectedDiagram?.id, selectedDiagram?.updatedAt]);

  const staleMap = useMemo(
    () =>
      new Map(
        snapshot.drift.staleArtifacts
          .filter((s) => s.artifactType === 'diagram')
          .map((s) => [s.artifactId, s]),
      ),
    [snapshot.drift.staleArtifacts],
  );

  const openJobByDiag = useMemo(() => {
    const map = new Map<string, RefreshJob>();
    for (const job of snapshot.jobs ?? []) {
      if (job.artifactType === 'diagram' && (job.status === 'queued' || job.status === 'claimed')) {
        map.set(job.artifactId, job);
      }
    }
    return map;
  }, [snapshot.jobs]);

  const blastRadiusCount = (decId: string) =>
    snapshot.diagrams.filter((d) => d.basedOnDecisions.includes(decId)).length +
    snapshot.media.filter((m) => m.basedOnDecisions.includes(decId)).length +
    snapshot.quizzes.filter((q) => q.basedOnDecisions.includes(decId)).length +
    snapshot.tasks.filter((t) => t.linkedDecisionIds.includes(decId)).length;

  const handleSaveMermaid = async () => {
    if (!selectedDiagram) return;
    setSavingDiag(true);
    try {
      await api.upsertDiagram(snapshot.config.slug, {
        id: selectedDiagram.id,
        title: selectedDiagram.title,
        kind: 'mermaid',
        content: mermaidDraft,
        description: selectedDiagram.description,
        basedOnDecisions: selectedDiagram.basedOnDecisions,
      });
      onRefresh();
    } finally {
      setSavingDiag(false);
    }
  };

  const handleCreateDecision = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!decTitle.trim()) return;
    const observedTarget = snapshot.decisions.find(d => d.id === decSupersedes);
    if (decSupersedes && !observedTarget) { onRefresh(); return; }
    await api.recordDecision(snapshot.config.slug, {
      title: decTitle.trim(),
      summary: decSummary.trim(),
      rationale: decRationale.trim(),
      status: decStatus,
      supersedes: decSupersedes || null,
      expectedSupersedesVersion: decSupersedes ? (observedTarget!.version ?? 1) : undefined,
      tags: decTags
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean),
    });
    setDecTitle('');
    setDecSummary('');
    setDecRationale('');
    setDecSupersedes('');
    setDecTags('');
    setShowNewDecision(false);
    onRefresh();
  };

  const handleCreateDiagram = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newDiagTitle.trim()) return;
    const defaultContent =
      newDiagKind === 'mermaid'
        ? `flowchart TB\n  A["User / Harness"] --> B["${newDiagTitle.trim()}"]\n  B --> C["Shared Context"]\n`
        : JSON.stringify(
            {
              type: 'excalidraw',
              version: 2,
              elements: [],
              appState: { viewBackgroundColor: theme === 'dark' ? '#09090b' : '#ffffff' },
            },
            null,
            2,
          );

    const created = await api.upsertDiagram(snapshot.config.slug, {
      title: newDiagTitle.trim(),
      kind: newDiagKind,
      content: defaultContent,
      basedOnDecisions: newDiagDecisions
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    });
    setNewDiagTitle('');
    setNewDiagDecisions('');
    setShowNewDiagram(false);
    setSelectedDiagId(created.id);
    onRefresh();
  };

  const handleDeleteDiagram = async (id: string) => {
    await api.deleteDiagram(snapshot.config.slug, id);
    setSelectedDiagId(null);
    setConfirmDeleteDiag(false);
    onRefresh();
  };

  const selectedStale = selectedDiagram ? staleMap.get(selectedDiagram.id) : undefined;
  const selectedActiveJob = selectedDiagram ? openJobByDiag.get(selectedDiagram.id) ?? null : null;

  return (
    <div className="space-y-3 min-w-0">
      {/* Compact Studio Header with 1-click diagram switcher buttons */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex items-center gap-1.5 flex-wrap min-w-0 max-w-full">
          {snapshot.diagrams.length === 0 ? (
            <h1 className="text-sm font-semibold text-[var(--ink)]">Architecture</h1>
          ) : (
            snapshot.diagrams.map((d) => {
              const active = selectedDiagram?.id === d.id;
              const isStale = staleMap.has(d.id);
              const job = openJobByDiag.get(d.id);
              return (
                <button
                  key={d.id}
                  type="button"
                  onClick={() => setSelectedDiagId(d.id)}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-medium transition max-w-full ${
                    active
                      ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-ink)]'
                      : 'border-[var(--border)] bg-[var(--surface)] text-[var(--ink-2)] hover:border-[var(--border-strong)] hover:text-[var(--ink)]'
                  }`}
                >
                  <span className="truncate max-w-[200px] sm:max-w-[260px]">{d.title}</span>
                  <span className="text-[10px] font-mono opacity-70 shrink-0">
                    {d.kind === 'excalidraw' ? 'canvas' : 'mmd'} · v{d.version ?? 1}
                  </span>
                  {job ? (
                    <span className="w-1.5 h-1.5 rounded-full bg-[var(--accent)] animate-pulse shrink-0" />
                  ) : isStale ? (
                    <span className="w-1.5 h-1.5 rounded-full bg-[var(--warn)] shrink-0" />
                  ) : null}
                </button>
              );
            })
          )}
        </div>

        <div className="flex items-center gap-1.5 flex-wrap">
          {selectedDiagram?.kind === 'mermaid' && (
            <>
              <button
                type="button"
                onClick={() => setMermaidMode(mermaidMode === 'split' ? 'preview' : 'split')}
                className="cd-btn-secondary inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs"
              >
                {mermaidMode === 'split' ? (
                  <>
                    <Eye className="w-3.5 h-3.5" /> Full Canvas
                  </>
                ) : (
                  <>
                    <Code2 className="w-3.5 h-3.5" /> Source
                  </>
                )}
              </button>
              {mermaidMode === 'split' && (
                <button
                  type="button"
                  disabled={savingDiag}
                  onClick={() => void handleSaveMermaid()}
                  className="cd-btn-primary inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs"
                >
                  <Save className="w-3.5 h-3.5" /> {savingDiag ? 'Saving...' : 'Save'}
                </button>
              )}
            </>
          )}

          <button
            type="button"
            onClick={() => setShowNewDiagram(true)}
            className="cd-btn-secondary inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs"
          >
            <Plus className="w-3.5 h-3.5" /> Diagram
          </button>

          <Tooltip
            title="Decision Ledger"
            content="View all accepted and superseded decisions governing this architecture, or record a new decision."
            placement="bottom"
          >
            <button
              type="button"
              onClick={() => setLedgerOpen(true)}
              className="cd-btn-secondary inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs"
            >
              <GitCommitHorizontal className="w-3.5 h-3.5 text-[var(--accent-ink)]" />
              Decisions ({snapshot.decisions.length})
            </button>
          </Tooltip>

          {selectedDiagram &&
            (confirmDeleteDiag ? (
              <div className="inline-flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => void handleDeleteDiagram(selectedDiagram.id)}
                  className="px-2 py-1 rounded text-xs font-semibold bg-[var(--danger-soft)] border border-[var(--danger-border)] text-[var(--danger)]"
                >
                  Delete
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDeleteDiag(false)}
                  className="cd-btn-ghost px-1.5 py-1 rounded text-xs"
                >
                  Cancel
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmDeleteDiag(true)}
                className="cd-btn-ghost p-1.5 rounded-lg hover:text-[var(--danger)]"
                title="Delete diagram"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            ))}
        </div>
      </div>

      {/* Linked decision chips + honest staleness actions + confirmations */}
      {selectedDiagram &&
        (selectedDiagram.basedOnDecisions.length > 0 ||
          selectedStale ||
          Object.keys(selectedDiagram.confirmations ?? {}).length > 0) && (
          <div className="space-y-2">
            {selectedDiagram.basedOnDecisions.length > 0 && (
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

            {selectedStale && (
              <div className="cd-card rounded-xl p-3.5 border-[var(--warn-border)] space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  <StatusBadge
                    status={selectedActiveJob ? 'refreshing' : 'stale'}
                    label={selectedActiveJob ? 'Refreshing' : 'Stale'}
                  />
                  <span className="text-xs text-[var(--ink-2)]">
                    {selectedStale.reasons.join(' · ')}
                  </span>
                </div>
                <StaleArtifactActions
                  boardSlug={snapshot.config.slug}
                  artifactType="diagram"
                  artifactId={selectedDiagram.id}
                  artifactVersion={selectedStale.artifactVersion ?? selectedDiagram.version ?? 1}
                  evaluationId={selectedStale.evaluationId}
                  expectedAgainst={selectedStale.expectedAgainst ?? {}}
                  activeJob={selectedActiveJob}
                  onUpdated={onRefresh}
                />
              </div>
            )}

            <ConfirmationBadges confirmations={selectedDiagram.confirmations} />
          </div>
        )}

      {/* Full-Canvas Diagram Stage */}
      {selectedDiagram ? (
        selectedDiagram.kind === 'mermaid' ? (
          <div
            className={`grid gap-3 ${
              mermaidMode === 'split' ? 'grid-cols-1 xl:grid-cols-12' : 'grid-cols-1'
            }`}
          >
            {mermaidMode === 'split' && (
              <textarea
                value={mermaidDraft}
                onChange={(e) => setMermaidDraft(e.target.value)}
                className="cd-input xl:col-span-4 w-full h-[420px] xl:h-[calc(100vh-150px)] rounded-xl p-4 font-mono text-xs leading-relaxed"
              />
            )}
            <div className={mermaidMode === 'split' ? 'xl:col-span-8 min-w-0' : 'min-w-0'}>
              <MermaidViewport code={mermaidDraft} theme={theme} themeId={themeId} />
            </div>
          </div>
        ) : (
          <Suspense
            fallback={
              <div className="h-[420px] rounded-xl border border-[var(--border)] bg-[var(--surface-2)] flex items-center justify-center text-xs text-[var(--muted)]">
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
        )
      ) : (
        <div className="cd-card rounded-xl py-24 text-center space-y-3">
          <div className="text-sm font-semibold text-[var(--ink)]">No architecture diagram yet</div>
          <button
            type="button"
            onClick={() => setShowNewDiagram(true)}
            className="cd-btn-primary inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs"
          >
            <Plus className="w-3.5 h-3.5" /> Create Mermaid or Excalidraw Diagram
          </button>
        </div>
      )}

      {/* Secondary Slide-Over Decision Ledger Drawer */}
      {ledgerOpen && (
        <div
          className="fixed inset-0 z-50 flex justify-end bg-black/45"
          onClick={() => setLedgerOpen(false)}
        >
          <aside
            data-cd-annotatable="true"
            data-cd-region="decision-ledger-drawer"
            className="relative h-full bg-[var(--surface)] border-l border-[var(--border)] flex flex-col overflow-hidden max-w-[92vw]"
            style={{ width: ledgerWidth, boxShadow: 'var(--shadow-modal)' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label="Drag to resize drawer width"
              data-cd-ignore="true"
              onMouseDown={onLedgerResizeStart}
              title="Drag edge to resize (width is remembered)"
              className="group absolute left-0 top-0 bottom-0 w-2.5 -ml-1 z-20 cursor-col-resize flex items-center justify-center"
            >
              <div
                className="w-0.5 h-full transition-colors"
                style={{ background: ledgerResizing ? 'var(--accent)' : 'transparent' }}
              />
              <div className="absolute left-0.5 top-1/2 -translate-y-1/2 w-3.5 h-8 rounded-full border border-[var(--border-strong)] bg-[var(--surface)] flex items-center justify-center opacity-0 group-hover:opacity-100 transition shadow-sm">
                <GripVertical className="w-2.5 h-2.5 text-[var(--muted)]" />
              </div>
            </div>

            <div className="flex items-center justify-between px-5 py-4 border-b border-[var(--border)] bg-[var(--surface-2)]">
              <div className="flex items-center gap-2">
                <GitCommitHorizontal className="w-4 h-4 text-[var(--accent-ink)]" />
                <h2 className="text-sm font-semibold text-[var(--ink)]">
                  Decision Ledger ({snapshot.decisions.length})
                </h2>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setLedgerOpen(false);
                    setShowNewDecision(true);
                  }}
                  className="cd-btn-primary inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs"
                >
                  <Plus className="w-3.5 h-3.5" /> Record
                </button>
                <button
                  type="button"
                  onClick={() => setLedgerOpen(false)}
                  className="cd-btn-ghost p-1.5 rounded-md"
                  aria-label="Close decision ledger"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto p-5 space-y-3">
              {snapshot.decisions.length === 0 ? (
                <div className="text-xs text-[var(--muted)]">No decisions recorded yet.</div>
              ) : (
                snapshot.decisions.map((d) => (
                  <div
                    key={d.id}
                    onClick={() => {
                      setLedgerOpen(false);
                      onInspectDecision(d.id);
                    }}
                    className={`cd-card rounded-xl p-4 space-y-2 cursor-pointer hover:border-[var(--border-strong)] transition ${
                      d.status === 'superseded' ? 'opacity-75' : ''
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 flex-wrap">
                        <StatusBadge status={d.status} />
                      </div>
                      <span className="font-mono text-[10px] text-[var(--muted)]">
                        {blastRadiusCount(d.id)} linked
                      </span>
                    </div>
                    <h3
                      className={`text-sm font-semibold ${
                        d.status === 'superseded'
                          ? 'line-through text-[var(--muted)]'
                          : 'text-[var(--ink)]'
                      }`}
                    >
                      {d.title}
                    </h3>
                    {d.summary && (
                      <p className="text-xs text-[var(--ink-2)] leading-relaxed">{d.summary}</p>
                    )}
                    {(d.supersedes || d.supersededBy) && (
                      <div className="font-mono text-[11px]">
                        {d.supersedes && (
                          <span className="text-[var(--ok)] mr-3">supersedes {d.supersedes}</span>
                        )}
                        {d.supersededBy && (
                          <span className="text-[var(--danger)]">
                            superseded by {d.supersededBy}
                          </span>
                        )}
                      </div>
                    )}
                    {d.status === 'proposed' && (
                      <button
                        type="button"
                        onClick={async (e) => {
                          e.stopPropagation();
                          await api.updateDecision(snapshot.config.slug, d.id, {
                            status: 'accepted', expectedVersion: d.version ?? 1, ...(d.supersedes ? { expectedSupersedesVersion: snapshot.decisions.find(item => item.id === d.supersedes)?.version ?? 1 } : {}),
                          });
                          onRefresh();
                        }}
                        className="cd-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 rounded text-[11px] text-[var(--ok)]"
                      >
                        <CheckCircle2 className="w-3 h-3" /> Accept
                      </button>
                    )}
                  </div>
                ))
              )}
            </div>
          </aside>
        </div>
      )}

      {/* Record Decision Modal */}
      {showNewDecision && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
          onClick={() => setShowNewDecision(false)}
        >
          <form
            onSubmit={handleCreateDecision}
            onClick={(e) => e.stopPropagation()}
            className="cd-card w-full max-w-lg rounded-xl p-5 space-y-4"
            style={{ boxShadow: 'var(--shadow-modal)' }}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-[var(--ink)]">Record Decision</h3>
              <button
                type="button"
                onClick={() => setShowNewDecision(false)}
                className="cd-btn-ghost p-1 rounded"
                aria-label="Close"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="space-y-3">
              <div>
                <label className="block text-xs font-medium text-[var(--ink-2)] mb-1">
                  Decision Title
                </label>
                <input
                  required
                  value={decTitle}
                  onChange={(e) => setDecTitle(e.target.value)}
                  placeholder="e.g. Use SQLite WAL for local query caching"
                  className="cd-input w-full rounded-lg px-3 py-2 text-xs"
                />
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-[var(--ink-2)] mb-1">
                    Status
                  </label>
                  <select
                    value={decStatus}
                    onChange={(e) => setDecStatus(e.target.value as DecisionStatus)}
                    className="cd-input w-full rounded-lg px-2.5 py-2 text-xs"
                  >
                    <option value="accepted">accepted</option>
                    <option value="proposed">proposed</option>
                    <option value="deprecated">deprecated</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-[var(--ink-2)] mb-1">
                    Supersedes (optional)
                  </label>
                  <select
                    value={decSupersedes}
                    onChange={(e) => setDecSupersedes(e.target.value)}
                    className="cd-input w-full rounded-lg px-2.5 py-2 text-xs"
                  >
                    <option value="">None</option>
                    {snapshot.decisions
                      .filter((d) => d.status !== 'superseded')
                      .map((d) => (
                        <option key={d.id} value={d.id}>
                          {d.title}
                        </option>
                      ))}
                  </select>
                </div>
              </div>
              <div>
                <label className="block text-xs font-medium text-[var(--ink-2)] mb-1">
                  Summary
                </label>
                <input
                  value={decSummary}
                  onChange={(e) => setDecSummary(e.target.value)}
                  placeholder="1-sentence architectural rule"
                  className="cd-input w-full rounded-lg px-3 py-2 text-xs"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-[var(--ink-2)] mb-1">
                  Rationale (Markdown)
                </label>
                <textarea
                  rows={4}
                  value={decRationale}
                  onChange={(e) => setDecRationale(e.target.value)}
                  className="cd-input w-full rounded-lg px-3 py-2 text-xs"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-[var(--ink-2)] mb-1">
                  Tags (comma separated)
                </label>
                <input
                  value={decTags}
                  onChange={(e) => setDecTags(e.target.value)}
                  placeholder="storage, latency"
                  className="cd-input w-full rounded-lg px-3 py-2 text-xs"
                />
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowNewDecision(false)}
                className="cd-btn-ghost px-3 py-1.5 rounded-lg text-xs"
              >
                Cancel
              </button>
              <button type="submit" className="cd-btn-primary px-4 py-1.5 rounded-lg text-xs">
                Save Decision
              </button>
            </div>
          </form>
        </div>
      )}

      {/* New Diagram Modal */}
      {showNewDiagram && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
          onClick={() => setShowNewDiagram(false)}
        >
          <form
            onSubmit={handleCreateDiagram}
            onClick={(e) => e.stopPropagation()}
            className="cd-card w-full max-w-md rounded-xl p-5 space-y-4"
            style={{ boxShadow: 'var(--shadow-modal)' }}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-[var(--ink)]">New Visual Diagram</h3>
              <button
                type="button"
                onClick={() => setShowNewDiagram(false)}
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
                  value={newDiagTitle}
                  onChange={(e) => setNewDiagTitle(e.target.value)}
                  placeholder="e.g. Sync Pipeline Sequence"
                  className="cd-input w-full rounded-lg px-3 py-2 text-xs"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-[var(--ink-2)] mb-1">Engine</label>
                <select
                  value={newDiagKind}
                  onChange={(e) => setNewDiagKind(e.target.value as 'mermaid' | 'excalidraw')}
                  className="cd-input w-full rounded-lg px-3 py-2 text-xs"
                >
                  <option value="mermaid">Mermaid (Code-Driven Diagram)</option>
                  <option value="excalidraw">Excalidraw (Interactive Whiteboard)</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-[var(--ink-2)] mb-1">
                  Based on Decisions (optional)
                </label>
                <input
                  value={newDiagDecisions}
                  onChange={(e) => setNewDiagDecisions(e.target.value)}
                  placeholder="dec_001, dec_002"
                  className="cd-input w-full rounded-lg px-3 py-2 text-xs"
                />
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowNewDiagram(false)}
                className="cd-btn-ghost px-3 py-1.5 rounded-lg text-xs"
              >
                Cancel
              </button>
              <button type="submit" className="cd-btn-primary px-4 py-1.5 rounded-lg text-xs">
                Create Diagram
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
