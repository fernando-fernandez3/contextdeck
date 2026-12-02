import React, { useEffect, useRef, useState } from 'react';
import { HelpCircle, MessageSquarePlus, Send, StickyNote, Wrench, X } from 'lucide-react';

interface AnnotatorBarProps {
  page: 'state' | 'learn';
  containerRef: React.RefObject<HTMLElement | null>;
  onSubmit: (payload: {
    kind: 'note' | 'question' | 'change';
    page: 'state' | 'learn';
    targetLabel: string;
    selectedText: string;
    comment: string;
  }) => Promise<void>;
}

export function AnnotatorBar({ page, containerRef, onSubmit }: AnnotatorBarProps) {
  const [selection, setSelection] = useState<{ text: string; x: number; y: number } | null>(null);
  const [mode, setMode] = useState<'note' | 'question' | 'change' | null>(null);
  const [comment, setComment] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const barRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onMouseUp = (e: MouseEvent) => {
      if (barRef.current?.contains(e.target as Node)) return;
      const target = e.target as HTMLElement | null;
      if (target && ['INPUT', 'TEXTAREA', 'BUTTON'].includes(target.tagName)) return;

      const sel = window.getSelection();
      const text = sel?.toString().trim() ?? '';
      if (!sel || text.length < 4 || text.length > 360 || sel.rangeCount === 0) {
        if (!mode) setSelection(null);
        return;
      }
      const range = sel.getRangeAt(0);
      if (containerRef.current && !containerRef.current.contains(range.commonAncestorContainer)) {
        return;
      }
      const rect = range.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) return;

      const x = Math.min(Math.max(16, rect.left + rect.width / 2), window.innerWidth - 16);
      const y = Math.max(70, rect.top - 10);
      setSelection({ text, x, y });
      setMode(null);
      setComment('');
    };

    const onDown = (e: PointerEvent) => {
      if (barRef.current && !barRef.current.contains(e.target as Node)) {
        setSelection(null);
        setMode(null);
      }
    };

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setSelection(null);
        setMode(null);
      }
    };

    document.addEventListener('mouseup', onMouseUp);
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mouseup', onMouseUp);
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [containerRef, mode]);

  if (!selection) return null;

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!mode) return;
    const text = comment.trim() || (mode === 'note' ? 'Pinned highlight' : `Explain: "${selection.text}"`);
    setSubmitting(true);
    try {
      await onSubmit({
        kind: mode,
        page,
        targetLabel: page === 'state' ? 'State & Direction' : 'Learn & Deep Dive',
        selectedText: selection.text,
        comment: text,
      });
      window.getSelection()?.removeAllRanges();
      setSelection(null);
      setMode(null);
      setComment('');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      ref={barRef}
      style={{ left: `${selection.x}px`, top: `${selection.y}px` }}
      className="fixed z-50 -translate-x-1/2 -translate-y-full rounded-xl border border-[var(--border-strong)] bg-[var(--surface)] shadow-xl p-1.5"
    >
      {!mode ? (
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setMode('note')}
            className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium text-[var(--ink)] hover:bg-[var(--surface-subtle)] cursor-pointer whitespace-nowrap"
          >
            <StickyNote className="h-3.5 w-3.5 text-[var(--accent)]" />
            Note
          </button>
          <button
            type="button"
            onClick={() => setMode('question')}
            className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium text-[var(--ink)] hover:bg-[var(--surface-subtle)] cursor-pointer whitespace-nowrap"
          >
            <HelpCircle className="h-3.5 w-3.5 text-[var(--accent)]" />
            Ask Q&amp;A
          </button>
          <button
            type="button"
            onClick={() => setMode('change')}
            className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium text-[var(--ink)] hover:bg-[var(--surface-subtle)] cursor-pointer whitespace-nowrap"
          >
            <Wrench className="h-3.5 w-3.5 text-[var(--amber)]" />
            Request Change
          </button>
        </div>
      ) : (
        <form onSubmit={(e) => void handleSave(e)} className="w-72 sm:w-80 p-1.5 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 font-mono-ui text-[0.68rem] uppercase tracking-wider text-[var(--accent)] font-semibold">
              <MessageSquarePlus className="h-3.5 w-3.5" />
              {mode === 'note' ? 'Pin Note' : mode === 'question' ? 'Ask Grounded Q&A' : 'Request Change'}
            </span>
            <button
              type="button"
              onClick={() => {
                setSelection(null);
                setMode(null);
              }}
              className="text-[var(--ink-muted)] hover:text-[var(--ink)] cursor-pointer"
              aria-label="Cancel annotation"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          <div className="rounded bg-[var(--surface-subtle)] px-2 py-1 text-[0.72rem] text-[var(--ink-secondary)] line-clamp-2 italic">
            &ldquo;{selection.text}&rdquo;
          </div>
          <div className="flex gap-1.5">
            <input
              autoFocus
              value={comment}
              onChange={(e) => setComment(e.target.value)}
              placeholder={
                mode === 'note'
                  ? 'Add a note...'
                  : mode === 'question'
                    ? 'Ask about this...'
                    : 'What should change?'
              }
              className="flex-1 rounded-lg border border-[var(--border-strong)] bg-[var(--surface)] px-2.5 py-1.5 text-xs text-[var(--ink)] focus:outline-none focus:border-[var(--accent)]"
            />
            <button
              type="submit"
              disabled={submitting}
              className="btn-primary inline-flex items-center gap-1 px-2.5 py-1.5 text-xs cursor-pointer disabled:opacity-50"
            >
              <Send className="h-3 w-3" />
              Send
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
