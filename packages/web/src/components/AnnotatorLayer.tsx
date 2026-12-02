import { useEffect, useRef, useState } from 'react';
import {
  HelpCircle,
  MessageSquarePlus,
  Mic,
  MicOff,
  Send,
  StickyNote,
  Wrench,
  X,
} from 'lucide-react';
import type { AnnotationKind, RunnersResponse } from '../types';
import { api } from '../api';
import { extractRegionTarget, formatRegionLabel } from '../utils/regions';
import { Tooltip } from './Tooltip';

interface SelectionTarget {
  boardSlug: string;
  x: number;
  y: number;
  selectedText: string;
  regionLabel: string;
  regionRect?: { x: number; y: number; width: number; height: number } | null;
}

function getViewportSize(): { width: number; height: number } {
  if (typeof window === 'undefined') return { width: 1280, height: 800 };
  return {
    width: Math.round(window.visualViewport?.width ?? window.innerWidth),
    height: Math.round(window.visualViewport?.height ?? window.innerHeight),
  };
}

interface AnnotatorLayerProps {
  boardSlug: string;
  activeLens: string;
  regionMode: boolean;
  runners: RunnersResponse | null;
  onExitRegionMode: () => void;
  onSubmitted: (kind: AnnotationKind) => void;
}

interface SpeechRecognitionAlternativeLike {
  transcript: string;
}
interface SpeechRecognitionResultLike {
  isFinal: boolean;
  0: SpeechRecognitionAlternativeLike;
}
interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: ArrayLike<SpeechRecognitionResultLike>;
}
interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((ev: SpeechRecognitionEventLike) => void) | null;
  onerror: ((ev: { error: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
}

function getSpeechRecognitionCtor(): (new () => SpeechRecognitionLike) | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    SpeechRecognition?: new () => SpeechRecognitionLike;
    webkitSpeechRecognition?: new () => SpeechRecognitionLike;
  };
  return w.SpeechRecognition || w.webkitSpeechRecognition || null;
}

function findRegionId(el: Element | null, fallbackLens: string): string {
  const host = el?.closest('[data-cd-region]');
  if (host) {
    return host.getAttribute('data-cd-region') || fallbackLens;
  }
  return fallbackLens;
}

