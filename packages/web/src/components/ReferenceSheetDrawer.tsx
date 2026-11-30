import { useEffect } from 'react';
import { GripVertical, X } from 'lucide-react';
import type { BoardSnapshot } from '../types';
import { useDrawerWidth } from '../utils/useDrawerWidth';
import { MediaMasteryLens } from './MediaMasteryLens';
import type { MediaJumpTarget } from './BoardLens';

interface ReferenceSheetDrawerProps {
  open: boolean;
  snapshot: BoardSnapshot;
  initialSelection: MediaJumpTarget | null;
  onClose: () => void;
  onRefresh: () => void;
  onInspectDecision: (decisionId: string) => void;
}

export function ReferenceSheetDrawer({
  open,
  snapshot,
  initialSelection,
  onClose,
  onRefresh,
  onInspectDecision,
}: ReferenceSheetDrawerProps) {
  const defaultW =
    typeof window !== 'undefined' ? Math.min(1260, Math.round(window.innerWidth * 0.84)) : 1140;
  const { width, resizing, onResizeStart } = useDrawerWidth(
    'contextdeck-drawer-width-reference',
    defaultW,
    640,
    0.94,
  );

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        // Only close if Annotator overlay isn't currently mounted above us
        if (document.querySelector('[data-cd-annotator="true"], [data-cd-palette="true"]')) return;
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-black/45"
      onClick={onClose}
    >
      <aside
        data-cd-annotatable="true"
        data-cd-region="reference-sheet-drawer"
        className="relative h-full bg-[var(--bg)] border-l border-[var(--border-strong)] flex flex-col overflow-hidden max-w-[95vw]"
        style={{ width, boxShadow: 'var(--shadow-modal)' }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Draggable Left-Edge Resize Handle */}
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Drag to resize Reference Material sheet"
          data-cd-ignore="true"
          onMouseDown={onResizeStart}
          title="Drag edge to resize (width is remembered)"
          className="group absolute left-0 top-0 bottom-0 w-3 -ml-1.5 z-20 cursor-col-resize flex items-center justify-center"
        >
          <div
            className="w-0.5 h-full transition-colors"
            style={{ background: resizing ? 'var(--accent)' : 'transparent' }}
          />
          <div className="absolute left-0.5 top-1/2 -translate-y-1/2 w-4 h-10 rounded-full border border-[var(--border-strong)] bg-[var(--surface)] flex items-center justify-center opacity-0 group-hover:opacity-100 transition shadow-sm">
            <GripVertical className="w-3 h-3 text-[var(--muted)]" />
          </div>
        </div>

        {/* Clean Single-Row Sheet Header */}
        <div className="flex items-center justify-between gap-3 px-6 py-3.5 border-b border-[var(--border)] bg-[var(--surface)] shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <h2 className="text-sm font-semibold text-[var(--ink)] truncate">
              Reference Material
            </h2>
            <span className="hidden sm:inline font-mono text-[10px] text-[var(--muted)]">
              Click outside or press ESC to return to Board
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            data-cd-ignore="true"
            className="cd-btn-ghost p-1.5 rounded-md"
            aria-label="Close Reference Material"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-6">
          <MediaMasteryLens
            snapshot={snapshot}
            initialSelection={initialSelection}
            inSheet
            onRefresh={onRefresh}
            onInspectDecision={(id) => {
              onClose();
              onInspectDecision(id);
            }}
          />
        </div>
      </aside>
    </div>
  );
}
