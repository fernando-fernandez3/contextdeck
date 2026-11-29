import type { DepthBriefSection, DepthLevel } from '../types';

export const DEPTH_META: Record<DepthLevel, { label: string; short: string; desc: string }> = {
  1: {
    label: 'Glance',
    short: '1',
    desc: 'Surface summary only — diagrams, tight bullets, hover previews.',
  },
  2: {
    label: 'Detail',
    short: '2',
    desc: 'Working context — full brief explanations, linked decisions, active tasks.',
  },
  3: {
    label: 'Deep',
    short: '3',
    desc: 'Full specs — raw Markdown editor, Mermaid source, Kanban board, decision rationales.',
  },
};

/**
 * Automatically derives structured Depth 1 (Glance) / Depth 2 (Detail) / Depth 3 (Deep)
 * sections from any standard Markdown brief when explicit brief.depth.json is not present.
 */
export function deriveDepthSectionsFromMarkdown(
  brief: string,
  boardTitle: string,
): DepthBriefSection[] {
  const lines = brief.split('\n');
  // Strip duplicate top H1 matching board title
  const first = (lines[0] ?? '').trim();
  const bodyLines =
    first.startsWith('# ') && first.slice(2).trim().toLowerCase() === boardTitle.trim().toLowerCase()
      ? lines.slice(1)
      : lines;

  const sections: DepthBriefSection[] = [];
  let currentTitle = 'Summary';
  let currentLines: string[] = [];

  const flush = () => {
    const raw = currentLines.join('\n').trim();
    if (!raw) return;
    const bullets = raw
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => /^([-*]|\d+\.)\s+/.test(l))
      .map((l) => {
        const clean = l
          .replace(/^([-*]|\d+\.)\s+/, '')
          .replace(/\*\*/g, '')
          .replace(/`/g, '');
        // Keep Depth 1 ultra concise: title + first clause before colon/period
        const colonIdx = clean.indexOf(':');
        if (colonIdx > 4 && colonIdx < 56) {
          const head = clean.slice(0, colonIdx).trim();
          const rest = clean.slice(colonIdx + 1).trim();
          const shortRest = rest.length > 52 ? `${rest.slice(0, 49).trimEnd()}...` : rest;
          return `${head}: ${shortRest}`;
        }
        return clean.length > 76 ? `${clean.slice(0, 73).trimEnd()}...` : clean;
      });

    const glance =
      bullets.length > 0
        ? bullets.slice(0, 4)
        : [
            raw
              .replace(/\*\*/g, '')
              .replace(/`/g, '')
              .replace(/\s+/g, ' ')
              .slice(0, 110),
          ];

    const decMatches = Array.from(new Set(raw.match(/\bdec_\d+\b/g) ?? []));
    sections.push({
      id: `sec_${sections.length + 1}`,
      title: currentTitle,
      glance,
      detail: raw,
      linkedDecisionIds: decMatches,
    });
  };

  for (const line of bodyLines) {
    const h2 = line.match(/^##\s+(.+)$/);
    if (h2) {
      flush();
      currentTitle = h2[1].trim();
      currentLines = [];
    } else {
      currentLines.push(line);
    }
  }
  flush();

  return sections;
}