export function AnnotatorLayer({
  boardSlug,
  activeLens,
  regionMode,
  runners,
  onExitRegionMode,
  onSubmitted,
}: AnnotatorLayerProps) {
  const [target, setTarget] = useState<SelectionTarget | null>(null);
  const [composerKind, setComposerKind] = useState<AnnotationKind | null>(null);
  const [prompt, setPrompt] = useState('');
  const [interimSpeech, setInterimSpeech] = useState('');
  const [listening, setListening] = useState(false);
  const [speechError, setSpeechError] = useState<string | null>(null);
  const [runnerChoice, setRunnerChoice] = useState<string>('auto');
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  // Drag-region box state
  const [dragBox, setDragBox] = useState<{ x: number; y: number; width: number; height: number } | null>(null);
  const dragOrigin = useRef<{ x: number; y: number; pointerId: number } | null>(null);
  const composerRef = useRef<HTMLDivElement | null>(null);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const prevBoardSlugRef = useRef<string>(boardSlug);

  // P2 #20: Never let a draft or selection survive across a board switch.
  useEffect(() => {
    if (prevBoardSlugRef.current !== boardSlug) {
      prevBoardSlugRef.current = boardSlug;
      stopListening();
      dragOrigin.current = null;
      setTarget(null);
      setComposerKind(null);
      setPrompt('');
      setInterimSpeech('');
      setDragBox(null);
      setSubmitError(null);
      setSpeechError(null);
      if (regionMode) onExitRegionMode();
    }
  }, [boardSlug, regionMode, onExitRegionMode]);

  const stopListening = () => {
    try {
      recognitionRef.current?.stop();
    } catch {
      // ignore stop errors
    }
    recognitionRef.current = null;
    setListening(false);
    setInterimSpeech('');
  };

  const toggleVoiceInput = () => {
    setSpeechError(null);
    if (listening) {
      stopListening();
      return;
    }

    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) {
      setSpeechError('Voice dictation requires Chrome, Edge, or Safari (or press macOS Fn twice).');
      return;
    }

    try {
      const recognition = new Ctor();
      recognition.continuous = true;
      recognition.interimResults = true;
      recognition.lang = navigator.language || 'en-US';

      recognition.onresult = (event) => {
        let finalChunk = '';
        let interimChunk = '';
        for (let i = event.resultIndex; i < event.results.length; i++) {
          const res = event.results[i];
          const text = res[0]?.transcript ?? '';
          if (res.isFinal) {
            finalChunk += text;
          } else {
            interimChunk += text;
          }
        }
        if (finalChunk.trim()) {
          setPrompt((prev) => {
            const sep = prev.trim().length > 0 ? ' ' : '';
            return `${prev.trim()}${sep}${finalChunk.trim()}`;
          });
        }
        setInterimSpeech(interimChunk.trim());
      };

      recognition.onerror = (ev) => {
        if (ev.error === 'not-allowed' || ev.error === 'service-not-allowed') {
          setSpeechError('Microphone permission blocked. Allow mic access in browser settings.');
        } else if (ev.error !== 'aborted' && ev.error !== 'no-speech') {
          setSpeechError(`Voice input error (${ev.error}). Try again or press macOS Fn twice.`);
        }
        setListening(false);
        setInterimSpeech('');
        recognitionRef.current = null;
      };

      recognition.onend = () => {
        setListening(false);
        setInterimSpeech('');
        recognitionRef.current = null;
      };

      recognitionRef.current = recognition;
      setListening(true);
      recognition.start();
    } catch {
      setSpeechError('Could not start microphone dictation in this browser.');
      setListening(false);
    }
  };

  // Cleanup recognition on unmount or closing composer
  useEffect(() => {
    if (!target || !composerKind) {
      stopListening();
      setSpeechError(null);
    }
    return () => {
      if (!target) stopListening();
    };
  }, [target, composerKind]);

  // Listen for text selection inside <main>
  useEffect(() => {
    const onMouseUp = (e: MouseEvent) => {
      if (regionMode) return;
      if (composerRef.current?.contains(e.target as Node)) return;

      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) {
        if (!composerKind) setTarget(null);
        return;
      }

      const text = sel.toString().trim();
      if (text.length < 2) return;

      const anchorEl =
        sel.anchorNode instanceof Element ? sel.anchorNode : sel.anchorNode?.parentElement ?? null;
      if (!anchorEl?.closest('main, [data-cd-annotatable]')) return;
      if (anchorEl.closest('input, textarea, select, [data-cd-ignore], [data-cd-annotator]')) return;

      const range = sel.getRangeAt(0);
      const rect = range.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) return;

      const vp = getViewportSize();
      const pillWidth = Math.min(310, Math.max(220, vp.width - 16));
      setTarget({
        boardSlug,
        x: Math.max(8, Math.min(vp.width - pillWidth - 8, rect.left + rect.width / 2 - pillWidth / 2)),
        y: Math.max(8, rect.top - 52),
        selectedText: text.slice(0, 320),
        regionLabel: findRegionId(anchorEl, activeLens),
        regionRect: null,
      });
      setComposerKind(null);
    };

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        stopListening();
        if (regionMode) onExitRegionMode();
        setTarget(null);
        setComposerKind(null);
        setDragBox(null);
      }
    };

    document.addEventListener('pointerup', onMouseUp);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerup', onMouseUp);
      window.removeEventListener('keydown', onKey);
    };
  }, [boardSlug, regionMode, activeLens, composerKind, onExitRegionMode]);

  const combinedPrompt = [prompt.trim(), interimSpeech.trim()].filter(Boolean).join(' ').trim();

  const handleSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!target || !composerKind || !combinedPrompt) return;
    // P2 #20: Guard against submitting a draft bound to a different board.
    if (target.boardSlug !== boardSlug) {
      setSubmitError('Board changed while drafting; please reopen the annotator on this board.');
      return;
    }
    stopListening();
    setSubmitting(true);
    setSubmitError(null);
    try {
      await api.createAnnotation(target.boardSlug, {
        kind: composerKind,
        lens: activeLens,
        selectedText: target.selectedText,
        regionLabel: target.regionLabel,
        regionRect: target.regionRect,
        prompt: combinedPrompt,
        runnerHarness: runnerChoice,
        dispatch: composerKind !== 'note',
      });
      const sentKind = composerKind;
      setPrompt('');
      setInterimSpeech('');
      setComposerKind(null);
      setTarget(null);
      setDragBox(null);
      window.getSelection()?.removeAllRanges();
      onSubmitted(sentKind);
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const autoLabel = runners?.autoDetected ? `Auto (${runners.autoDetected})` : 'Auto';
  const viewport = getViewportSize();
  const composerWidth = Math.min(390, Math.max(260, viewport.width - 16));
  const composerLeft = target
    ? Math.max(8, Math.min(viewport.width - composerWidth - 8, target.x))
    : 8;
  const composerTop = target
    ? Math.max(8, Math.min(Math.max(8, viewport.height - 340), target.y))
    : 8;

  const finishRegionDrag = (clientX: number, clientY: number) => {
    if (!dragOrigin.current) return;
    const x = Math.min(dragOrigin.current.x, clientX);
    const y = Math.min(dragOrigin.current.y, clientY);
    const width = Math.abs(clientX - dragOrigin.current.x);
    const height = Math.abs(clientY - dragOrigin.current.y);
    dragOrigin.current = null;
    onExitRegionMode();

    if (width < 12 || height < 12) {
      setDragBox(null);
      return;
    }

    // Inspect underlying DOM element at center of drawn rectangle (works on main AND slide-out drawers!)
    const cx = x + width / 2;
    const cy = y + height / 2;
    const under = document
      .elementsFromPoint(cx, cy)
      .find(
        (el) =>
          !el.closest('[data-cd-annotator]') &&
          !el.closest('[data-cd-ignore]') &&
          Boolean(el.closest('main, [data-cd-annotatable]')),
      );
    const regionId = findRegionId(under ?? null, activeLens);
    const regionEl = under?.closest('[data-cd-region]') ?? under ?? null;
    const extracted = extractRegionTarget(
      { x, y, width, height },
      regionEl,
      regionId,
      activeLens,
    );

    const vp = getViewportSize();
    const nextWidth = Math.min(390, Math.max(260, vp.width - 16));
    const preferredX = x + width + 14 + nextWidth <= vp.width - 8 ? x + width + 14 : x;

    setDragBox({ x, y, width, height });
    setTarget({
      boardSlug,
      x: Math.max(8, Math.min(vp.width - nextWidth - 8, preferredX)),
      y: Math.max(8, Math.min(Math.max(8, vp.height - 340), y)),
      selectedText: extracted.selectedText,
      regionLabel: extracted.regionLabel,
      regionRect: {
        x: Math.round(x),
        y: Math.round(y),
        width: Math.round(width),
        height: Math.round(height),
      },
    });
    setComposerKind('change_request');
  };

  return (
    <>
      {/* Full-screen Drag-Region Capture Overlay (activated by 'A', Annotate button, or Mobile More menu) */}
      {regionMode && (
        <div
          data-cd-annotator="true"
          data-testid="region-annotator-overlay"
          className="fixed inset-0 z-[70] cursor-crosshair bg-black/15 touch-none select-none"
          onPointerDown={(e) => {
            if (!e.isPrimary) return;
            e.preventDefault();
            try {
              e.currentTarget.setPointerCapture(e.pointerId);
            } catch {
              // ignore if synthetic pointer lacks capture support
            }
            dragOrigin.current = { x: e.clientX, y: e.clientY, pointerId: e.pointerId };
            setDragBox({ x: e.clientX, y: e.clientY, width: 0, height: 0 });
          }}
          onPointerMove={(e) => {
            if (!dragOrigin.current || dragOrigin.current.pointerId !== e.pointerId) return;
            e.preventDefault();
            const x = Math.min(dragOrigin.current.x, e.clientX);
            const y = Math.min(dragOrigin.current.y, e.clientY);
            const width = Math.abs(e.clientX - dragOrigin.current.x);
            const height = Math.abs(e.clientY - dragOrigin.current.y);
            setDragBox({ x, y, width, height });
          }}
          onPointerUp={(e) => {
            if (!dragOrigin.current || dragOrigin.current.pointerId !== e.pointerId) return;
            e.preventDefault();
            try {
              if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                e.currentTarget.releasePointerCapture(e.pointerId);
              }
            } catch {
              // ignore
            }
            finishRegionDrag(e.clientX, e.clientY);
          }}
          onPointerCancel={(e) => {
            if (!dragOrigin.current || dragOrigin.current.pointerId !== e.pointerId) return;
            dragOrigin.current = null;
            setDragBox(null);
            onExitRegionMode();
          }}
        >
          <div
            className="fixed top-4 left-1/2 -translate-x-1/2 z-[75] max-w-[calc(100vw-24px)] px-3.5 py-2 rounded-full border border-[var(--accent-border)] bg-[var(--surface)] text-xs font-medium text-[var(--ink)] flex items-center gap-2 pointer-events-none"
            style={{ boxShadow: 'var(--shadow-modal)' }}
          >
            <MessageSquarePlus className="w-3.5 h-3.5 text-[var(--accent-ink)] shrink-0" />
            <span className="truncate">Drag a box over any section to Note, Ask, or Request a Change</span>
            <kbd className="hidden sm:inline font-mono text-[10px] px-1.5 py-0.5 rounded bg-[var(--surface-2)] text-[var(--muted)] shrink-0">
              ESC
            </kbd>
          </div>
        </div>
      )}

      {/* Highlighted Drawn Region Frame */}
      {dragBox && dragBox.width > 8 && dragBox.height > 8 && (
        <div
          data-cd-annotator="true"
          className="fixed z-[75] pointer-events-none rounded-lg border-2 border-[var(--accent)] bg-[var(--accent-soft)]/35"
          style={{
            left: dragBox.x,
            top: dragBox.y,
            width: dragBox.width,
            height: dragBox.height,
          }}
        />
      )}

      {/* Floating Pill (Step 1 after text selection) */}
      {target && !composerKind && (
        <div
          ref={composerRef}
          data-cd-annotator="true"
          className="fixed z-[80] inline-flex items-center gap-1 rounded-xl border border-[var(--border-strong)] bg-[var(--surface)] p-1 max-w-[calc(100vw-16px)]"
          style={{
            left: Math.max(8, Math.min(viewport.width - 280, target.x)),
            top: Math.max(8, target.y),
            boxShadow: 'var(--shadow-modal)',
          }}
        >
          <button
            onClick={() => setComposerKind('note')}
            className="cd-btn-ghost inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium"
          >
            <StickyNote className="w-3.5 h-3.5 text-[var(--muted)]" /> Note
          </button>
          <button
            onClick={() => setComposerKind('question')}
            className="cd-btn-ghost inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium"
          >
            <HelpCircle className="w-3.5 h-3.5 text-[var(--accent-ink)]" /> Ask
          </button>
          <button
            onClick={() => setComposerKind('change_request')}
            className="cd-btn-primary inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs"
          >
            <Wrench className="w-3.5 h-3.5" /> Request Change
          </button>
        </div>
      )}

      {/* Expanded Floating Composer (Step 2) */}
      {target && composerKind && (
        <div
          ref={composerRef}
          data-cd-annotator="true"
          data-testid="annotator-composer"
          className="fixed z-[80] cd-card rounded-xl p-4 space-y-3 overflow-y-auto"
          style={{
            width: composerWidth,
            maxWidth: 'calc(100vw - 16px)',
            maxHeight: 'calc(100dvh - 16px)',
            left: composerLeft,
            top: composerTop,
            boxShadow: 'var(--shadow-modal)',
          }}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="inline-flex rounded-lg border border-[var(--border)] bg-[var(--surface-2)] p-0.5">
              {([
                ['note', 'Note'],
                ['question', 'Ask'],
                ['change_request', 'Change'],
              ] as const).map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => setComposerKind(k)}
                  className="px-2.5 py-1 rounded-md text-[11px] font-medium transition"
                  style={{
                    background: composerKind === k ? 'var(--surface)' : 'transparent',
                    color: composerKind === k ? 'var(--ink)' : 'var(--muted)',
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={() => {
                stopListening();
                setTarget(null);
                setComposerKind(null);
                setDragBox(null);
              }}
              className="cd-btn-ghost p-1 rounded"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="cd-well rounded-lg px-3 py-2 space-y-1">
            <div className="text-[11px] font-semibold text-[var(--accent-ink)] flex items-center justify-between gap-2">
              <span>{formatRegionLabel(target.regionLabel, activeLens)}</span>
              <span className="font-mono text-[10px] text-[var(--muted)] font-normal">
                {target.regionRect ? 'Selected region' : 'Highlighted text'}
              </span>
            </div>
            {target.selectedText && (
              <div className="text-xs text-[var(--ink-2)] line-clamp-2 leading-snug">
                &ldquo;{target.selectedText}&rdquo;
              </div>
            )}
          </div>

          <form onSubmit={handleSubmit} className="space-y-2.5">
            <div className="relative">
              <textarea
                autoFocus
                rows={3}
                value={
                  interimSpeech
                    ? `${prompt}${prompt && !prompt.endsWith(' ') ? ' ' : ''}${interimSpeech}`
                    : prompt
                }
                onChange={(e) => {
                  setInterimSpeech('');
                  setPrompt(e.target.value);
                }}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                    e.preventDefault();
                    void handleSubmit();
                  }
                }}
                placeholder={
                  listening
                    ? 'Listening... speak naturally, then click mic or Send'
                    : composerKind === 'note'
                      ? 'Add a board note (saved on board, visible to agents/MCP, not dispatched)...'
                      : composerKind === 'question'
                        ? 'Ask a quick question (auto-saved to Reference Material Q&A)...'
                        : 'Describe the change for your agent to make...'
                }
                className="cd-input w-full rounded-lg p-2.5 pr-10 text-xs leading-relaxed"
                style={listening ? { borderColor: 'var(--danger)' } : undefined}
              />

              <Tooltip
                title={listening ? 'Stop voice dictation' : 'Voice input (Speech-to-Text)'}
                content={
                  listening
                    ? 'Click to stop listening. Everything you spoke stays in the box so you can edit or send.'
                    : 'Click the mic to speak your question, note, or change request instead of typing.'
                }
                className="absolute right-2 bottom-2.5 inline-flex"
              >
                <button
                  type="button"
                  onClick={toggleVoiceInput}
                  aria-label={listening ? 'Stop voice dictation' : 'Start voice dictation'}
                  className="p-1.5 rounded-lg border transition"
                  style={
                    listening
                      ? {
                          background: 'var(--danger-soft)',
                          borderColor: 'var(--danger-border)',
                          color: 'var(--danger)',
                        }
                      : {
                          background: 'var(--surface-2)',
                          borderColor: 'var(--border)',
                          color: 'var(--ink-2)',
                        }
                  }
                >
                  {listening ? (
                    <MicOff className="w-3.5 h-3.5 animate-pulse" />
                  ) : (
                    <Mic className="w-3.5 h-3.5" />
                  )}
                </button>
              </Tooltip>
            </div>

            {listening && (
              <div className="flex items-center gap-1.5 text-[11px] text-[var(--danger)] font-medium">
                <span className="w-2 h-2 rounded-full bg-[var(--danger)] animate-pulse" />
                Listening via microphone... click the mic icon to stop.
              </div>
            )}

            {speechError && (
              <div className="text-[11px] text-[var(--warn)] leading-snug">{speechError}</div>
            )}

            {submitError && (
              <div className="text-[11px] text-[var(--danger)] leading-snug">{submitError}</div>
            )}

            <div className="flex items-center justify-between gap-2">
              {composerKind !== 'note' ? (
                <Tooltip
                  title="Local Agent Runner"
                  content={
                    runners?.reason ||
                    'Auto-detects your active local CLI (Antigravity, Claude Code, Codex) and inherits its configured model.'
                  }
                  impact="Runs on your existing subscription CLI with zero extra API keys."
                >
                  <select
                    aria-label="Agent runner"
                    value={runnerChoice}
                    onChange={(e) => setRunnerChoice(e.target.value)}
                    className="cd-input rounded-lg px-2 py-1.5 text-[11px] font-mono max-w-[175px]"
                  >
                    <option value="auto">{autoLabel}</option>
                    {runners?.available.map((r) => (
                      <option key={r.harness} value={r.harness}>
                        {r.label}
                      </option>
                    ))}
                  </select>
                </Tooltip>
              ) : (
                <span className="text-[11px] text-[var(--muted)] leading-snug">
                  Board note (no dispatch) · shared on board &amp; visible to agents/MCP
                </span>
              )}

              <button
                type="submit"
                disabled={submitting || !combinedPrompt}
                className="cd-btn-primary inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs disabled:opacity-50"
              >
                <Send className="w-3.5 h-3.5" />
                {submitting
                  ? 'Sending...'
                  : composerKind === 'note'
                    ? 'Save Note'
                    : composerKind === 'question'
                      ? 'Ask Agent'
                      : 'Send to Agent'}
              </button>
            </div>
          </form>
        </div>
      )}
    </>
  );
}
