import { useEffect, useRef, useState } from 'react';
import { Check, ChevronUp, Moon, Palette, Sun, Type } from 'lucide-react';
import {
  FONT_SIZES,
  THEMES,
  type FontSizeId,
  type ThemeDefinition,
  type ThemeId,
} from '../theme';
import { Tooltip } from './Tooltip';

interface ThemePickerProps {
  themeId: ThemeId;
  onSelectTheme: (id: ThemeId) => void;
  fontSize?: FontSizeId;
  onSelectFontSize?: (id: FontSizeId) => void;
  compact?: boolean;
  placement?: 'up' | 'down';
}

export function ThemePicker({
  themeId,
  onSelectTheme,
  fontSize = 'standard',
  onSelectFontSize,
  compact = false,
  placement = 'down',
}: ThemePickerProps) {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);

  const current = THEMES.find((t) => t.id === themeId) ?? THEMES[0];
  const currentFont = FONT_SIZES.find((f) => f.id === fontSize) ?? FONT_SIZES[0];
  const lightThemes = THEMES.filter((t) => t.mode === 'light');
  const darkThemes = THEMES.filter((t) => t.mode === 'dark');

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!containerRef.current?.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const renderRow = (t: ThemeDefinition) => {
    const active = t.id === themeId;
    return (
      <button
        key={t.id}
        type="button"
        onClick={() => {
          onSelectTheme(t.id);
          setOpen(false);
        }}
        className="w-full flex items-center justify-between gap-2.5 px-2.5 py-1.5 rounded-lg text-left transition"
        style={{
          background: active ? 'var(--accent-soft)' : 'transparent',
          color: active ? 'var(--ink)' : 'var(--ink-2)',
        }}
      >
        <div className="flex items-center gap-2.5 min-w-0">
          <span className="inline-flex items-center -space-x-1 shrink-0" aria-hidden="true">
            {t.swatches.map((hex, i) => (
              <span
                key={i}
                className="w-3.5 h-3.5 rounded-full border border-black/15"
                style={{ backgroundColor: hex }}
              />
            ))}
          </span>
          <div className="min-w-0">
            <div className="text-xs font-medium truncate leading-tight">{t.name}</div>
            <div className="text-[10px] font-mono text-[var(--muted)] truncate">{t.origin}</div>
          </div>
        </div>
        {active && <Check className="w-3.5 h-3.5 text-[var(--accent-ink)] shrink-0" />}
      </button>
    );
  };

  return (
    <div ref={containerRef} className="relative">
      {compact ? (
        <Tooltip
          title={`Appearance · ${current.name} (${currentFont.shortLabel})`}
          content="Adjust font size (100% to 145%) and switch between 11 Light & Dark themes."
          placement={placement === 'down' ? 'bottom' : 'right'}
        >
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            aria-label={`Change theme and font size (${current.name}, ${currentFont.shortLabel})`}
            className="w-9 h-9 rounded-lg border border-[var(--border)] bg-[var(--surface-2)] hover:border-[var(--border-strong)] flex items-center justify-center transition"
          >
            <span
              className="w-4 h-4 rounded-full border border-black/25 flex items-center justify-center overflow-hidden"
              style={{
                background: `linear-gradient(135deg, ${current.swatches[0]} 50%, ${current.swatches[2]} 50%)`,
              }}
            />
          </button>
        </Tooltip>
      ) : (
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="cd-well w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg text-xs hover:border-[var(--border-strong)] transition"
        >
          <span className="inline-flex items-center gap-2 min-w-0">
            <span className="inline-flex items-center -space-x-1 shrink-0" aria-hidden="true">
              {current.swatches.map((hex, i) => (
                <span
                  key={i}
                  className="w-3 h-3 rounded-full border border-black/20"
                  style={{ backgroundColor: hex }}
                />
              ))}
            </span>
            <span className="font-medium text-[var(--ink)] truncate">{current.name}</span>
          </span>
          <span className="inline-flex items-center gap-1 text-[var(--muted)] shrink-0">
            <Palette className="w-3.5 h-3.5" />
            <ChevronUp className={`w-3.5 h-3.5 transition-transform ${open ? '' : 'rotate-180'}`} />
          </span>
        </button>
      )}

      {open && (
        <div
          className={`absolute ${
            placement === 'up'
              ? compact
                ? 'bottom-0 left-full ml-2.5'
                : 'bottom-full left-0 mb-2'
              : 'top-full right-0 mt-2'
          } w-64 max-w-[calc(100vw-5rem)] max-h-[480px] overflow-y-auto cd-card rounded-xl p-2 space-y-2 z-[90]`}
          style={{ boxShadow: 'var(--shadow-modal)' }}
        >
          {onSelectFontSize && (
            <div className="space-y-1.5 pb-2 border-b border-[var(--border)]">
              <div className="px-2 pt-1 flex items-center justify-between text-[10px] font-mono uppercase tracking-wider text-[var(--muted)] font-semibold">
                <span className="inline-flex items-center gap-1.5">
                  <Type className="w-3 h-3" /> Font Size
                </span>
                <span className="text-[var(--accent-ink)] normal-case font-medium">
                  {currentFont.label}
                </span>
              </div>
              <div className="grid grid-cols-4 gap-1 px-1">
                {FONT_SIZES.map((f) => {
                  const active = f.id === fontSize;
                  return (
                    <button
                      key={f.id}
                      type="button"
                      onClick={() => onSelectFontSize(f.id)}
                      aria-pressed={active}
                      className="px-1.5 py-1.5 rounded-lg border text-[11px] font-mono font-medium transition"
                      style={
                        active
                          ? {
                              background: 'var(--accent)',
                              borderColor: 'var(--accent)',
                              color: 'var(--accent-fg)',
                            }
                          : {
                              background: 'var(--surface-2)',
                              borderColor: 'var(--border)',
                              color: 'var(--ink-2)',
                            }
                      }
                    >
                      {f.shortLabel}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div className="space-y-0.5">
            <div className="px-2 py-1 text-[10px] font-mono uppercase tracking-wider text-[var(--muted)] font-semibold flex items-center gap-1.5">
              <Sun className="w-3 h-3" /> Light Themes
            </div>
            {lightThemes.map(renderRow)}
          </div>
          <div className="border-t border-[var(--border)] pt-2 space-y-0.5">
            <div className="px-2 py-1 text-[10px] font-mono uppercase tracking-wider text-[var(--muted)] font-semibold flex items-center gap-1.5">
              <Moon className="w-3 h-3" /> Dark Themes
            </div>
            {darkThemes.map(renderRow)}
          </div>
        </div>
      )}
    </div>
  );
}
