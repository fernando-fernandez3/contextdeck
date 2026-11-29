const REGION_LABEL_MAP: Record<string, string> = {
  'brief-document': 'Project Brief',
  'brief-decisions': 'Governing Decisions',
  'architecture-diagram': 'Architecture Diagram',
  'architecture-excalidraw': 'Architecture Canvas',
  'sessions-graph': 'Session Graph',
  'sessions-detail': 'Session Details',
  'tasks-board': 'Work Board',
  'media-video-player': 'Video Player',
  'media-chapters': 'Video Chapters',
  'media-transcript': 'Video Transcript',
  'media-quiz-runner': 'Mastery Quiz',
  'media-qa-detail': 'Saved Q&A',
  'media-doc': 'Reference Note',
  'media-shelf': 'Reference Material',
  'reference-sheet-drawer': 'Reference Material',
  'notes-inbox-drawer': 'Notes & Agent Inbox',
  'decision-detail-drawer': 'Decision Details',
  'decision-ledger-drawer': 'Decision Ledger',
  'history-drawer': 'Revision History',
  board: 'Visual Board',
  brief: 'Project Brief',
  sessions: 'Sessions',
  decisions: 'Architecture',
  tasks: 'Work Board',
  media: 'Media & Mastery',
};

export function formatRegionLabel(raw?: string | null, fallbackLens?: string): string {
  const key = (raw || fallbackLens || '').trim().toLowerCase();
  if (!key) return 'Workspace';
  if (REGION_LABEL_MAP[key]) return REGION_LABEL_MAP[key];
  return key
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

export function sanitizeRawSnippet(raw: string): string {
  return raw
    // Strip any leaked CSS rules (e.g., Mermaid SVG <style> blocks)
    .replace(/#[a-z0-9_-]+\s*\{[^}]*\}/gi, '')
    .replace(/\.[a-z0-9_-]+\s*\{[^}]*\}/gi, '')
    .replace(/[a-z-]+:\s*[^;{}]+;/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function rectsIntersect(
  a: { x: number; y: number; width: number; height: number },
  b: DOMRect,
): boolean {
  if (b.width === 0 || b.height === 0) return false;
  return !(
    a.x + a.width < b.left ||
    a.x > b.right ||
    a.y + a.height < b.top ||
    a.y > b.bottom
  );
}

function cleanElementText(el: Element): string {
  // Clone without style/script/defs/ignored nodes so CSS or toolbar chrome never leaks
  const clone = el.cloneNode(true) as Element;
  clone
    .querySelectorAll('style, script, defs, [data-cd-ignore], button[aria-hidden="true"]')
    .forEach((n) => n.remove());
  // Preserve line breaks inside Mermaid <foreignObject> HTML labels as clean separators
  clone.querySelectorAll('br').forEach((br) => {
    br.replaceWith(' · ');
  });
  return sanitizeRawSnippet((clone.textContent || '').replace(/\s+/g, ' ').trim());
}

/**
 * Extracts a clean, human-readable label for a user's dragged region box.
 * Never scoops up SVG <style> blocks, Mermaid IDs, or floating zoom/hint overlays.
 */
export function extractRegionTarget(
  box: { x: number; y: number; width: number; height: number },
  regionEl: Element | null,
  regionId: string,
  fallbackLens: string,
): { regionLabel: string; selectedText: string } {
  const humanLabel = formatRegionLabel(regionId, fallbackLens);

  if (!regionEl) {
    return { regionLabel: regionId || fallbackLens, selectedText: '' };
  }

  // 1. Special handling for Mermaid / SVG diagrams: find the actual diagram SVG
  //    (skip tiny Lucide icon SVGs and ReactFlow edge overlays so HTML cards extract cleanly!)
  const diagramSvg =
    regionEl.querySelector('svg[id^="mmd_"]') ||
    regionEl.querySelector('svg[aria-roledescription]') ||
    Array.from(regionEl.querySelectorAll('svg')).find(
      (s) =>
        !s.closest('[data-cd-ignore]') &&
        !s.classList.contains('react-flow__edges') &&
        !s.classList.contains('react-flow__background') &&
        !s.closest('.react-flow__edges') &&
        s.getBoundingClientRect().width > 120,
    );

  if (diagramSvg) {
    const candidates = Array.from(
      diagramSvg.querySelectorAll('.node, .cluster-label, .edgeLabel, g.label'),
    );
    const matchedLabels: string[] = [];
    const seen = new Set<string>();

    for (const node of candidates) {
      if (node.closest('[data-cd-ignore]')) continue;
      const r = node.getBoundingClientRect();
      if (!rectsIntersect(box, r)) continue;
      const txt = cleanElementText(node);
      if (txt && txt.length >= 2 && !seen.has(txt)) {
        seen.add(txt);
        matchedLabels.push(txt);
      }
      if (matchedLabels.length >= 4) break;
    }

    if (matchedLabels.length > 0) {
      return {
        regionLabel: regionId || fallbackLens,
        selectedText: matchedLabels.join(' · ').slice(0, 180),
      };
    }

    // User circled whitespace or arrows inside the diagram — keep it clean and generic!
    return {
      regionLabel: regionId || fallbackLens,
      selectedText: `Selected area in ${humanLabel}`,
    };
  }

  // 2. Normal HTML region: intersect visible content elements inside the box (skipping ignored chrome)
  const leafSelectors = 'h1, h2, h3, h4, p, li, button, blockquote, td, th, span, label';
  const htmlCandidates = Array.from(regionEl.querySelectorAll(leafSelectors));
  const picked: string[] = [];
  const seen = new Set<string>();

  for (const el of htmlCandidates) {
    if (el.closest('[data-cd-ignore], style, script, svg')) continue;
    // Skip container wrappers that hold other matched elements to avoid duplicate concatenations
    if (el.querySelector('p, li, h1, h2, h3, button')) continue;
    const r = el.getBoundingClientRect();
    if (!rectsIntersect(box, r)) continue;
    const txt = cleanElementText(el);
    if (!txt || txt.length < 2) continue;
    if (seen.has(txt)) continue;
    seen.add(txt);
    picked.push(txt);
    if (picked.join(' · ').length > 150 || picked.length >= 4) break;
  }

  if (picked.length > 0) {
    return {
      regionLabel: regionId || fallbackLens,
      selectedText: picked.join(' · ').slice(0, 180),
    };
  }

  return {
    regionLabel: regionId || fallbackLens,
    selectedText: `Selected area in ${humanLabel}`,
  };
}
