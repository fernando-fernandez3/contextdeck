import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Cpu,
  Database,
  FileCode2,
  GitBranch,
  Layers,
  Pause,
  Play,
  Plug,
  Server,
  Workflow,
  X,
  Layout,
} from 'lucide-react';
import type { ArchEdge, ArchNode, BoardDossier } from '../../../src/schema';
import { api, type FileSnippet } from '../api';

interface ArchitectureExplorerProps {
  dossier: BoardDossier;
  depth: 1 | 2 | 3;
  selectedNodeId: string | null;
  onSelectNode: (nodeId: string | null) => void;
  onJumpDecision?: (decisionId: string) => void;
}

const KIND_ICON: Record<ArchNode['kind'], React.ComponentType<{ className?: string }>> = {
  ui: Layout,
  engine: Cpu,
  storage: Database,
  integration: Plug,
  pipeline: Workflow,
  runtime: Server,
};

interface EdgeGeometry {
  edge: ArchEdge;
  path: string;
  midX: number;
  midY: number;
}

export function ArchitectureExplorer({
  dossier,
  depth,
  selectedNodeId,
  onSelectNode,
  onJumpDecision,
}: ArchitectureExplorerProps) {
  const { layers, nodes, edges, flows, overview } = dossier.architecture;
  const [activeFlowId, setActiveFlowId] = useState<string | null>(null);
  const [stepIdx, setStepIdx] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [filePreview, setFilePreview] = useState<FileSnippet | null>(null);
  const [loadingFile, setLoadingFile] = useState<string | null>(null);

  const containerRef = useRef<HTMLDivElement>(null);
  const nodeRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const [edgeGeoms, setEdgeGeoms] = useState<EdgeGeometry[]>([]);
  const [svgSize, setSvgSize] = useState({ width: 0, height: 0 });

  const sortedLayers = useMemo(() => [...layers].sort((a, b) => a.order - b.order), [layers]);
  const activeFlow = useMemo(() => flows.find((f) => f.id === activeFlowId) ?? null, [flows, activeFlowId]);
  const activeStep = activeFlow ? activeFlow.steps[stepIdx] ?? activeFlow.steps[0] ?? null : null;

  // Reset flow when switching boards
  useEffect(() => {
    setActiveFlowId(null);
    setStepIdx(0);
    setPlaying(false);
    setFilePreview(null);
  }, [dossier.slug]);

  // Auto-select node when stepping through a flow
  useEffect(() => {
    if (activeStep) {
      onSelectNode(activeStep.nodeId);
    }
  }, [activeStep?.nodeId, activeFlowId]);

  // Auto-play timer for execution flows
  useEffect(() => {
    if (!playing || !activeFlow || activeFlow.steps.length <= 1) return;
    const id = window.setInterval(() => {
      setStepIdx((prev) => (prev + 1) % activeFlow.steps.length);
    }, 3200);
    return () => window.clearInterval(id);
  }, [playing, activeFlow]);

  // Recompute crisp SVG connector geometry whenever layout or font scale changes
  const computeEdges = () => {
    const root = containerRef.current;
    if (!root) return;
    const rootRect = root.getBoundingClientRect();
    setSvgSize({ width: rootRect.width, height: rootRect.height });

    const geoms: EdgeGeometry[] = [];
    for (const edge of edges) {
      const fromEl = nodeRefs.current.get(edge.from);
      const toEl = nodeRefs.current.get(edge.to);
      if (!fromEl || !toEl) continue;
      const f = fromEl.getBoundingClientRect();
      const t = toEl.getBoundingClientRect();

      const fromCx = f.left - rootRect.left + f.width / 2;
      const fromCy = f.top - rootRect.top + f.height / 2;
      const toCx = t.left - rootRect.left + t.width / 2;
      const toCy = t.top - rootRect.top + t.height / 2;

      const sameRow = Math.abs(fromCy - toCy) < 40;
      let sx: number;
      let sy: number;
      let tx: number;
      let ty: number;
      let pathStr: string;

      if (sameRow) {
        const goRight = toCx >= fromCx;
        sx = (goRight ? f.right : f.left) - rootRect.left;
        sy = fromCy;
        tx = (goRight ? t.left : t.right) - rootRect.left;
        ty = toCy;
        const dx = Math.max(24, Math.abs(tx - sx) * 0.45);
        pathStr = `M ${sx} ${sy} C ${sx + (goRight ? dx : -dx)} ${sy}, ${tx + (goRight ? -dx : dx)} ${ty}, ${tx} ${ty}`;
      } else {
        const goDown = toCy > fromCy;
        sx = fromCx;
        sy = (goDown ? f.bottom : f.top) - rootRect.top;
        tx = toCx;
        ty = (goDown ? t.top : t.bottom) - rootRect.top;
        const dy = Math.max(28, Math.abs(ty - sy) * 0.5);
        pathStr = `M ${sx} ${sy} C ${sx} ${sy + (goDown ? dy : -dy)}, ${tx} ${ty + (goDown ? -dy : dy)}, ${tx} ${ty}`;
      }

      geoms.push({
        edge,
        path: pathStr,
        midX: (sx + tx) / 2,
        midY: (sy + ty) / 2,
      });
    }
    setEdgeGeoms(geoms);
  };

  useLayoutEffect(() => {
    computeEdges();
    const ro = new ResizeObserver(() => computeEdges());
    if (containerRef.current) ro.observe(containerRef.current);
    window.addEventListener('resize', computeEdges);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', computeEdges);
    };
  }, [nodes, edges, activeFlowId, selectedNodeId]);

  const effectiveNodeId = selectedNodeId ?? nodes[0]?.id ?? null;
  const inspectedNode = nodes.find((n) => n.id === effectiveNodeId) ?? null;

  const flowNodeIds = useMemo(
    () => new Set(activeFlow ? activeFlow.steps.map((s) => s.nodeId) : []),
    [activeFlow],
  );
  const flowEdgeIds = useMemo(
    () => new Set(activeFlow ? activeFlow.steps.map((s) => s.edgeId).filter(Boolean) : []),
    [activeFlow],
  );

  const openFile = async (relPath: string) => {
    if (filePreview?.path === relPath) {
      setFilePreview(null);
      return;
    }
    setLoadingFile(relPath);
    try {
      const snippet = await api.readFile(dossier.slug, relPath);
      setFilePreview(snippet);
    } catch {
      setFilePreview({ path: relPath, content: '// Unable to read file snippet from local checkout.', totalLines: 1 });
    } finally {
      setLoadingFile(null);
    }
  };

  const linkedDecisions = useMemo(() => {
    if (!inspectedNode) return [];
    return dossier.state.decisions.filter(
      (d) => inspectedNode.decisionIds.includes(d.id) || d.linkedNodeIds.includes(inspectedNode.id),
    );
  }, [inspectedNode, dossier.state.decisions]);

  return (
    <section className="card-surface overflow-hidden">
      {/* Header + Flow Selector Pills */}
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[var(--border)] px-5 py-4">
        <div className="flex items-start gap-2.5 min-w-0 max-w-2xl">
          <Layers className="h-4 w-4 shrink-0 text-[var(--accent)] mt-0.5" />
          <div className="min-w-0">
            <h2 className="text-[0.95rem] font-semibold tracking-tight text-[var(--ink)]">
              Interactive Architecture &amp; Data Flow
            </h2>
            <p className="mt-0.5 text-xs leading-relaxed text-[var(--ink-secondary)]">{overview}</p>
          </div>
        </div>

        {/* Execution Flow Pills */}
        <div className="flex flex-wrap items-center gap-1.5" role="tablist" aria-label="Execution Flows">
          <button
            type="button"
            onClick={() => {
              setActiveFlowId(null);
              setPlaying(false);
            }}
            className={`px-2.5 py-1 text-xs font-medium rounded-md border transition-colors cursor-pointer ${
              activeFlowId === null
                ? 'bg-[var(--accent-soft)] text-[var(--accent)] border-[var(--accent-border)]'
                : 'bg-[var(--surface)] text-[var(--ink-secondary)] border-[var(--border)] hover:bg-[var(--surface-subtle)]'
            }`}
          >
            System Map
          </button>
          {flows.length > 0 && <span className="h-4 w-px bg-[var(--border)] mx-0.5 hidden sm:inline-block" />}
          {flows.map((flow) => (
            <button
              key={flow.id}
              type="button"
              onClick={() => {
                setActiveFlowId(flow.id);
                setStepIdx(0);
                setPlaying(false);
              }}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded-md border transition-colors cursor-pointer ${
                activeFlowId === flow.id
                  ? 'bg-[var(--accent-soft)] text-[var(--accent)] border-[var(--accent-border)]'
                  : 'bg-[var(--surface)] text-[var(--ink-secondary)] border-[var(--border)] hover:bg-[var(--surface-subtle)]'
              }`}
            >
              <Play className="h-3 w-3 shrink-0 opacity-75" />
              {flow.title}
            </button>
          ))}
        </div>
      </div>

      {/* Active Flow Stepper Bar */}
      {activeFlow && activeStep && (
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border)] bg-[var(--accent-soft)] px-5 py-3">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 text-xs font-mono-ui text-[var(--accent)] font-semibold">
              <span>
                STEP {stepIdx + 1} / {activeFlow.steps.length}
              </span>
              <span className="opacity-50">·</span>
              <span className="text-[var(--ink)] font-sans font-semibold">{activeStep.title}</span>
            </div>
            <p className="mt-0.5 text-sm text-[var(--ink-secondary)]">{activeStep.caption}</p>
            {activeStep.dataSample && (
              <code className="mt-1.5 inline-block rounded bg-[var(--surface)] border border-[var(--border)] px-2 py-0.5 text-xs font-mono-ui text-[var(--ink)]">
                {activeStep.dataSample}
              </code>
            )}
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => {
                setPlaying(false);
                setStepIdx((p) => (p - 1 + activeFlow.steps.length) % activeFlow.steps.length);
              }}
              className="btn-secondary p-1.5 cursor-pointer"
              aria-label="Previous step"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => setPlaying((p) => !p)}
              className="btn-primary flex items-center gap-1.5 px-3 py-1.5 text-xs cursor-pointer"
            >
              {playing ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
              {playing ? 'Pause' : 'Walkthrough'}
            </button>
            <button
              type="button"
              onClick={() => {
                setPlaying(false);
                setStepIdx((p) => (p + 1) % activeFlow.steps.length);
              }}
              className="btn-secondary p-1.5 cursor-pointer"
              aria-label="Next step"
            >
              <ChevronRight className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}

      {/* Main Split: Interactive Layered Graph (left, sticky) + Docked Subsystem Inspector (right) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 items-start">
        {/* Left: Interactive Layered Map */}
        <div className="lg:col-span-7 xl:col-span-8 lg:sticky lg:top-16 p-5 bg-[var(--surface-subtle)]/50 border-b lg:border-b-0 lg:border-r border-[var(--border)]">
          <div ref={containerRef} className="relative space-y-7">
            {/* SVG Data-Flow Connectors Overlay */}
            <svg
              className="pointer-events-none absolute inset-0 overflow-visible z-[5]"
              width={svgSize.width}
              height={svgSize.height}
              aria-hidden="true"
            >
              <defs>
                <marker id="arrow-muted" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                  <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--border-strong)" />
                </marker>
                <marker id="arrow-active" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                  <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--accent)" />
                </marker>
              </defs>
              {edgeGeoms.map(({ edge, path }) => {
                const isStepEdge = activeStep?.edgeId === edge.id;
                const isFlowEdge = activeFlow ? flowEdgeIds.has(edge.id) : false;
                const isNodeConnected =
                  !activeFlow && (edge.from === effectiveNodeId || edge.to === effectiveNodeId);
                const highlighted = isStepEdge || isNodeConnected;
                const dimmed = activeFlow ? !isFlowEdge && !isStepEdge : Boolean(effectiveNodeId && !isNodeConnected);
                return (
                  <path
                    key={edge.id}
                    d={path}
                    fill="none"
                    stroke={highlighted || isFlowEdge ? 'var(--accent)' : 'var(--border-strong)'}
                    strokeWidth={isStepEdge ? 2.5 : highlighted ? 2 : 1.4}
                    strokeOpacity={dimmed ? 0.42 : isStepEdge ? 1 : 0.85}
                    className={isStepEdge ? 'edge-animated' : ''}
                    markerEnd={highlighted || isFlowEdge ? 'url(#arrow-active)' : 'url(#arrow-muted)'}
                  />
                );
              })}
            </svg>

            {/* Architectural Layers & Subsystem Nodes */}
            {sortedLayers.map((layer) => {
              const layerNodes = nodes.filter((n) => n.layerId === layer.id);
              if (layerNodes.length === 0) return null;
              return (
                <div key={layer.id} className="relative z-10">
                  <div className="mb-2.5 flex flex-wrap items-baseline justify-between gap-2">
                    <span className="relative z-20 inline-block rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono-ui text-[0.7rem] font-semibold uppercase tracking-wider text-[var(--ink-muted)]">
                      {layer.label}
                    </span>
                    <span className="relative z-20 rounded bg-[var(--surface-subtle)] px-1.5 text-xs text-[var(--ink-muted)] hidden sm:inline">
                      {layer.subtitle}
                    </span>
                  </div>
                  <div
                    className={`grid gap-3 ${
                      layerNodes.length === 1
                        ? 'grid-cols-1 max-w-md'
                        : layerNodes.length === 2
                          ? 'grid-cols-1 sm:grid-cols-2'
                          : 'grid-cols-1 sm:grid-cols-2 xl:grid-cols-3'
                    }`}
                  >
                    {layerNodes.map((node) => {
                      const Icon = KIND_ICON[node.kind] ?? Cpu;
                      const isSelected = effectiveNodeId === node.id;
                      const isStepActive = activeStep?.nodeId === node.id;
                      const isDimmed = Boolean(activeFlow && !flowNodeIds.has(node.id));
                      const stepNum = activeFlow
                        ? activeFlow.steps.findIndex((s) => s.nodeId === node.id) + 1
                        : 0;
                      return (
                        <button
                          key={node.id}
                          ref={(el) => {
                            if (el) nodeRefs.current.set(node.id, el);
                            else nodeRefs.current.delete(node.id);
                          }}
                          type="button"
                          onClick={() => {
                            onSelectNode(node.id);
                            setFilePreview(null);
                          }}
                          className={`group text-left rounded-xl p-3.5 border transition-all cursor-pointer ${
                            isStepActive || isSelected
                              ? 'bg-[var(--surface)] border-[var(--accent)] ring-2 ring-[var(--accent)]/25'
                              : 'bg-[var(--surface)] border-[var(--border)] hover:border-[var(--border-strong)]'
                          } ${isDimmed ? 'opacity-40' : 'opacity-100'}`}
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div className="flex items-center gap-2 min-w-0">
                              <span
                                className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md border ${
                                  isSelected || isStepActive
                                    ? 'bg-[var(--accent-soft)] border-[var(--accent-border)] text-[var(--accent)]'
                                    : 'bg-[var(--surface-subtle)] border-[var(--border)] text-[var(--ink-secondary)]'
                                }`}
                              >
                                <Icon className="h-3.5 w-3.5" />
                              </span>
                              <span className="font-semibold text-sm text-[var(--ink)] leading-snug">
                                {node.label}
                              </span>
                            </div>
                            {stepNum > 0 ? (
                              <span className="shrink-0 rounded-full bg-[var(--accent)] px-1.5 py-0.5 font-mono-ui text-[0.65rem] font-bold text-white dark:text-[#0b1918]">
                                {stepNum}
                              </span>
                            ) : (
                              <span className="shrink-0 font-mono-ui text-[0.65rem] uppercase text-[var(--ink-muted)]">
                                {node.kind}
                              </span>
                            )}
                          </div>
                          {depth >= 2 && (
                            <p className="mt-1.5 text-xs leading-relaxed text-[var(--ink-secondary)]">
                              {node.summary}
                            </p>
                          )}
                          {depth >= 2 && node.metrics && (
                            <div className="mt-2 font-mono-ui text-[0.68rem] text-[var(--ink-muted)]">
                              {node.metrics}
                            </div>
                          )}
                          {depth === 3 && node.files.length > 0 && (
                            <div className="mt-2 flex flex-wrap gap-1 pt-2 border-t border-[var(--border)]">
                              {node.files.slice(0, 3).map((f) => (
                                <span
                                  key={f}
                                  className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono-ui text-[0.65rem] text-[var(--ink-muted)] break-all"
                                >
                                  {f}
                                </span>
                              ))}
                            </div>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* Right: Docked Subsystem Inspector */}
        <div className="lg:col-span-5 xl:col-span-4 p-5 bg-[var(--surface)] flex flex-col justify-between gap-4">
          {inspectedNode ? (
            <div className="space-y-4">
              <div>
                <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
                  <span className="font-mono-ui text-[0.7rem] uppercase tracking-wider text-[var(--accent)] font-semibold whitespace-nowrap">
                    Subsystem Inspector · {inspectedNode.kind}
                  </span>
                  {inspectedNode.metrics && (
                    <span className="font-mono-ui text-xs text-[var(--ink-muted)] whitespace-nowrap">{inspectedNode.metrics}</span>
                  )}
                </div>
                <h3 className="mt-1 text-lg font-semibold tracking-tight text-[var(--ink)]">
                  {inspectedNode.label}
                </h3>
              </div>

              <div className="space-y-1.5">
                <div className="font-mono-ui text-[0.68rem] uppercase tracking-wider text-[var(--ink-muted)]">
                  Under the hood
                </div>
                <p className="text-sm leading-relaxed text-[var(--ink-secondary)]">{inspectedNode.deepDive}</p>
              </div>

              <div className="card-subtle p-3.5 space-y-1">
                <div className="font-mono-ui text-[0.68rem] uppercase tracking-wider text-[var(--accent)] font-semibold">
                  Why this design
                </div>
                <p className="text-sm leading-relaxed text-[var(--ink)]">{inspectedNode.whyThisDesign}</p>
              </div>

              {/* Connected Data Flows */}
              {edges.some((e) => e.from === inspectedNode.id || e.to === inspectedNode.id) && (
                <div className="space-y-1.5">
                  <div className="font-mono-ui text-[0.68rem] uppercase tracking-wider text-[var(--ink-muted)]">
                    Interfaces &amp; Data Flow
                  </div>
                  <div className="space-y-2">
                    {edges
                      .filter((e) => e.from === inspectedNode.id || e.to === inspectedNode.id)
                      .slice(0, 4)
                      .map((e) => {
                        const isOut = e.from === inspectedNode.id;
                        const peer = nodes.find((n) => n.id === (isOut ? e.to : e.from));
                        return (
                          <div
                            key={e.id}
                            className="rounded-lg border border-[var(--border)] px-3 py-2 text-xs space-y-1"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-1.5">
                              <span className="font-mono-ui text-[var(--accent)] font-semibold">
                                {isOut ? '→' : '←'} {peer?.label ?? (isOut ? e.to : e.from)}
                              </span>
                              <span className="font-mono-ui text-[0.65rem] text-[var(--ink-secondary)] bg-[var(--surface-subtle)] border border-[var(--border)] px-1.5 py-0.5 rounded">
                                {e.protocol}
                              </span>
                            </div>
                            <div className="text-[var(--ink-secondary)] leading-relaxed">
                              {e.label} · {e.payload}
                            </div>
                          </div>
                        );
                      })}
                  </div>
                </div>
              )}

              {/* Verified Repo Files (Clickable Source Preview!) */}
              {inspectedNode.files.length > 0 && (
                <div className="space-y-1.5">
                  <div className="font-mono-ui text-[0.68rem] uppercase tracking-wider text-[var(--ink-muted)]">
                    Verified Source Files (click to inspect)
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {inspectedNode.files.map((file) => (
                      <button
                        key={file}
                        type="button"
                        onClick={() => void openFile(file)}
                        className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-1 font-mono-ui text-xs transition-colors cursor-pointer ${
                          filePreview?.path === file
                            ? 'bg-[var(--accent-soft)] border-[var(--accent-border)] text-[var(--accent)]'
                            : 'bg-[var(--surface-subtle)] border-[var(--border)] text-[var(--ink)] hover:border-[var(--border-strong)]'
                        }`}
                      >
                        <FileCode2 className="h-3.5 w-3.5 shrink-0" />
                        <span className="break-all">{file}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Inline Source Code Peek */}
              {loadingFile && (
                <div className="rounded-lg bg-[var(--code-bg)] text-[var(--code-ink)] p-3 font-mono-ui text-xs">
                  Loading {loadingFile}...
                </div>
              )}
              {filePreview && !loadingFile && (
                <div className="rounded-lg border border-[var(--border-strong)] overflow-hidden">
                  <div className="flex items-center justify-between bg-[var(--surface-subtle)] px-3 py-1.5 border-b border-[var(--border)]">
                    <span className="font-mono-ui text-xs text-[var(--ink)] truncate">
                      {filePreview.path} ({filePreview.totalLines} lines)
                    </span>
                    <button
                      type="button"
                      onClick={() => setFilePreview(null)}
                      className="text-[var(--ink-muted)] hover:text-[var(--ink)] cursor-pointer shrink-0"
                      aria-label="Close source preview"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  <pre className="max-h-64 overflow-auto bg-[var(--code-bg)] text-[var(--code-ink)] p-3 pb-4 font-mono-ui text-[0.72rem] leading-5">
                    {filePreview.content
                      .split('\n')
                      .slice(0, 60)
                      .map((line, i) => `${String(i + 1).padStart(3, ' ')} │ ${line}`)
                      .join('\n')}
                  </pre>
                </div>
              )}

              {/* Key Symbols */}
              {inspectedNode.keySymbols.length > 0 && (
                <div className="space-y-1.5">
                  <div className="font-mono-ui text-[0.68rem] uppercase tracking-wider text-[var(--ink-muted)]">
                    Key Symbols
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {inspectedNode.keySymbols.map((sym) => (
                      <span
                        key={sym}
                        className="rounded border border-[var(--border)] bg-[var(--surface-subtle)] px-2 py-0.5 font-mono-ui text-[0.7rem] text-[var(--ink-secondary)]"
                      >
                        {sym}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {/* Linked Decisions */}
              {linkedDecisions.length > 0 && (
                <div className="space-y-1.5 pt-1 border-t border-[var(--border)]">
                  <div className="font-mono-ui text-[0.68rem] uppercase tracking-wider text-[var(--ink-muted)]">
                    Shaped by Decisions
                  </div>
                  <div className="space-y-1">
                    {linkedDecisions.map((d) => (
                      <button
                        key={d.id}
                        type="button"
                        onClick={() => onJumpDecision?.(d.id)}
                        className="w-full text-left flex items-center gap-2 rounded-md px-2 py-1.5 text-xs hover:bg-[var(--surface-subtle)] text-[var(--ink)] transition-colors cursor-pointer"
                      >
                        <GitBranch className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                        <span className="font-medium">{d.title}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="text-sm text-[var(--ink-muted)]">Select any subsystem on the map to inspect its internals.</div>
          )}
        </div>
      </div>
    </section>
  );
}
