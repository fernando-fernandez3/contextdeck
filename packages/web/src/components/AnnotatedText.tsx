import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { StickyNote } from 'lucide-react';
import type { Annotation } from '../types';
import { MarkdownView } from './Badge';

interface NoteHoverCardProps {
  note: Annotation;
  rect: DOMRect;
}

function InlineNoteHoverCard({ note, rect }: NoteHoverCardProps) {
  if (typeof document === 'undefined') return null;
  const popW = 300;
  const left = Math.max(
    70,
    Math.min(window.innerWidth - popW - 16, rect.left + rect.width / 2 - popW / 2),
  );
  const showBelow = rect.top < 170;
  const top = showBelow ? rect.bottom + 8 : rect.top - 8;

  return createPortal(
    <div
      className="fixed z-40 pointer-events-none w-[300px] cd-card rounded-xl p-3 space-y-1.5 border-[var(--warn-border)]"
      style={{
        left,
        top,
        transform: showBelow ? 'translateY(0)' : 'translateY(-100%)',
        boxShadow: 'var(--shadow-modal)',
      }}
    >
      <div className="flex items-center justify-between gap-2 text-[10px] font-mono uppercase tracking-wider text-[var(--warn)] font-semibold">
        <span className="inline-flex items-center gap-1">
          <StickyNote className="w-3 h-3" /> Your Note
        </span>
        <span className="font-normal normal-case text-[var(--muted)]">Click to open</span>
      </div>
      <MarkdownView content={note.prompt} className="md-prose-preview" />
    </div>,
    document.body,
  );
}

/**
 * Renders plain text with subtle inline underlines on any phrases where the user
 * pinned a personal note. Hover shows the note; click jumps straight to it in Notes.
 */
export function AnnotatedText({
  text,
  notes,
  onOpenNote,
}: {
  text: string;
  notes: Annotation[];
  onOpenNote: (annotationId: string) => void;
}) {
  const [hovered, setHovered] = useState<{ note: Annotation; rect: DOMRect } | null>(null);

  const segments = useMemo(() => {
    const valid = notes
      .filter((n) => n.kind === 'note' && n.selectedText && n.selectedText.trim().length >= 2)
      .sort((a, b) => b.selectedText.length - a.selectedText.length);

    if (valid.length === 0) return [{ text, note: null as Annotation | null }];

    const out: Array<{ text: string; note: Annotation | null }> = [];
    let cursor = 0;
    const lowerText = text.toLowerCase();

    while (cursor < text.length) {
      let bestIdx = -1;
      let bestNote: Annotation | null = null;
      let bestLen = 0;

      for (const note of valid) {
        const needle = note.selectedText.trim();
        const found = lowerText.indexOf(needle.toLowerCase(), cursor);
        if (found !== -1 && (bestIdx === -1 || found < bestIdx || (found === bestIdx && needle.length > bestLen))) {
          bestIdx = found;
          bestNote = note;
          bestLen = needle.length;
        }
      }

      if (bestIdx === -1 || !bestNote) {
        out.push({ text: text.slice(cursor), note: null });
        break;
      }

      if (bestIdx > cursor) {
        out.push({ text: text.slice(cursor, bestIdx), note: null });
      }
      out.push({ text: text.slice(bestIdx, bestIdx + bestLen), note: bestNote });
      cursor = bestIdx + bestLen;
    }

    return out;
  }, [text, notes]);

  useEffect(() => {
    if (!hovered) return;
    const clear = () => setHovered(null);
    window.addEventListener('scroll', clear, true);
    return () => window.removeEventListener('scroll', clear, true);
  }, [hovered]);

  return (
    <>
      {segments.map((seg, i) =>
        seg.note ? (
          <span
            key={i}
            role="button"
            tabIndex={0}
            className="cd-note-mark"
            onMouseEnter={(e) =>
              setHovered({ note: seg.note!, rect: e.currentTarget.getBoundingClientRect() })
            }
            onMouseLeave={() => setHovered(null)}
            onFocus={(e) =>
              setHovered({ note: seg.note!, rect: e.currentTarget.getBoundingClientRect() })
            }
            onBlur={() => setHovered(null)}
            onClick={(e) => {
              e.stopPropagation();
              setHovered(null);
              onOpenNote(seg.note!.id);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                setHovered(null);
                onOpenNote(seg.note!.id);
              }
            }}
          >
            {seg.text}
          </span>
        ) : (
          <span key={i}>{seg.text}</span>
        ),
      )}
      {hovered && <InlineNoteHoverCard note={hovered.note} rect={hovered.rect} />}
    </>
  );
}

