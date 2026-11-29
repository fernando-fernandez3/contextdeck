import { Suspense, lazy, useEffect, useId, useMemo, useRef, useState } from 'react';
import mermaid from 'mermaid';
import {
  AlertTriangle,
  CheckCircle2,
  Code2,
  Eye,
  GitCommitHorizontal,
  GripVertical,
  Maximize2,
  Minimize2,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Trash2,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type { BoardSnapshot, DecisionStatus, Diagram } from '../types';
import type { ThemeId, ThemeMode } from '../theme';
import { api } from '../api';
import { useDrawerWidth } from '../utils/useDrawerWidth';
import { MarkdownView, StatusBadge } from './Badge';
import { Tooltip } from './Tooltip';

const ExcalidrawLazy = lazy(async () => {
  const mod = await import('@excalidraw/excalidraw');
  return { default: mod.Excalidraw };
});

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
  heightClass = 'h-[calc(100vh-118px)] min-h-[600px]',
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
        startOnLoad: false,
        theme: 'base',
        themeVariables: getMermaidThemeVars(theme),
        securityLevel: 'loose',
        flowchart: { useMaxWidth: false, htmlLabels: true, curve: 'basis', padding: 16 },
        fontFamily: '-apple-system, BlinkMacSystemFont, "SF Pro Text", Inter, sans-serif',
      });
      mermaid
        .render(`mmd_${reactId}_${themeId.replace(/-/g, '_')}_${Date.now()}`, code || 'flowchart LR\n  A[Empty Diagram]')
        .then((res) => {
          if (!active) return;
          setSvg(res.svg);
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
      const pad = 72;
      const nextFit = Math.min(
        1.25,
        Math.max(0.28, Math.min((vp.clientWidth - pad) / naturalW, (vp.clientHeight - pad) / naturalH)),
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
      <div className="rounded-xl border border-[var(--danger-border)] bg-[var(--danger-soft)] p-5 text-xs font-mono text-[var(--danger)] whitespace-pre-wrap">
        Mermaid syntax error: {error}
      </div>
    );
  }

  const canvasBody = (
    <div
      ref={viewportRef}
      data-cd-region="architecture-diagram"
      className={`cd-well group relative overflow-hidden select-none ${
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
        className="absolute top-3.5 right-3.5 z-10 inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--surface)] p-1"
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

      <div className="w-full h-full flex items-center justify-center p-6 overflow-hidden">
        <div
          ref={svgHostRef}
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

function ExcalidrawEditor({
  diagram,
  theme,
  onSave,
}: {
  diagram: Diagram;
  theme: ThemeMode;
  onSave: (content: string) => Promise<void>;
}) {
  const latestRef = useRef<{ elements: readonly unknown[]; appState?: Record<string, unknown> } | null>(null);
  const [saving, setSaving] = useState(false);
  const defaultBg = theme === 'dark' ? '#14171b' : '#ffffff';

  const initialData = useMemo(() => {
    try {
      const parsed = JSON.parse(diagram.content || '{}');
      return {
        elements: Array.isArray(parsed.elements) ? parsed.elements : [],
        appState: {
          theme,
          viewBackgroundColor: defaultBg,
          ...(parsed.appState ?? {}),
        },
      };
    } catch {
      return {
        elements: [],
        appState: { theme, viewBackgroundColor: defaultBg },
      };
    }
  }, [diagram.id, diagram.updatedAt, theme, defaultBg]);

  const handleSave = async () => {
    setSaving(true);
    try {
      const payload = {
        type: 'excalidraw',
        version: 2,
        source: 'contextdeck',
        elements: latestRef.current?.elements ?? initialData.elements,
        appState: {
          viewBackgroundColor: latestRef.current?.appState?.viewBackgroundColor ?? defaultBg,
        },
      };
      await onSave(JSON.stringify(payload, null, 2));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-2.5" data-cd-region="architecture-excalidraw">
      <div className="flex justify-end">
        <button
          disabled={saving}
          onClick={handleSave}
          className="cd-btn-primary inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs"
        >
          <Save className="w-3.5 h-3.5" /> {saving ? 'Saving...' : 'Save Excalidraw to Git'}
        </button>
      </div>
      <div className="h-[calc(100vh-160px)] min-h-[560px] w-full rounded-xl overflow-hidden border border-[var(--border)]">
        <Suspense
          fallback={
            <div className="h-full flex items-center justify-center text-xs text-[var(--muted)]">
              Loading Excalidraw canvas...
            </div>
          }
        >
          <ExcalidrawLazy
            key={`${diagram.id}-${theme}`}
            initialData={initialData as never}
            theme={theme}
            onChange={(elements, appState) => {
              latestRef.current = {
                elements,
                appState: { viewBackgroundColor: appState.viewBackgroundColor },
              };
            }}
          />
        </Suspense>
      </div>
    </div>
  );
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

  const staleMap = new Map(
    snapshot.drift.staleArtifacts
      .filter((s) => s.artifactType === 'diagram')
      .map((s) => [s.artifactId, s]),
  );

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
    await api.recordDecision(snapshot.config.slug, {
      title: decTitle.trim(),
      summary: decSummary.trim(),
      rationale: decRationale.trim(),
      status: decStatus,
      supersedes: decSupersedes || null,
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
              appState: { viewBackgroundColor: theme === 'dark' ? '#14171b' : '#ffffff' },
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

  return (
    <div className="space-y-3">
      {/* Slim Single-Row Header — Maximum Space Reserved for the Diagram */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 flex-wrap min-w-0">
          {snapshot.diagrams.length > 1 ? (
            <select
              aria-label="Select Diagram"
              value={selectedDiagram?.id ?? ''}
              onChange={(e) => setSelectedDiagId(e.target.value)}
              className="cd-input rounded-lg px-2.5 py-1.5 text-xs font-semibold"
            >
              {snapshot.diagrams.map((d) => (
                <option key={d.id} value={d.id}>
                  [{d.kind}] {d.title}
                </option>
              ))}
            </select>
          ) : (
            <h1 className="text-sm font-semibold text-[var(--ink)] truncate">
              {selectedDiagram ? selectedDiagram.title : 'Architecture'}
            </h1>
          )}

          {selectedDiagram && selectedDiagram.basedOnDecisions.length > 0 && (
            <div className="hidden sm:flex items-center gap-1">
              {selectedDiagram.basedOnDecisions.map((id) => (
                <button
                  key={id}
                  onClick={() => onInspectDecision(id)}
                  className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-[var(--accent-soft)] text-[var(--accent-ink)] hover:underline"
                  title={`Inspect ${id}`}
                >
                  {id}
                </button>
              ))}
            </div>
          )}

          {selectedDiagram && staleMap.has(selectedDiagram.id) && (
            <button
              onClick={async () => {
                await api.refreshArtifact(snapshot.config.slug, 'diagram', selectedDiagram.id);
                onRefresh();
              }}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-[var(--warn-border)] bg-[var(--warn-soft)] text-[11px] font-medium text-[var(--warn)]"
              title="Click to mark aligned with latest decisions"
            >
              <AlertTriangle className="w-3 h-3" /> Outdated · Mark Aligned
            </button>
          )}
        </div>

        <div className="flex items-center gap-1.5 flex-wrap">
          {selectedDiagram?.kind === 'mermaid' && (
            <>
              <button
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
                  onClick={() => void handleDeleteDiagram(selectedDiagram.id)}
                  className="px-2 py-1 rounded text-xs font-semibold bg-[var(--danger-soft)] border border-[var(--danger-border)] text-[var(--danger)]"
                >
                  Delete
                </button>
                <button
                  onClick={() => setConfirmDeleteDiag(false)}
                  className="cd-btn-ghost px-1.5 py-1 rounded text-xs"
                >
                  Cancel
                </button>
              </div>
            ) : (
              <button
                onClick={() => setConfirmDeleteDiag(true)}
                className="cd-btn-ghost p-1.5 rounded-lg hover:text-[var(--danger)]"
                title="Delete diagram"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            ))}
        </div>
      </div>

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
                className="cd-input xl:col-span-4 w-full h-[calc(100vh-118px)] min-h-[600px] rounded-xl p-4 font-mono text-xs leading-relaxed"
              />
            )}
            <div className={mermaidMode === 'split' ? 'xl:col-span-8' : ''}>
              <MermaidViewport code={mermaidDraft} theme={theme} themeId={themeId} />
            </div>
          </div>
        ) : (
          <ExcalidrawEditor
            diagram={selectedDiagram}
            theme={theme}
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
        )
      ) : (
        <div className="cd-card rounded-xl py-24 text-center space-y-3">
          <div className="text-sm font-semibold text-[var(--ink)]">No architecture diagram yet</div>
          <button
            onClick={() => setShowNewDiagram(true)}
            className="cd-btn-primary inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs"
          >
            <Plus className="w-3.5 h-3.5" /> Create Mermaid or Excalidraw Diagram
          </button>
        </div>
      )}

      {/* Secondary Slide-Over Decision Ledger Drawer (out of the way until opened) */}
      {ledgerOpen && (
        <div className="fixed inset-0 z-50 flex justify-end bg-black/40" onClick={() => setLedgerOpen(false)}>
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
                  onClick={() => {
                    setLedgerOpen(false);
                    setShowNewDecision(true);
                  }}
                  className="cd-btn-primary inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs"
                >
                  <Plus className="w-3.5 h-3.5" /> Record
                </button>
                <button onClick={() => setLedgerOpen(false)} className="cd-btn-ghost p-1.5 rounded-md">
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
                        <span className="font-mono text-xs font-semibold px-2 py-0.5 rounded bg-[var(--accent-soft)] text-[var(--accent-ink)]">
                          {d.id}
                        </span>
                        <StatusBadge status={d.status} />
                      </div>
                      <span className="font-mono text-[10px] text-[var(--muted)]">
                        {blastRadiusCount(d.id)} linked
                      </span>
                    </div>
                    <h3
                      className={`text-sm font-semibold ${
                        d.status === 'superseded' ? 'line-through text-[var(--muted)]' : 'text-[var(--ink)]'
                      }`}
                    >
                      {d.title}
                    </h3>
                    {d.summary && <p className="text-xs text-[var(--ink-2)] leading-relaxed">{d.summary}</p>}
                    {(d.supersedes || d.supersededBy) && (
                      <div className="font-mono text-[11px]">
                        {d.supersedes && <span className="text-[var(--ok)] mr-3">supersedes {d.supersedes}</span>}
                        {d.supersededBy && <span className="text-[var(--danger)]">superseded by {d.supersededBy}</span>}
                      </div>
                    )}
                    {d.status === 'proposed' && (
                      <button
                        onClick={async (e) => {
                          e.stopPropagation();
                          await api.updateDecision(snapshot.config.slug, d.id, { status: 'accepted' });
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

      {showNewDecision && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <form
            onSubmit={handleCreateDecision}
            className="cd-card w-full max-w-lg rounded-xl p-5 space-y-4"
            style={{ boxShadow: 'var(--shadow-modal)' }}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-[var(--ink)]">Record Decision</h3>
              <button type="button" onClick={() => setShowNewDecision(false)} className="cd-btn-ghost p-1 rounded">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="space-y-3">
              <div>
                <label className="block text-xs font-medium text-[var(--ink-2)] mb-1">Decision Title</label>
                <input
                  required
                  value={decTitle}
                  onChange={(e) => setDecTitle(e.target.value)}
                  placeholder="e.g. Stack video chapters vertically next to the player"
                  className="cd-input w-full rounded-lg px-3 py-2 text-xs"
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-[var(--ink-2)] mb-1">Status</label>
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
                    Supersedes (auto-flags stale artifacts)
                  </label>
                  <select
                    value={decSupersedes}
                    onChange={(e) => setDecSupersedes(e.target.value)}
                    className="cd-input w-full rounded-lg px-2.5 py-2 text-xs"
                  >
                    <option value="">None (New decision)</option>
                    {snapshot.decisions
                      .filter((d) => d.status !== 'superseded')
                      .map((d) => (
                        <option key={d.id} value={d.id}>
                          {d.id} · {d.title}
                        </option>
                      ))}
                  </select>
                </div>
              </div>
              <div>
                <label className="block text-xs font-medium text-[var(--ink-2)] mb-1">One-line Summary</label>
                <input
                  value={decSummary}
                  onChange={(e) => setDecSummary(e.target.value)}
                  className="cd-input w-full rounded-lg px-3 py-2 text-xs"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-[var(--ink-2)] mb-1">Rationale (Markdown)</label>
                <textarea
                  rows={3}
                  value={decRationale}
                  onChange={(e) => setDecRationale(e.target.value)}
                  className="cd-input w-full rounded-lg px-3 py-2 text-xs"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-[var(--ink-2)] mb-1">Tags (comma-separated)</label>
                <input
                  value={decTags}
                  onChange={(e) => setDecTags(e.target.value)}
                  placeholder="ux, architecture"
                  className="cd-input w-full rounded-lg px-3 py-2 text-xs"
                />
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setShowNewDecision(false)} className="cd-btn-ghost px-3 py-1.5 rounded-lg text-xs">
                Cancel
              </button>
              <button type="submit" className="cd-btn-primary px-4 py-1.5 rounded-lg text-xs">
                Record Decision
              </button>
            </div>
          </form>
        </div>
      )}

      {showNewDiagram && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <form
            onSubmit={handleCreateDiagram}
            className="cd-card w-full max-w-md rounded-xl p-5 space-y-4"
            style={{ boxShadow: 'var(--shadow-modal)' }}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-[var(--ink)]">Create Diagram</h3>
              <button type="button" onClick={() => setShowNewDiagram(false)} className="cd-btn-ghost p-1 rounded">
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
                  placeholder="e.g. Request Lifecycle Sequence"
                  className="cd-input w-full rounded-lg px-3 py-2 text-xs"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-[var(--ink-2)] mb-1">Engine</label>
                <select
                  value={newDiagKind}
                  onChange={(e) => setNewDiagKind(e.target.value as 'mermaid' | 'excalidraw')}
                  className="cd-input w-full rounded-lg px-2.5 py-2 text-xs"
                >
                  <option value="mermaid">Mermaid (Diagrams as Code)</option>
                  <option value="excalidraw">Excalidraw (Freeform Whiteboard)</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-[var(--ink-2)] mb-1">
                  Based on Decision IDs (optional)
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
              <button type="button" onClick={() => setShowNewDiagram(false)} className="cd-btn-ghost px-3 py-1.5 rounded-lg text-xs">
                Cancel
              </button>
              <button type="submit" className="cd-btn-primary px-4 py-1.5 rounded-lg text-xs">
                Create
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
