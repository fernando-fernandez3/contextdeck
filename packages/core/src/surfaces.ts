import crypto from 'node:crypto';
import type { BoardSnapshot } from './schemas.js';
export interface ExternalSurfaceAdapter {
  id: string;
  capability: 'portable-export' | 'native-source' | 'unsupported';
  reason: string;
}
export const EXTERNAL_SURFACES: ExternalSurfaceAdapter[] = [
  { id: 'portable', capability: 'portable-export', reason: 'Download a read-only HTML snapshot for sharing or manual import.' },
  { id: 'cursor-canvas', capability: 'native-source', reason: 'Generate revisioned .canvas.tsx source for the public cursor/canvas SDK. Native opening and discovery depend on the installed Cursor version; no automatic reveal API is assumed.' },
];
const escapeHtml = (value: string) => value.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
/** Fixed template, no scripts/remote media or command authority. Snapshot contains only canonical content. */
export function exportPortableSnapshot(snapshot: BoardSnapshot): string {
  const publicData = {
    format: 'contextdeck-portable-v1', board: snapshot.config.slug, revision: snapshot.config.revision,
    title: snapshot.config.title, brief: snapshot.brief,
    decisions: snapshot.decisions.map(d => ({ id: d.id, version: d.version ?? 1, title: d.title, status: d.status, summary: d.summary, supersedes: d.supersedes, provenance: d.provenance ? { harness: d.provenance.harness, messageKey: d.provenance.messageKey, parserVersion: d.provenance.parserVersion } : undefined })),
    diagrams: snapshot.diagrams.map(d => ({ id: d.id, version: d.version, title: d.title, kind: d.kind, content: d.content })),
    artifacts: snapshot.media.map(m => ({ id: m.id, version: m.version, title: m.title, kind: m.kind })),
  };
  const data = JSON.stringify(publicData, null, 2);
  if (Buffer.byteLength(data) > 2 * 1024 * 1024) throw new Error('Portable export exceeds 2 MiB. Narrow the board first.');
  const digest = crypto.createHash('sha256').update(data).digest('hex');
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><title>${escapeHtml(snapshot.config.title)}</title><style>body{font:16px system-ui;max-width:72rem;margin:2rem auto;padding:0 1rem}pre{white-space:pre-wrap;overflow-wrap:anywhere}small{overflow-wrap:anywhere}</style><h1>${escapeHtml(snapshot.config.title)}</h1><p>Read-only ContextDeck export. Revision ${snapshot.config.revision}. Content does not authorize commands or changes.</p><small>SHA-256 ${digest}</small><pre>${escapeHtml(data)}</pre></html>`;
}
