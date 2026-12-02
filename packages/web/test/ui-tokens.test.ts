import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC_DIR = path.resolve(import.meta.dirname, '../src');
const CSS_PATH = path.join(SRC_DIR, 'index.css');

function listTsxFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listTsxFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.tsx')) {
      out.push(full);
    }
  }
  return out;
}

describe('UI CSS tokens, button classes & interaction guards', () => {
  const css = fs.readFileSync(CSS_PATH, 'utf8');
  const definedCdClasses = new Set(
    Array.from(css.matchAll(/\.(cd-[a-z0-9-]+)\b/g)).map((m) => m[1]),
  );
  const tsxFiles = listTsxFiles(SRC_DIR);

  it('every cd-* class referenced in TSX is defined in index.css (prevents dead classes like cd-btn)', () => {
    const unknown: string[] = [];
    for (const file of tsxFiles) {
      const content = fs.readFileSync(file, 'utf8');
      const rel = path.relative(SRC_DIR, file);
      const lines = content.split('\n');
      lines.forEach((line, idx) => {
        if (!line.includes('cd-')) return;
        // Skip data-cd-* attributes and CSS custom properties (--cd-*)
        const sanitized = line.replace(/(?:data-|--)(cd-[a-z0-9-]+)/g, '');
        for (const match of sanitized.matchAll(/\b(cd-[a-z0-9-]+)\b/g)) {
          const cls = match[1];
          if (!definedCdClasses.has(cls)) {
            unknown.push(`${rel}:${idx + 1} uses undefined class "${cls}"`);
          }
        }
      });
    }
    expect(unknown).toEqual([]);
  });

  it('components use CSS theme tokens instead of hardcoded dark-only zinc/slate/neutral/indigo palette classes', () => {
    const offenders: string[] = [];
    const forbidden =
      /\b(?:bg|text|border)-(?:zinc|slate|neutral)-\d{2,3}\b|\b(?:bg|text)-indigo-\d{2,3}\b/g;
    for (const file of tsxFiles) {
      const content = fs.readFileSync(file, 'utf8');
      const rel = path.relative(SRC_DIR, file);
      const lines = content.split('\n');
      lines.forEach((line, idx) => {
        const matches = line.match(forbidden);
        if (matches) {
          offenders.push(`${rel}:${idx + 1} has hardcoded palette token(s): ${matches.join(', ')}`);
        }
      });
    }
    expect(offenders).toEqual([]);
  });

  it('outside-click dismiss handlers use capture-phase pointerdown (not bubble-phase mousedown blocked by ReactFlow)', () => {
    const offenders: string[] = [];
    const bubbleMouseDown = /(?:document|window)\.addEventListener\(\s*['"]mousedown['"]/g;
    for (const file of tsxFiles) {
      const content = fs.readFileSync(file, 'utf8');
      const rel = path.relative(SRC_DIR, file);
      const lines = content.split('\n');
      lines.forEach((line, idx) => {
        if (bubbleMouseDown.test(line)) {
          offenders.push(
            `${rel}:${idx + 1} uses bubble-phase mousedown; use window.addEventListener('pointerdown', fn, true)`,
          );
        }
        bubbleMouseDown.lastIndex = 0;
      });
    }
    expect(offenders).toEqual([]);
  });
});
