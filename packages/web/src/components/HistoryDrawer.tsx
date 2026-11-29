import { useEffect } from 'react';
import { Clock, X } from 'lucide-react';
import type { BoardSnapshot } from '../types';
import { useDrawerWidth } from '../utils/useDrawerWidth';

interface HistoryDrawerProps {
  open: boolean;
  snapshot: BoardSnapshot;
  onClose: () => void;
}

export function HistoryDrawer({ open, snapshot, onClose }: HistoryDrawerProps) {
  const { width, resizing, onResizeStart } = useDrawerWidth(
    'contextdeck-drawer-width-history',
    460,
    360,
  );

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

  if (!open) return null;

  const recentEvents = [...snapshot.events].reverse().slice(0, 60);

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
              <p className="text-[11px] text-[var(--muted)]">
                Hidden from the main board · {snapshot.events.length} total revisions
              </p>
            </div>
          </div>
          <button onClick={onClose} className="cd-btn-ghost p-1.5 rounded-md" aria-label="Close history">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-3 bg-[var(--bg)]">
          {recentEvents.length === 0 ? (
            <div className="text-xs text-[var(--muted)]">No events yet.</div>
          ) : (
            recentEvents.map((ev) => (
              <div key={ev.id} className="cd-card rounded-xl p-3 flex gap-2.5 text-xs">
                <span className="font-mono text-[10px] font-semibold text-[var(--accent-ink)] bg-[var(--accent-soft)] rounded px-1.5 py-0.5 h-fit shrink-0">
                  r{ev.revision}
                </span>
                <div className="min-w-0">
                  <div className="text-[var(--ink)] leading-snug">{ev.summary}</div>
                  <div className="text-[10px] font-mono text-[var(--muted)] mt-0.5">
                    {ev.actor.harness || ev.actor.label || ev.actor.type} ·{' '}
                    {new Date(ev.timestamp).toLocaleString()}
                  </div>
                </div>
              </div>
            ))
          )}
        </div>
      </aside>
    </div>
  );
}
