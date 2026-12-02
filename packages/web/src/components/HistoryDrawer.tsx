import { useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Clock, X } from 'lucide-react';
import type { BoardEvent, BoardSnapshot } from '../types';
import { useDrawerWidth } from '../utils/useDrawerWidth';

interface HistoryDrawerProps {
  open: boolean;
  snapshot: BoardSnapshot;
  onClose: () => void;
}

interface GroupedHistoryEntry {
  key: string;
  events: BoardEvent[];
}

export function HistoryDrawer({ open, snapshot, onClose }: HistoryDrawerProps) {
  const { width, resizing, onResizeStart } = useDrawerWidth(
    'contextdeck-drawer-width-history',
    460,
    360,
  );
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (document.querySelector('[data-cd-annotator="true"]')) return;
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  const groupedEvents = useMemo<GroupedHistoryEntry[]>(() => {
    const recent = [...snapshot.events].reverse().slice(0, 80);
    const out: GroupedHistoryEntry[] = [];
    for (const ev of recent) {
      const actor = ev.actor.harness || ev.actor.label || ev.actor.type;
      const last = out[out.length - 1];
      const lastEv = last?.events[0];
      const lastActor = lastEv
        ? lastEv.actor.harness || lastEv.actor.label || lastEv.actor.type
        : null;
      if (last && lastEv && lastEv.summary === ev.summary && lastActor === actor) {
        last.events.push(ev);
      } else {
        out.push({ key: ev.id, events: [ev] });
      }
    }
    return out;
  }, [snapshot.events]);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/40" onClick={onClose}>
      <aside
        data-cd-annotatable="true"
        data-cd-region="history-drawer"
        className="relative h-full bg-[var(--surface)] border-l border-[var(--border)] flex flex-col overflow-hidden max-w-[90vw]"
        style={{ width, boxShadow: 'var(--shadow-modal)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          role="separator"
          aria-orientation="vertical"
          data-cd-ignore="true"
          onMouseDown={onResizeStart}
          className="absolute left-0 top-0 bottom-0 w-2 -ml-1 z-20 cursor-col-resize"
          style={{ background: resizing ? 'var(--accent)' : 'transparent' }}
        />

        <div className="flex items-center justify-between px-5 py-4 border-b border-[var(--border)] bg-[var(--surface-2)]">
          <div className="flex items-center gap-2">
            <Clock className="w-4 h-4 text-[var(--accent-ink)]" />
            <div>
              <h2 className="text-sm font-semibold text-[var(--ink)]">Revision History</h2>
              <p className="text-[11px] font-mono text-[var(--muted)]">
                rev {snapshot.config.revision} · {snapshot.events.length} event
                {snapshot.events.length === 1 ? '' : 's'}
              </p>
            </div>
          </div>
          <button onClick={onClose} className="cd-btn-ghost p-1.5 rounded-md" aria-label="Close history">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-2.5 bg-[var(--bg)]">
          {groupedEvents.length === 0 ? (
            <div className="text-xs text-[var(--muted)]">No events yet.</div>
          ) : (
            groupedEvents.map((group) => {
              const latest = group.events[0];
              const oldest = group.events[group.events.length - 1];
              const count = group.events.length;
              const isExpanded = Boolean(expandedGroups[group.key]);

              if (count === 1) {
                return (
                  <div key={group.key} className="cd-card rounded-xl p-3 flex gap-2.5 text-xs">
                    <span className="font-mono text-[10px] font-semibold text-[var(--accent-ink)] bg-[var(--accent-soft)] rounded px-1.5 py-0.5 h-fit shrink-0">
                      r{latest.revision}
                    </span>
                    <div className="min-w-0">
                      <div className="text-[var(--ink)] leading-snug">{latest.summary}</div>
                      <div className="text-[10px] font-mono text-[var(--muted)] mt-0.5">
                        {latest.actor.harness || latest.actor.label || latest.actor.type} ·{' '}
                        {new Date(latest.timestamp).toLocaleString()}
                      </div>
                    </div>
                  </div>
                );
              }

              return (
                <div key={group.key} className="cd-card rounded-xl p-3 space-y-2 text-xs">
                  <button
                    type="button"
                    onClick={() =>
                      setExpandedGroups((prev) => ({ ...prev, [group.key]: !prev[group.key] }))
                    }
                    className="w-full text-left flex gap-2.5 items-start"
                  >
                    <span className="font-mono text-[10px] font-semibold text-[var(--accent-ink)] bg-[var(--accent-soft)] rounded px-1.5 py-0.5 h-fit shrink-0">
                      r{oldest.revision}–r{latest.revision}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="text-[var(--ink)] leading-snug">{latest.summary}</span>
                        <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-[var(--surface-2)] border border-[var(--border)] text-[var(--muted)] shrink-0">
                          ×{count}
                        </span>
                      </div>
                      <div className="text-[10px] font-mono text-[var(--muted)] mt-0.5 flex items-center gap-1">
                        {isExpanded ? (
                          <ChevronDown className="w-3 h-3 shrink-0" />
                        ) : (
                          <ChevronRight className="w-3 h-3 shrink-0" />
                        )}
                        <span>
                          {latest.actor.harness || latest.actor.label || latest.actor.type} ·{' '}
                          {new Date(latest.timestamp).toLocaleString()}
                        </span>
                      </div>
                    </div>
                  </button>

                  {isExpanded && (
                    <div className="pl-3 ml-2 border-l border-[var(--border)] space-y-1.5 pt-1">
                      {group.events.map((ev) => (
                        <div key={ev.id} className="flex items-center justify-between gap-2 text-[11px] font-mono text-[var(--muted)]">
                          <span>r{ev.revision}</span>
                          <span>{new Date(ev.timestamp).toLocaleString()}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </aside>
    </div>
  );
}
