import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { StickyNote } from 'lucide-react';
import type { Annotation } from '../types';
import { MarkdownView } from './Badge';

interface SectionNotesPinProps {
  regionIds: string[];
  annotations: Annotation[];
  onOpenNote: (annotationId: string) => void;
}

export function SectionNotesPin({
  regionIds,
  annotations,
  onOpenNote,
}: SectionNotesPinProps) {
  const [hoverRect, setHoverRect] = useState<DOMRect | null>(null);
  const btnRef = useRef<HTMLButtonElement | null>(null);

  const notes = annotations.filter(
    (a) =>
      a.kind === 'note' &&
      (regionIds.includes(a.regionLabel) || regionIds.includes(a.lens)),
  );

  useEffect(() => {
    if (!hoverRect) return;
    const hide = () => setHoverRect(null);
    window.addEventListener('scroll', hide, true);
    return () => window.removeEventListener('scroll', hide, true);
  }, [hoverRect]);

  if (notes.length === 0) return null;

  const firstNote = notes[0];

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        data-cd-ignore="true"
        onMouseEnter={() => {
          if (btnRef.current) setHoverRect(btnRef.current.getBoundingClientRect());
        }}
        onMouseLeave={() => setHoverRect(null)}
        onFocus={() => {
          if (btnRef.current) setHoverRect(btnRef.current.getBoundingClientRect());
        }}
        onBlur={() => setHoverRect(null)}
        onClick={() => {
          setHoverRect(null);
          onOpenNote(firstNote.id);
        }}
        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-[var(--warn-border)] bg-[var(--warn-soft)] text-[11px] font-medium text-[var(--warn)] hover:opacity-90 transition"
        aria-label={`View ${notes.length} pinned note(s)`}
      >
        <StickyNote className="w-3 h-3" />
        <span>{notes.length === 1 ? 'Note' : `${notes.length} Notes`}</span>
      </button>

      {hoverRect &&
        typeof document !== 'undefined' &&
        createPortal(
          (() => {
            const popW = 320;
            const left = Math.max(
              70,
              Math.min(window.innerWidth - popW - 16, hoverRect.left + hoverRect.width / 2 - popW / 2),
            );
            const showBelow = hoverRect.top < 200;
            const top = showBelow ? hoverRect.bottom + 8 : hoverRect.top - 8;

            return (
              <div
                className="fixed z-40 pointer-events-none w-[320px] cd-card rounded-xl p-3.5 space-y-2.5 border-[var(--warn-border)]"
                style={{
                  left,
                  top,
                  transform: showBelow ? 'translateY(0)' : 'translateY(-100%)',
                  boxShadow: 'var(--shadow-modal)',
                }}
              >
                <div className="flex items-center justify-between gap-2 text-[10px] font-mono uppercase tracking-wider text-[var(--warn)] font-semibold">
                  <span className="inline-flex items-center gap-1">
                    <StickyNote className="w-3 h-3" />
                    Pinned {notes.length === 1 ? 'Note' : `Notes (${notes.length})`}
                  </span>
                  <span className="font-normal normal-case text-[var(--muted)]">Click to open</span>
                </div>

                <div className="space-y-2.5">
                  {notes.slice(0, 3).map((n) => (
                    <div
                      key={n.id}
                      className="rounded-lg bg-[var(--surface-2)] border border-[var(--border)] p-2.5 space-y-1"
                    >
                      {n.selectedText && (
                        <div className="text-[10px] text-[var(--muted)] italic line-clamp-1">
                          &ldquo;{n.selectedText}&rdquo;
                        </div>
                      )}
                      <MarkdownView content={n.prompt} className="md-prose-preview" />
                    </div>
                  ))}
                  {notes.length > 3 && (
                    <div className="text-[10px] text-[var(--muted)] text-center">
                      +{notes.length - 3} more — click to open all
                    </div>
                  )}
                </div>
              </div>
            );
          })(),
          document.body,
        )}
    </>
  );
}