/**
 * Wraps MarkdownView and applies the same subtle inline underlines to matching
 * phrases inside rendered Markdown HTML (Detail & Deep views).
 */
export function AnnotatedMarkdown({
  content,
  notes,
  onOpenNote,
  className = '',
}: {
  content: string;
  notes: Annotation[];
  onOpenNote: (annotationId: string) => void;
  className?: string;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [hovered, setHovered] = useState<{ note: Annotation; rect: DOMRect } | null>(null);

  const validNotes = useMemo(
    () =>
      notes
        .filter((n) => n.kind === 'note' && n.selectedText && n.selectedText.trim().length >= 2)
        .sort((a, b) => b.selectedText.length - a.selectedText.length),
    [notes],
  );

  useEffect(() => {
    const root = hostRef.current;
    if (!root) return;

    // Always remove previous marks before re-applying (or when the last note is deleted)
    const existingMarks = root.querySelectorAll('span.cd-note-mark');
    existingMarks.forEach((mark) => {
      mark.replaceWith(document.createTextNode(mark.textContent || ''));
    });
    root.normalize();

    if (validNotes.length === 0) return;

    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const textNodes: Text[] = [];
    let curr = walker.nextNode();
    while (curr) {
      if (curr.parentElement && !curr.parentElement.closest('a, button, pre')) {
        textNodes.push(curr as Text);
      }
      curr = walker.nextNode();
    }

    for (const textNode of textNodes) {
      const value = textNode.nodeValue || '';
      const lower = value.toLowerCase();
      let matchedNote: Annotation | null = null;
      let idx = -1;
      let len = 0;

      for (const note of validNotes) {
        const needle = note.selectedText.trim();
        const found = lower.indexOf(needle.toLowerCase());
        if (found !== -1 && (idx === -1 || found < idx)) {
          idx = found;
          matchedNote = note;
          len = needle.length;
        }
      }

      if (idx === -1 || !matchedNote) continue;

      const frag = document.createDocumentFragment();
      if (idx > 0) frag.appendChild(document.createTextNode(value.slice(0, idx)));

      const span = document.createElement('span');
      span.className = 'cd-note-mark';
      span.setAttribute('data-note-id', matchedNote.id);
      span.setAttribute('tabindex', '0');
      span.setAttribute('role', 'button');
      span.textContent = value.slice(idx, idx + len);
      frag.appendChild(span);

      if (idx + len < value.length) {
        frag.appendChild(document.createTextNode(value.slice(idx + len)));
      }
      textNode.replaceWith(frag);
    }
  }, [content, validNotes]);

  useEffect(() => {
    const root = hostRef.current;
    if (!root) return;
    const byId = new Map(validNotes.map((n) => [n.id, n]));

    const onOver = (e: MouseEvent) => {
      const mark = (e.target as HTMLElement | null)?.closest<HTMLElement>('span.cd-note-mark');
      if (!mark) return;
      const note = byId.get(mark.getAttribute('data-note-id') || '');
      if (note) setHovered({ note, rect: mark.getBoundingClientRect() });
    };
    const onOut = (e: MouseEvent) => {
      const mark = (e.target as HTMLElement | null)?.closest<HTMLElement>('span.cd-note-mark');
      if (mark) setHovered(null);
    };
    const onClick = (e: MouseEvent | KeyboardEvent) => {
      const mark = (e.target as HTMLElement | null)?.closest<HTMLElement>('span.cd-note-mark');
      if (!mark) return;
      const id = mark.getAttribute('data-note-id');
      if (id) {
        e.stopPropagation();
        setHovered(null);
        onOpenNote(id);
      }
    };

    const onKey = (e: KeyboardEvent) => {
      if ((e.key === 'Enter' || e.key === ' ') &&
          (e.target as HTMLElement | null)?.closest('span.cd-note-mark')) {
        e.preventDefault();
        onClick(e);
      }
    };
    root.addEventListener('keydown', onKey);
    root.addEventListener('mouseover', onOver);
    root.addEventListener('mouseout', onOut);
    root.addEventListener('click', onClick);
    return () => {
      root.removeEventListener('keydown', onKey);
      root.removeEventListener('mouseover', onOver);
      root.removeEventListener('mouseout', onOut);
      root.removeEventListener('click', onClick);
    };
  }, [validNotes, onOpenNote]);

  return (
    <div ref={hostRef}>
      <MarkdownView content={content} className={className} />
      {hovered && <InlineNoteHoverCard note={hovered.note} rect={hovered.rect} />}
    </div>
  );
}
