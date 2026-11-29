import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { HelpCircle } from 'lucide-react';

interface TooltipProps {
  title?: string;
  content: string;
  impact?: string;
  children: ReactNode;
  placement?: 'top' | 'bottom' | 'right';
  className?: string;
}

export function Tooltip({
  title,
  content,
  impact,
  children,
  placement = 'top',
  className = 'inline-flex',
}: TooltipProps) {
  const triggerRef = useRef<HTMLSpanElement | null>(null);
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<{ top: number; left: number }>({ top: 0, left: 0 });

  useEffect(() => {
    if (!open || !triggerRef.current) return;

    const update = () => {
      if (!triggerRef.current) return;
      const rect = triggerRef.current.getBoundingClientRect();
      const tipW = 280;
      const tipH = 110;
      let top = rect.top - 10;
      let left = rect.left + rect.width / 2;

      if (placement === 'right') {
        left = Math.min(window.innerWidth - tipW - 12, rect.right + 10);
        top = Math.max(96, Math.min(window.innerHeight - 120, rect.top + rect.height / 2));
      } else if (placement === 'bottom' || rect.top < 160) {
        top = rect.bottom + 8;
        left = Math.max(12 + tipW / 2, Math.min(window.innerWidth - 12 - tipW / 2, left));
      } else {
        top = rect.top - 8;
        left = Math.max(12 + tipW / 2, Math.min(window.innerWidth - 12 - tipW / 2, left));
      }

      setCoords({ top, left });
    };

    update();
    window.addEventListener('scroll', update, true);
    window.addEventListener('resize', update);
    return () => {
      window.removeEventListener('scroll', update, true);
      window.removeEventListener('resize', update);
    };
  }, [open, placement]);

  const effectiveBottom =
    placement === 'bottom' ||
    (placement === 'top' && triggerRef.current && triggerRef.current.getBoundingClientRect().top < 140);

  return (
    <span
      ref={triggerRef}
      className={className}
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
      onFocus={() => setOpen(true)}
      onBlur={() => setOpen(false)}
    >
      {children}
      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            role="tooltip"
            className="fixed z-[100] w-[280px] rounded-xl border border-[var(--border-strong)] bg-[var(--surface)] px-3.5 py-2.5 text-left pointer-events-none select-none"
            style={{
              top: coords.top,
              left: coords.left,
              transform:
                placement === 'right'
                  ? 'translate(0, -50%)'
                  : effectiveBottom
                    ? 'translate(-50%, 0)'
                    : 'translate(-50%, -100%)',
              boxShadow: 'var(--shadow-modal)',
            }}
          >
            {title && (
              <div className="text-[11px] font-semibold text-[var(--ink)] mb-1">{title}</div>
            )}
            <p className="text-[11px] text-[var(--ink-2)] leading-relaxed">{content}</p>
            {impact && (
              <p className="mt-1.5 pt-1.5 border-t border-[var(--border)] text-[10px] text-[var(--accent-ink)] leading-snug font-medium">
                {impact}
              </p>
            )}
          </div>,
          document.body,
        )}
    </span>
  );
}

export function InfoHint({
  title,
  content,
  impact,
  placement = 'top',
}: {
  title?: string;
  content: string;
  impact?: string;
  placement?: 'top' | 'bottom' | 'right';
}) {
  return (
    <Tooltip title={title} content={content} impact={impact} placement={placement}>
      <span
        tabIndex={0}
        aria-label={title || 'More info'}
        className="inline-flex items-center justify-center text-[var(--muted)] hover:text-[var(--ink)] transition cursor-help"
      >
        <HelpCircle className="w-3.5 h-3.5" />
      </span>
    </Tooltip>
  );
}
