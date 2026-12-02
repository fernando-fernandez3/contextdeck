import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Background,
  Controls,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  useEdgesState,
  useNodesState,
  type Connection,
  type Edge,
  type Node,
  type NodeProps,
  type ReactFlowInstance,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ClipboardCopy,
  ExternalLink,
  GitBranch,
  Link2,
  Loader2,
  Radar,
  RotateCcw,
  Sparkles,
  Terminal,
  Trash2,
  X,
  Zap,
} from 'lucide-react';
import type { BoardSnapshot, DiscoveredLocalSession, Session, SessionStatus } from '../types';
import { api } from '../api';
import { isSafeHttpUrl } from '../security';
import { buildSessionDelta } from '../utils/delta';
import type { MediaJumpTarget } from './BoardLens';
import { DecisionChip, HarnessBadge, StatusBadge } from './Badge';
import { SectionNotesPin } from './SectionNotesPin';
import { InfoHint, Tooltip } from './Tooltip';

interface SessionsLensProps {
  snapshot: BoardSnapshot;
  onRefresh: () => void;
  onInspectDecision: (decisionId: string) => void;
  onNavigateLens: (lens: string) => void;
  onOpenReference?: (target: MediaJumpTarget) => void;
  onOpenNote?: (annotationId: string) => void;
}

interface SessionNodeData extends Record<string, unknown> {
  session: Session;
  behindBy: number;
  currentRevision: number;
  selected: boolean;
}

function SessionNodeCard({ data }: NodeProps<Node<SessionNodeData>>) {
  const { session, behindBy, currentRevision, selected } = data;
  const lag =
    session.status === 'archived' || session.status === 'completed' || session.status === 'idle'
      ? 0
      : behindBy;

  return (
    <div
      className="w-64 sm:w-72 rounded-xl border p-3.5 transition cursor-pointer"
      style={{
        background: 'var(--surface)',
        borderColor: selected ? 'var(--accent)' : 'var(--border-strong)',
        boxShadow: selected ? '0 0 0 2px var(--accent-soft)' : 'var(--shadow-card)',
      }}
    >
      <Handle
        type="target"
        position={Position.Top}
        title="Drop wire here to set parent"
        style={{ background: 'var(--accent)', width: 10, height: 10, border: '2px solid var(--surface)' }}
      />
      <div className="flex items-center justify-between gap-2 mb-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <HarnessBadge harness={session.harness} />
          {session.source === 'discovered' && (
            <span className="font-mono text-[9px] uppercase tracking-wider px-1.5 py-0.5 rounded bg-[var(--accent-soft)] text-[var(--accent-ink)] font-semibold">
              local
            </span>
          )}
        </div>
        <StatusBadge status={session.status} />
      </div>
      <div className="text-sm font-semibold text-[var(--ink)] leading-snug mb-1">
        {session.title}
      </div>
      {session.branchReason && (
        <div className="mb-1 inline-flex items-center gap-1 font-mono text-[10px] text-[var(--accent-ink)]">
          <GitBranch className="w-2.5 h-2.5" /> {session.branchReason}
        </div>
      )}
      {session.summary && (
        <p className="text-[11px] text-[var(--ink-2)] line-clamp-2 leading-relaxed">
          {session.summary}
        </p>
      )}
      <div className="mt-2.5 pt-2 border-t border-[var(--border)] flex items-center justify-between text-[11px] font-mono">
        <span className="text-[var(--muted)] text-[10px] truncate max-w-[140px]" title={session.id}>
          {session.harness}
        </span>
        {lag > 0 ? (
          <Tooltip
            title={`${lag} revision(s) behind`}
            content={`This AI thread last synced at rev ${session.lastSyncedRevision}, while the board is now at rev ${currentRevision}.`}
            impact="Before continuing this chat, sync it so the agent sees your latest decisions and edits."
          >
            <span className="text-[var(--warn)] font-semibold cursor-help">-{lag} rev</span>
          </Tooltip>
        ) : (
          <span className="text-[var(--ok)]">r{session.lastSyncedRevision}</span>
        )}
      </div>
      <Handle
        type="source"
        position={Position.Bottom}
        title="Drag to child session to link"
        style={{ background: 'var(--accent)', width: 10, height: 10, border: '2px solid var(--surface)' }}
      />
    </div>
  );
}

const nodeTypes = { sessionNode: SessionNodeCard };

