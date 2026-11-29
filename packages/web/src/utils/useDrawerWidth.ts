import { useCallback, useEffect, useRef, useState } from 'react';

export function useDrawerWidth(
  storageKey: string,
  defaultWidth = 560,
  minWidth = 380,
  maxViewportRatio = 0.88,
) {
  const [width, setWidth] = useState<number>(() => {
    if (typeof window === 'undefined') return defaultWidth;
    try {
      const saved = Number(window.localStorage.getItem(storageKey));
      if (Number.isFinite(saved) && saved >= minWidth) {
        return Math.min(saved, Math.floor(window.innerWidth * maxViewportRatio));
      }
    } catch {
      // ignore storage errors
    }
    return defaultWidth;
  });
  const [resizing, setResizing] = useState(false);
  const startRef = useRef<{ x: number; startWidth: number } | null>(null);
  const hasDraggedRef = useRef(false);

  const onResizeStart = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      startRef.current = { x: e.clientX, startWidth: width };
      hasDraggedRef.current = true;
      setResizing(true);
    },
    [width],
  );

  useEffect(() => {
    if (!resizing) return;

    const onMove = (e: MouseEvent) => {
      if (!startRef.current) return;
      const delta = startRef.current.x - e.clientX;
      const maxWidth = Math.max(minWidth + 100, Math.floor(window.innerWidth * maxViewportRatio));
      const next = Math.max(minWidth, Math.min(maxWidth, Math.round(startRef.current.startWidth + delta)));
      setWidth(next);
    };

    const onUp = () => {
      setResizing(false);
      startRef.current = null;
    };

    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, [resizing, minWidth, maxViewportRatio]);

  useEffect(() => {
    if (!hasDraggedRef.current) return;
    try {
      window.localStorage.setItem(storageKey, String(width));
    } catch {
      // ignore storage errors
    }
  }, [storageKey, width]);

  return { width, resizing, onResizeStart };
}