function computeHierarchyLayout(
  sessions: Session[],
  driftBySessionId: Map<string, number>,
  currentRevision: number,
  selectedId: string | null,
) {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const depthMap = new Map<string, number>();

  const getDepth = (s: Session, seen = new Set<string>()): number => {
    if (depthMap.has(s.id)) return depthMap.get(s.id)!;
    if (!s.parentSessionId || !byId.has(s.parentSessionId) || seen.has(s.id)) {
      depthMap.set(s.id, 0);
      return 0;
    }
    seen.add(s.id);
    const d = getDepth(byId.get(s.parentSessionId)!, seen) + 1;
    depthMap.set(s.id, d);
    return d;
  };

  for (const s of sessions) getDepth(s);

  const byLevel = new Map<number, Session[]>();
  for (const s of sessions) {
    const d = depthMap.get(s.id) ?? 0;
    const arr = byLevel.get(d) ?? [];
    arr.push(s);
    byLevel.set(d, arr);
  }

  const nodes: Node<SessionNodeData>[] = [];
  for (const [level, group] of byLevel.entries()) {
    const spacingX = 330;
    const totalWidth = (group.length - 1) * spacingX;
    group.forEach((s, idx) => {
      nodes.push({
        id: s.id,
        type: 'sessionNode',
        position: { x: idx * spacingX - totalWidth / 2 + 320, y: level * 205 + 36 },
        data: {
          session: s,
          behindBy: driftBySessionId.get(s.id) ?? 0,
          currentRevision,
          selected: s.id === selectedId,
        },
      });
    });
  }

  const edgeColor = 'var(--flow-edge)';
  const relColor = 'var(--muted)';

  const edges: Edge[] = [];
  for (const s of sessions) {
    if (s.parentSessionId && byId.has(s.parentSessionId)) {
      edges.push({
        id: `parent-${s.parentSessionId}-${s.id}`,
        source: s.parentSessionId,
        target: s.id,
        animated: s.status === 'active',
        style: { stroke: edgeColor, strokeWidth: 2 },
        markerEnd: { type: MarkerType.ArrowClosed, color: edgeColor },
      });
    }
    for (const rel of s.relatedSessionIds) {
      if (byId.has(rel)) {
        edges.push({
          id: `rel-${s.id}-${rel}`,
          source: s.id,
          target: rel,
          label: 'linked',
          style: { stroke: relColor, strokeDasharray: '5 4', strokeWidth: 1.5 },
          labelStyle: { fill: 'var(--ink-2)', fontSize: 10 },
          labelBgStyle: { fill: 'var(--surface)' },
        });
      }
    }
  }

  return { nodes, edges };
}

export function SessionsLens({
  snapshot,
  onRefresh,
  onInspectDecision,
  onNavigateLens,
  onOpenReference,
  onOpenNote,
}: SessionsLensProps) {
  const [selectedId, setSelectedId] = useState<string | null>(snapshot.sessions[0]?.id ?? null);
  const [filter, setFilter] = useState<'all' | 'open' | 'done'>('all');
  const [showDiscover, setShowDiscover] = useState(false);
  const [discovered, setDiscovered] = useState<DiscoveredLocalSession[]>([]);
  const [scanning, setScanning] = useState(false);
  const [linkingRef, setLinkingRef] = useState<string | null>(null);
  const [cliSyncing, setCliSyncing] = useState(false);
  const [backfilling, setBackfilling] = useState(false);
  const [hookFeedback, setHookFeedback] = useState<string | null>(null);
  const [summarySaved, setSummarySaved] = useState(false);
  const [captureAcceptance, setCaptureAcceptance] = useState(snapshot.config.automaticallyAcceptCapturedDecisions ?? true);
  const [savingCaptureSetting, setSavingCaptureSetting] = useState(false);
  useEffect(() => { setCaptureAcceptance(snapshot.config.automaticallyAcceptCapturedDecisions ?? true); }, [snapshot.config.automaticallyAcceptCapturedDecisions]);
  type SyncFeedback =
    | { kind: 'ok'; message: string }
    | { kind: 'error'; message: string }
    | {
        kind: 'partial';
        mirrorMessage: string;
        cliTitle: string;
        cliReason: string;
        setupCommand?: string;
        setupHint?: string;
      };
  const [syncFeedback, setSyncFeedback] = useState<SyncFeedback | null>(null);
  const [copiedDelta, setCopiedDelta] = useState(false);
  const [copiedSetupCmd, setCopiedSetupCmd] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => {
    setSelectedId(snapshot.sessions[0]?.id ?? null);
    setConfirmDelete(false);
    setSyncFeedback(null);
  }, [snapshot.config.slug]);

  useEffect(() => {
    setSyncFeedback(null);
    setCopiedSetupCmd(false);
  }, [selectedId]);

  const filteredSessions = useMemo(() => {
    if (filter === 'open') {
      return snapshot.sessions.filter(
        (s) => s.status === 'active' || s.status === 'paused' || s.status === 'idle',
      );
    }
    if (filter === 'done') {
      return snapshot.sessions.filter((s) => s.status === 'completed' || s.status === 'archived');
    }
    return snapshot.sessions;
  }, [snapshot.sessions, filter]);

  const driftBySessionId = useMemo(
    () => new Map(snapshot.drift.driftedSessions.map((d) => [d.sessionId, d.behindBy])),
    [snapshot.drift.driftedSessions],
  );

  const selectedSession =
    snapshot.sessions.find((s) => s.id === selectedId) ?? snapshot.sessions[0] ?? null;
  const activeSelectedId = selectedSession?.id ?? null;

  const computed = useMemo(
    () =>
      computeHierarchyLayout(
        filteredSessions,
        driftBySessionId,
        snapshot.config.revision,
        activeSelectedId,
      ),
    [filteredSessions, driftBySessionId, snapshot.config.revision, activeSelectedId],
  );

  const [nodes, setNodes, onNodesChange] = useNodesState<Node<SessionNodeData>>(computed.nodes);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>(computed.edges);
  const rfInstance = useRef<ReactFlowInstance<Node<SessionNodeData>, Edge> | null>(null);

  // Sync incoming board/selection changes cleanly while preserving ReactFlow's measured dimensions
  useEffect(() => {
    setNodes((prev) => {
      const prevById = new Map(prev.map((n) => [n.id, n]));
      return computed.nodes.map((nextNode) => {
        const existing = prevById.get(nextNode.id);
        if (!existing) return nextNode;
        return {
          ...existing,
          position: nextNode.position,
          data: nextNode.data,
        };
      });
    });
    setEdges(computed.edges);
  }, [computed, setNodes, setEdges]);

  // Auto-refit view whenever the set of visible session IDs changes
  const visibleIdsKey = useMemo(
    () => filteredSessions.map((s) => s.id).sort().join(','),
    [filteredSessions],
  );
  useEffect(() => {
    if (!rfInstance.current) return;
    const t = setTimeout(() => {
      rfInstance.current?.fitView({ padding: 0.22, duration: 220 });
    }, 60);
    return () => clearTimeout(t);
  }, [visibleIdsKey]);

  // Dragging bottom handle -> top handle actually re-parents the child session
  const handleConnect = useCallback(
    async (conn: Connection) => {
      if (!conn.source || !conn.target || conn.source === conn.target) return;
      await api.updateSession(snapshot.config.slug, conn.target, {
        parentSessionId: conn.source,
      });
      onRefresh();
    },
    [snapshot.config.slug, onRefresh],
  );

  const handleUpdateField = async (patch: Partial<Session>) => {
    if (!selectedSession) return;
    await api.updateSession(snapshot.config.slug, selectedSession.id, patch);
    onRefresh();
  };

  const handleCopyDeltaAndSync = async () => {
    if (!selectedSession) return;
    setSyncFeedback(null);
    // P1 #8: Never advance session sync cursor if clipboard copy fails.
    if (!navigator.clipboard?.writeText) {
      setSyncFeedback({
        kind: 'error',
        message: 'Clipboard API unavailable; session cursor left unchanged.',
      });
      return;
    }
    // Round 2 P1 #5: Fetch full event history (?events=all) so >200-event boards never skip
    // undelivered events before the latest-200 suffix when computing the delta and ackRevision.
    let fullSnapshot: BoardSnapshot;
    try {
      fullSnapshot = await api.getBoard(snapshot.config.slug, { allEvents: true });
    } catch (err) {
      setSyncFeedback({
        kind: 'error',
        message: `Failed to fetch full board history (${err instanceof Error ? err.message : 'request failed'}); session cursor left unchanged.`,
      });
      return;
    }
    const freshSession =
      fullSnapshot.sessions.find((s) => s.id === selectedSession.id) ?? selectedSession;
    const {
      markdown: md,
      ackRevision,
      omittedCount,
      historyIncomplete,
      missingRevisions,
    } = buildSessionDelta(fullSnapshot, freshSession);
    if (historyIncomplete) {
      setSyncFeedback({
        kind: 'error',
        message: `Incomplete event history between r${freshSession.lastSyncedRevision} and r${fullSnapshot.config.revision} (missing: ${missingRevisions.join(', ')}); session cursor left unchanged.`,
      });
      return;
    }
    try {
      await navigator.clipboard.writeText(md);
    } catch (err) {
      setSyncFeedback({
        kind: 'error',
        message: `Clipboard copy failed (${err instanceof Error ? err.message : 'permission denied'}); session cursor left unchanged.`,
      });
      return;
    }
    setCopiedDelta(true);
    setTimeout(() => setCopiedDelta(false), 2000);
    await api.syncSession(fullSnapshot.config.slug, freshSession.id, ackRevision);
    setSyncFeedback({
      kind: 'ok',
      message:
        omittedCount > 0
          ? `Copied delta through r${ackRevision} (${omittedCount} newer event(s) remain).`
          : `Copied delta and acknowledged r${ackRevision}.`,
    });
    onRefresh();
  };

  const handleOpenDiscover = async () => {
    setShowDiscover(true);
    setScanning(true);
    try {
      const res = await api.discoverLocalSessions(snapshot.config.slug);
      setDiscovered(res.discovered);
    } finally {
      setScanning(false);
    }
  };

  const handleLinkRealSession = async (item: DiscoveredLocalSession) => {
    setLinkingRef(item.externalRef);
    try {
      // P2 #11: Always pass harness-qualified externalRef so bare IDs across harnesses cannot collide.
      await api.linkDiscoveredSessions(snapshot.config.slug, {
        externalRefs: [`${item.harness}:${item.externalRef}`],
        branchReason: item.branchReason,
      });
      const res = await api.discoverLocalSessions(snapshot.config.slug);
      setDiscovered(res.discovered);
      onRefresh();
    } finally {
      setLinkingRef(null);
    }
  };

  const handleCliSync = async () => {
    if (!selectedSession) return;
    setCliSyncing(true);
    setSyncFeedback(null);
    setCopiedSetupCmd(false);
    try {
      const { job } = await api.cliSyncSession(snapshot.config.slug, selectedSession.id);
      const rawMsg = job.error || job.summary || `Sync finished (${job.status}).`;
      const mirrorMatch = rawMsg.match(
        /^Refreshed LIVE_CONTEXT\.md mirror only \(([^)]+)\):\s*(.+)$/i,
      );
      if (job.status === 'error') {
        setSyncFeedback({ kind: 'error', message: rawMsg });
      } else if (mirrorMatch) {
        const cursorNote = mirrorMatch[1];
        const reason = mirrorMatch[2].trim();
        const lower = reason.toLowerCase();
        const slug = snapshot.config.slug;
        const harness = selectedSession.harness;
        let setupCommand: string | undefined;
        let setupHint: string | undefined;

        if (
          lower.includes('runners.yaml') ||
          lower.includes('runner trust') ||
          lower.includes('disabled')
        ) {
          if (harness === 'claude-code' || harness === 'codex') {
            const defaultModel = harness === 'codex' ? 'gpt-6.2-astra' : 'claude-sonnet-4-5';
            setupCommand = `cdeck runner configure ${harness} session_sync --model ${defaultModel} --enable && cdeck runner trust && cdeck board bind ${slug} "$(pwd)"`;
            setupHint =
              'Paste in your terminal once to opt in this machine (browser tabs cannot self-approve host CLI execution).';
          } else {
            setupCommand = `cdeck runner status && cdeck board bind ${slug} "$(pwd)"`;
            setupHint =
              'Run in your terminal to check runner trust and bind this board. Direct read-only CLI resume supports Codex and Claude Code; other harnesses read LIVE_CONTEXT.md.';
          }
        } else if (lower.includes('not bound') || lower.includes('board bind')) {
          setupCommand = `cdeck board bind ${slug} "$(pwd)"`;
          setupHint = 'Run once inside this project folder in your terminal to bind the board.';
        }

        setSyncFeedback({
          kind: 'partial',
          mirrorMessage: 'LIVE_CONTEXT.md mirror refreshed',
          cliTitle: `CLI session not synced (${cursorNote})`,
          cliReason: reason,
          setupCommand,
          setupHint,
        });
      } else {
        setSyncFeedback({ kind: 'ok', message: rawMsg });
      }
      onRefresh();
    } catch (err) {
      setSyncFeedback({
        kind: 'error',
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setCliSyncing(false);
    }
  };

  const handleCopySetupCommand = async (cmd: string) => {
    try {
      await navigator.clipboard.writeText(cmd);
      setCopiedSetupCmd(true);
      setTimeout(() => setCopiedSetupCmd(false), 2000);
    } catch {
      // Clipboard denied; user can still select the command text directly
    }
  };

  const handleToggleAutoBackfill = async () => {
    const nextVal = !(snapshot.config.autoBackfill ?? false);
    await api.updateBoardConfig(snapshot.config.slug, { autoBackfill: nextVal });
    onRefresh();
  };

  const handleRunBackfillAll = async () => {
    setBackfilling(true);
    try {
      await api.runBackfill(snapshot.config.slug, {
        reason: 'Manual backfill all from Sessions',
        pushToCliSessions: true,
      });
      setHookFeedback('Refreshed LIVE_CONTEXT.md and queued updates.');
      setTimeout(() => setHookFeedback(null), 4500);
      onRefresh();
    } catch (error) {
      setHookFeedback(error instanceof Error ? error.message : 'Backfill failed.');
    } finally {
      setBackfilling(false);
    }
  };

  const handleInstallHooks = async () => {
    const res = await api.installAutoSyncHooks(snapshot.config.slug);
    setHookFeedback(
      res.updatedFiles.length > 0
        ? `Wired auto-read into ${res.updatedFiles.map((f) => f.split('/').pop()).join(', ')}`
        : 'LIVE_CONTEXT.md refreshed (hooks already wired or no CLAUDE.md/AGENTS.md in repo)',
    );
    setTimeout(() => setHookFeedback(null), 5000);
  };

  const handleMarkSynced = async () => {
    if (!selectedSession) return;
    setSyncFeedback(null);
    const rev = snapshot.config.revision;
    try {
      await api.syncSession(snapshot.config.slug, selectedSession.id, rev);
      setSyncFeedback({ kind: 'ok', message: `Marked synced to rev ${rev}.` });
      onRefresh();
    } catch (err) {
      setSyncFeedback({
        kind: 'error',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handleDelete = async () => {
    if (!selectedSession) return;
    await api.deleteSession(snapshot.config.slug, selectedSession.id);
    setSelectedId(null);
    setConfirmDelete(false);
    onRefresh();
  };

  const producedDecisions = selectedSession
    ? snapshot.decisions.filter((d) => d.sessionId === selectedSession.id)
    : [];
  const producedMedia = selectedSession
    ? snapshot.media.filter((m) => m.sessionId === selectedSession.id)
    : [];

  const selectedLag =
    selectedSession &&
    selectedSession.status !== 'completed' &&
    selectedSession.status !== 'archived' &&
    selectedSession.status !== 'idle'
      ? Math.max(0, snapshot.config.revision - selectedSession.lastSyncedRevision)
      : 0;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-lg font-bold tracking-tight text-[var(--ink)] flex items-center gap-2">
            <GitBranch className="w-4 h-4 text-[var(--accent-ink)]" />
            Real Sessions &amp; Seamless Backfill
            {onOpenNote && (
              <SectionNotesPin
                regionIds={['sessions-graph', 'sessions-detail', 'sessions']}
                annotations={snapshot.annotations ?? []}
                onOpenNote={onOpenNote}
              />
            )}
          </h1>
          <p className="text-xs text-[var(--ink-2)] mt-0.5">
            Track real local Antigravity, Claude Code &amp; Codex branches. Decisions automatically backfill LIVE_CONTEXT.md, stale docs, and sibling threads.
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <div className="inline-flex rounded-lg border border-[var(--border)] bg-[var(--surface-2)] p-0.5">
            {([
              ['all', 'All'],
              ['open', 'Active / Paused'],
              ['done', 'Completed'],
            ] as const).map(([key, label]) => (
              <button
                key={key}
                onClick={() => setFilter(key)}
                className="px-2.5 py-1 rounded-md text-[11px] font-medium transition"
                style={{
                  background: filter === key ? 'var(--surface)' : 'transparent',
                  color: filter === key ? 'var(--ink)' : 'var(--muted)',
                }}
              >
                {label}
              </button>
            ))}
          </div>
          <button
            onClick={() => void handleOpenDiscover()}
            className="cd-btn-primary inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs"
          >
            <Radar className="w-3.5 h-3.5" /> Scan Local Sessions
          </button>
        </div>
      </div>

      {/* Single Compact Sync & Capture Control Strip */}
      <div className="cd-card rounded-xl px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex items-center gap-3 flex-wrap">
          <Tooltip
            title="Seamless Auto-Backfill"
            content="When ON, superseding a decision automatically refreshes .contextdeck/LIVE_CONTEXT.md and triggers background CLI updates for stale cheat sheets and Mermaid diagrams."
          >
            <button
              type="button"
              onClick={() => void handleToggleAutoBackfill()}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-xs font-medium transition"
              style={
                (snapshot.config.autoBackfill ?? false)
                  ? {
                      background: 'var(--ok-soft)',
                      borderColor: 'var(--ok-border)',
                      color: 'var(--ok)',
                    }
                  : {
                      background: 'var(--surface-2)',
                      borderColor: 'var(--border)',
                      color: 'var(--muted)',
                    }
              }
            >
              <Zap className="w-3.5 h-3.5" />
              Auto-Backfill: {(snapshot.config.autoBackfill ?? false) ? 'ON' : 'OFF'}
            </button>
          </Tooltip>

          <Tooltip
            title="Auto-Accept Captured Decisions"
            content="When checked, decisions captured from local agent sessions or Quick Capture are accepted immediately. Uncheck to review them as proposed first."
          >
            <label className="inline-flex items-center gap-2 text-xs text-[var(--ink-2)] cursor-pointer select-none">
              <input
                type="checkbox"
                checked={captureAcceptance}
                disabled={savingCaptureSetting}
                onChange={async (event) => {
                  const checked = event.target.checked;
                  setCaptureAcceptance(checked);
                  setSavingCaptureSetting(true);
                  try {
                    await api.updateBoardConfig(snapshot.config.slug, {
                      automaticallyAcceptCapturedDecisions: checked,
                    });
                    onRefresh();
                  } catch (error) {
                    setCaptureAcceptance(!checked);
                    setHookFeedback(
                      error instanceof Error ? error.message : 'Setting could not be saved.',
                    );
                  } finally {
                    setSavingCaptureSetting(false);
                  }
                }}
              />
              <span>Automatically accept captured decisions</span>
            </label>
          </Tooltip>

          {hookFeedback && (
            <span className="text-[11px] text-[var(--ok)] font-medium">{hookFeedback}</span>
          )}
        </div>

        <div className="flex items-center gap-2">
          <Tooltip
            title="Wire Agent Auto-Read Hooks"
            content="Adds a 3-line pointer to CLAUDE.md / AGENTS.md so sibling Claude Code, Codex, and Antigravity chats automatically read .contextdeck/LIVE_CONTEXT.md before making changes."
          >
            <button
              type="button"
              onClick={() => void handleInstallHooks()}
              className="cd-btn-secondary inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs"
            >
              <Link2 className="w-3.5 h-3.5" /> Wire Hooks
            </button>
          </Tooltip>
          <button
            type="button"
            disabled={backfilling}
            onClick={() => void handleRunBackfillAll()}
            className="cd-btn-secondary inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs"
          >
            {backfilling ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Sparkles className="w-3.5 h-3.5 text-[var(--accent-ink)]" />
            )}
            Backfill All Now
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
        <div
          data-cd-region="sessions-graph"
          className="xl:col-span-8 h-[580px] rounded-xl border border-[var(--border)] bg-[var(--surface-2)] overflow-hidden relative"
        >
          <button
            type="button"
            data-cd-ignore="true"
            onClick={() => rfInstance.current?.fitView({ padding: 0.22, duration: 240 })}
            className="cd-btn-secondary absolute top-3 right-3 z-10 inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-[11px]"
            title="Center and fit all session cards in view"
          >
            <RotateCcw className="w-3 h-3" /> Reset View
          </button>

          <ReactFlow
            nodes={nodes}
            edges={edges}
            nodeTypes={nodeTypes}
            onNodesChange={onNodesChange}
            onEdgesChange={onEdgesChange}
            onInit={(instance) => {
              rfInstance.current = instance;
              requestAnimationFrame(() => instance.fitView({ padding: 0.22 }));
            }}
            fitView
            fitViewOptions={{ padding: 0.22 }}
            minZoom={0.45}
            maxZoom={1.6}
            zoomOnScroll={false}
            translateExtent={[
              [-320, -220],
              [1320, 920],
            ]}
            onConnect={(c) => void handleConnect(c)}
            onNodeClick={(_, node) => {
              setSelectedId(node.id);
              setConfirmDelete(false);
            }}
            proOptions={{ hideAttribution: true }}
          >
            <Background color="var(--dot-grid)" gap={22} />
            <Controls className="cd-flow-controls" />
          </ReactFlow>
        </div>

        <div
          data-cd-region="sessions-detail"
          className="cd-card xl:col-span-4 rounded-xl p-5 space-y-4 h-[580px] overflow-y-auto"
        >
          {selectedSession ? (
            <>
              <div className="flex items-start justify-between gap-2">
                <div className="space-y-1.5">
                  <div className="flex items-center gap-2">
                    <HarnessBadge harness={selectedSession.harness} />
                    <StatusBadge status={selectedSession.status} />
                  </div>
                  <h3 className="text-sm font-semibold text-[var(--ink)]">{selectedSession.title}</h3>
                  <div className="font-mono text-[11px] text-[var(--muted)]">{selectedSession.id}</div>
                </div>
                {confirmDelete ? (
                  <div className="flex items-center gap-1">
                    <button
                      onClick={() => void handleDelete()}
                      className="px-2 py-1 rounded text-[11px] font-semibold bg-[var(--danger-soft)] border border-[var(--danger-border)] text-[var(--danger)]"
                    >
                      Delete
                    </button>
                    <button
                      onClick={() => setConfirmDelete(false)}
                      className="cd-btn-ghost px-1.5 py-1 rounded text-[11px]"
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button
                    onClick={() => setConfirmDelete(true)}
                    className="cd-btn-ghost p-1.5 rounded-md hover:text-[var(--danger)]"
                    title="Delete session"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>

              <div className="cd-well rounded-lg p-3.5 space-y-2.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="inline-flex items-center gap-1.5 text-[var(--muted)]">
                    Context Revision
                    <InfoHint
                      title="What is Context Revision?"
                      content="Shows which board version this AI chat last saw vs. the current board revision. If a thread is behind, it doesn't know about recent decisions or changes yet."
                      impact="Local CLI agents read the latest board automatically on dispatch; use Copy Missed Delta only for manual browser chats."
                    />
                  </span>
                  <span className="font-mono font-semibold text-[var(--ink)]">
                    rev {selectedSession.lastSyncedRevision} / {snapshot.config.revision}
                  </span>
                </div>
                {selectedLag > 0 ? (
                  <div className="space-y-2">
                    <button
                      disabled={cliSyncing}
                      onClick={() => void handleCliSync()}
                      className="cd-btn-primary w-full inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs disabled:opacity-50"
                    >
                      {cliSyncing ? (
                        <>
                          <Loader2 className="w-3.5 h-3.5 animate-spin" /> Syncing via {selectedSession.harness}...
                        </>
                      ) : (
                        <>
                          <Sparkles className="w-3.5 h-3.5" /> Sync Context Automatically
                        </>
                      )}
                    </button>
                    <div className="grid grid-cols-2 gap-1.5">
                      <button
                        type="button"
                        onClick={() => void handleMarkSynced()}
                        className="cd-btn-secondary inline-flex items-center justify-center gap-1 px-2 py-1 rounded-md text-[11px]"
                        title="Use if you already synced this thread via MCP or manually"
                      >
                        <Check className="w-3 h-3" /> Mark synced
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleUpdateField({ status: 'completed' })}
                        className="cd-btn-secondary inline-flex items-center justify-center gap-1 px-2 py-1 rounded-md text-[11px]"
                        title="Mark finished sessions completed so they stop showing as behind"
                      >
                        <CheckCircle2 className="w-3 h-3" /> Mark done
                      </button>
                    </div>
                    {!selectedSession.externalRef && (
                      <button
                        onClick={() => void handleCopyDeltaAndSync()}
                        className="cd-btn-ghost w-full inline-flex items-center justify-center gap-1.5 px-2 py-1 rounded-md text-[11px]"
                      >
                        {copiedDelta ? (
                          <>
                            <Check className="w-3 h-3" /> Copied Delta
                          </>
                        ) : (
                          <>
                            <ClipboardCopy className="w-3 h-3" /> Copy Delta (web chat)
                          </>
                        )}
                      </button>
                    )}
                    {syncFeedback && syncFeedback.kind === 'partial' && (
                      <div role="status" className="space-y-1.5">
                        {/* Bubble 1 (Green): Mirror succeeded */}
                        <div
                          className="text-[11px] leading-snug rounded-md px-2.5 py-1.5 border flex items-center gap-1.5"
                          style={{
                            color: 'var(--ok)',
                            borderColor: 'var(--ok-border)',
                            background: 'var(--ok-soft)',
                          }}
                        >
                          <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                          <span className="font-medium">{syncFeedback.mirrorMessage}</span>
                        </div>

                        {/* Bubble 2 (Amber): Local CLI runner skipped + quick setup command */}
                        <div
                          className="text-[11px] leading-snug rounded-md px-2.5 py-2 border space-y-1.5"
                          style={{
                            color: 'var(--warn)',
                            borderColor: 'var(--warn-border)',
                            background: 'var(--warn-soft)',
                          }}
                        >
                          <div className="flex items-start gap-1.5 font-medium">
                            <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                            <span>{syncFeedback.cliTitle}</span>
                          </div>
                          <p className="text-[11px] opacity-90">{syncFeedback.cliReason}</p>
                          {syncFeedback.setupCommand && (
                            <div className="pt-1 space-y-1.5">
                              <pre className="rounded bg-[var(--surface)]/80 border border-[var(--border)] px-2 py-1.5 text-[10px] font-mono text-[var(--ink)] overflow-x-auto whitespace-pre-wrap break-words select-all">
                                {syncFeedback.setupCommand}
                              </pre>
                              <div className="flex items-center justify-between gap-2">
                                <button
                                  type="button"
                                  onClick={() => void handleCopySetupCommand(syncFeedback.setupCommand!)}
                                  className="cd-btn-secondary inline-flex items-center gap-1.5 px-2 py-1 rounded text-[10px] font-medium"
                                >
                                  {copiedSetupCmd ? (
                                    <>
                                      <Check className="w-3 h-3 text-[var(--ok)]" /> Copied command
                                    </>
                                  ) : (
                                    <>
                                      <Terminal className="w-3 h-3" /> Copy terminal setup
                                    </>
                                  )}
                                </button>
                              </div>
                              {syncFeedback.setupHint && (
                                <p className="text-[10px] text-[var(--ink-2)] leading-relaxed">
                                  {syncFeedback.setupHint}
                                </p>
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                    )}
                    {syncFeedback && syncFeedback.kind !== 'partial' && (
                      <div
                        role={syncFeedback.kind === 'error' ? 'alert' : 'status'}
                        className="text-[11px] leading-snug rounded-md px-2.5 py-1.5 border"
                        style={
                          syncFeedback.kind === 'error'
                            ? {
                                color: 'var(--danger)',
                                borderColor: 'var(--danger-border)',
                                background: 'var(--danger-soft)',
                              }
                            : {
                                color: 'var(--ok)',
                                borderColor: 'var(--ok-border)',
                                background: 'var(--ok-soft)',
                              }
                        }
                      >
                        {syncFeedback.message}
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="w-full inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-md border border-[var(--ok-border)] bg-[var(--ok-soft)] text-xs font-medium text-[var(--ok)]">
                    <CheckCircle2 className="w-3.5 h-3.5" /> Up to date
                  </div>
                )}
              </div>

              <div className="grid grid-cols-2 gap-2.5">
                <div className="space-y-1">
                  <label className="block text-[10px] font-mono uppercase tracking-wider text-[var(--muted)]">
                    Status
                  </label>
                  <select
                    value={selectedSession.status}
                    onChange={(e) => void handleUpdateField({ status: e.target.value as SessionStatus })}
                    className="cd-input w-full rounded-lg px-2 py-1.5 text-xs"
                  >
                    <option value="active">active</option>
                    <option value="idle">idle</option>
                    <option value="paused">paused</option>
                    <option value="completed">completed</option>
                    <option value="archived">archived</option>
                  </select>
                </div>
                <div className="space-y-1">
                  <label className="block text-[10px] font-mono uppercase tracking-wider text-[var(--muted)]">
                    Parent Session
                  </label>
                  <select
                    value={selectedSession.parentSessionId ?? ''}
                    onChange={(e) => void handleUpdateField({ parentSessionId: e.target.value || null })}
                    className="cd-input w-full rounded-lg px-2 py-1.5 text-xs"
                  >
                    <option value="">(Root)</option>
                    {snapshot.sessions
                      .filter((s) => s.id !== selectedSession.id)
                      .map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.title}
                        </option>
                      ))}
                  </select>
                </div>
              </div>

              <div className="space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <label className="block text-[10px] font-mono uppercase tracking-wider text-[var(--muted)]">
                    Summary
                  </label>
                  {summarySaved && (
                    <span className="text-[10px] font-mono text-[var(--ok)]">Saved</span>
                  )}
                </div>
                <textarea
                  defaultValue={selectedSession.summary}
                  key={selectedSession.id + selectedSession.updatedAt}
                  onBlur={async (e) => {
                    if (e.target.value !== selectedSession.summary) {
                      await handleUpdateField({ summary: e.target.value });
                      setSummarySaved(true);
                      setTimeout(() => setSummarySaved(false), 2000);
                    }
                  }}
                  rows={3}
                  className="cd-input w-full rounded-lg p-2.5 text-xs leading-relaxed"
                />
              </div>

              {(producedDecisions.length > 0 || producedMedia.length > 0) && (
                <div className="space-y-2 pt-2 border-t border-[var(--border)]">
                  <div className="text-[10px] font-mono uppercase tracking-wider text-[var(--muted)] font-semibold">
                    Produced in This Thread
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {producedDecisions.map((d) => (
                      <DecisionChip
                        key={d.id}
                        id={d.id}
                        decisions={snapshot.decisions}
                        onInspect={onInspectDecision}
                      />
                    ))}
                    {producedMedia.map((m) => (
                      <button
                        type="button"
                        key={m.id}
                        onClick={() => {
                          if (onOpenReference) {
                            onOpenReference({ kind: 'media', id: m.id });
                          } else {
                            onNavigateLens('media');
                          }
                        }}
                        className="text-[11px] px-2 py-0.5 rounded border border-[var(--border)] bg-[var(--surface-2)] text-[var(--ink-2)] hover:text-[var(--ink)] hover:border-[var(--border-strong)] transition"
                      >
                        {m.kind === 'doc' ? 'cheat sheet' : m.kind}: {m.title}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {selectedSession.externalRef && (
                <div className="text-xs">
                  <span className="text-[var(--muted)]">External Ref: </span>
                  {isSafeHttpUrl(selectedSession.externalRef) ? (
                    <a
                      href={selectedSession.externalRef}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 font-mono text-[var(--accent-ink)] underline break-all"
                    >
                      {selectedSession.externalRef} <ExternalLink className="w-3 h-3" />
                    </a>
                  ) : (
                    <span className="font-mono text-[var(--ink-2)] break-all">
                      {selectedSession.externalRef}
                    </span>
                  )}
                </div>
              )}

              {selectedSession.focusFiles.length > 0 && (
                <div className="pt-2 border-t border-[var(--border)]">
                  <div className="text-[10px] font-mono uppercase tracking-wider text-[var(--muted)] mb-1.5">
                    Focus Files
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {selectedSession.focusFiles.map((f) => (
                      <span
                        key={f}
                        className="font-mono text-[10px] px-2 py-0.5 rounded border border-[var(--border)] bg-[var(--surface-2)] text-[var(--ink-2)]"
                      >
                        {f}
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </>
          ) : (
            <div className="text-xs text-[var(--muted)]">Select a session node to inspect or re-parent.</div>
          )}
        </div>
      </div>

      {/* Recent Auto-Backfill Jobs (shown compactly when backfill has run) */}
      {(snapshot.jobs ?? []).length > 0 && (
        <div className="cd-card rounded-xl p-4 space-y-2.5">
          <div className="font-mono text-[10px] uppercase tracking-wider text-[var(--muted)] font-semibold flex items-center gap-1.5">
            <Sparkles className="w-3 h-3 text-[var(--accent-ink)]" /> Refresh jobs
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2">
            {(snapshot.jobs ?? []).slice(0, 6).map((job) => (
              <div key={job.id} className="cd-well rounded-lg px-3 py-2 space-y-1 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-[var(--ink)] truncate">{job.artifactTitle}</span>
                  {job.status === 'claimed' ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-[var(--accent-ink)] shrink-0" />
                  ) : job.status === 'done' ? (
                    <CheckCircle2 className="w-3.5 h-3.5 text-[var(--ok)] shrink-0" />
                  ) : (
                    <span className="text-[10px] text-[var(--danger)]">{job.status}</span>
                  )}
                </div>
                <div className="text-[11px] text-[var(--ink-2)] line-clamp-2">
                  {job.blockedReason || job.result?.error || job.result?.summary || job.reason}
                </div>
                {['blocked', 'failed'].includes(job.status) && (
                  <button
                    type="button"
                    className="cd-btn-secondary rounded-lg px-2.5 py-1 text-[11px]"
                    onClick={async () => {
                      try {
                        await api.retryJob(snapshot.config.slug, job.id);
                        onRefresh();
                      } catch (error) {
                        setHookFeedback(error instanceof Error ? error.message : 'Retry failed.');
                      }
                    }}
                  >
                    Retry refresh
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Real Local Session Discovery Modal */}
      {showDiscover && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          onClick={() => setShowDiscover(false)}
        >
          <div
            className="cd-card w-full max-w-2xl max-h-[80vh] rounded-xl flex flex-col overflow-hidden"
            style={{ boxShadow: 'var(--shadow-modal)' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-5 py-4 border-b border-[var(--border)] bg-[var(--surface-2)]">
              <div>
                <h3 className="text-sm font-semibold text-[var(--ink)] flex items-center gap-2">
                  <Radar className="w-4 h-4 text-[var(--accent-ink)]" /> Discovered Local Sessions
                </h3>
                <p className="text-[11px] text-[var(--muted)]">
                  Scanned live from Antigravity, Claude Code, and Codex transcripts on this machine.
                </p>
              </div>
              <button onClick={() => setShowDiscover(false)} className="cd-btn-ghost p-1 rounded">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-4 space-y-2.5">
              {scanning ? (
                <div className="py-12 text-center text-xs text-[var(--muted)] flex items-center justify-center gap-2">
                  <Loader2 className="w-4 h-4 animate-spin" /> Scanning local transcripts...
                </div>
              ) : discovered.length === 0 ? (
                <div className="py-12 text-center text-xs text-[var(--muted)]">
                  No local Antigravity, Claude Code, or Codex transcripts found yet.
                </div>
              ) : (
                discovered.map((item) => (
                  <div
                    key={item.externalRef}
                    className="cd-well rounded-xl p-3.5 flex items-start justify-between gap-3"
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <HarnessBadge harness={item.harness} />
                        {item.model && (
                          <span className="font-mono text-[10px] text-[var(--muted)]">{item.model}</span>
                        )}
                        {item.branchReason && (
                          <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-[var(--accent-soft)] text-[var(--accent-ink)]">
                            {item.branchReason}
                          </span>
                        )}
                        <span className="font-mono text-[10px] text-[var(--muted)]">
                          {item.messageCount} turns · {new Date(item.lastActiveAt).toLocaleString()}
                        </span>
                      </div>
                      <div className="text-xs font-semibold text-[var(--ink)]">{item.title}</div>
                      <div className="font-mono text-[10px] text-[var(--muted)] truncate">
                        id: {item.externalRef}
                      </div>
                    </div>
                    {item.linkedSessionId ? (
                      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[var(--ok-soft)] border border-[var(--ok-border)] text-[11px] font-medium text-[var(--ok)] shrink-0">
                        <CheckCircle2 className="w-3.5 h-3.5" /> Linked
                      </span>
                    ) : (
                      <button
                        type="button"
                        disabled={linkingRef === item.externalRef}
                        onClick={() => void handleLinkRealSession(item)}
                        className="cd-btn-primary px-3 py-1.5 rounded-lg text-xs shrink-0"
                      >
                        {linkingRef === item.externalRef ? 'Linking...' : 'Link to Board'}
                      </button>
                    )}
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default SessionsLens;
