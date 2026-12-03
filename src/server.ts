import http from 'node:http';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { V2Store } from './store.js';
import { AutoSyncWatcher, type SyncEvent } from './watcher.js';
import { readRepoFileSnippet } from './scanner.js';
import { detectVideoPlugin, generateBoardExplainerVideo } from './video-plugin.js';
import { answerAnnotationWithCli, detectInstalledCli } from './synthesizer.js';
import { parsePackUpdate, renderContextPackWithProtocol } from './pack.js';
import type { AnnotationKind } from './schema.js';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.json': 'application/json; charset=utf-8',
  '.mp4': 'video/mp4',
  '.woff2': 'font/woff2',
};

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, any>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.byteLength;
    if (size > 1024 * 1024) throw new Error('Payload too large');
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? (JSON.parse(raw) as Record<string, any>) : {};
}

function isLoopbackHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return true;
  const hostname = hostHeader.split(':')[0]?.toLowerCase();
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]';
}

function isAllowedOrigin(originHeader: string | undefined): boolean {
  if (!originHeader) return true; // non-browser / curl / same-origin without Origin header
  try {
    const u = new URL(originHeader);
    return u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]';
  } catch {
    return false;
  }
}

export async function startV2Server(options: {
  store: V2Store;
  port?: number;
  host?: string;
  watch?: boolean;
}): Promise<{ server: http.Server; watcher: AutoSyncWatcher; port: number; close: () => Promise<void> }> {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 4310;
  const watcher = new AutoSyncWatcher(options.store);
  if (options.watch !== false) {
    await watcher.startAll();
  }

  const webDistDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'web');
  const sseClients = new Set<http.ServerResponse>();

  const broadcast = (ev: SyncEvent) => {
    const frame = `data: ${JSON.stringify(ev)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(frame);
      } catch {
        sseClients.delete(res);
      }
    }
  };
  watcher.subscribe(broadcast);

  const server = http.createServer(async (req, res) => {
    try {
      // Loopback Host & Origin security guard (prevents DNS rebinding & cross-origin browser CSRF)
      if (!isLoopbackHost(req.headers.host)) {
        return sendJson(res, 403, { error: 'Forbidden host header.' });
      }
      const method = req.method ?? 'GET';
      if (method !== 'GET' && method !== 'HEAD' && !isAllowedOrigin(req.headers.origin)) {
        return sendJson(res, 403, { error: 'Cross-origin write blocked.' });
      }

      const url = new URL(req.url ?? '/', `http://${host}:${port}`);
      const pathname = decodeURIComponent(url.pathname);

      // --- SSE Live Auto-Sync Stream ---
      if (method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write(`data: ${JSON.stringify({ type: 'connected', timestamp: new Date().toISOString() })}\n\n`);
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      // --- Capabilities ---
      if (method === 'GET' && pathname === '/api/capabilities') {
        const [cli, video] = await Promise.all([detectInstalledCli('auto'), Promise.resolve(detectVideoPlugin())]);
        sendJson(res, 200, {
          synthesizerCli: cli ?? 'static-git',
          videoPlugin: { available: video.available, reason: video.reason },
        });
        return;
      }

      // --- List Boards ---
      if (method === 'GET' && pathname === '/api/boards') {
        const boards = await options.store.listBoards();
        sendJson(res, 200, { boards });
        return;
      }

      // --- Board-specific routes ---
      const boardMatch = pathname.match(/^\/api\/boards\/([a-z0-9-]+)(?:\/(.*))?$/);
      if (boardMatch) {
        const slug = boardMatch[1]!;
        const sub = boardMatch[2] ?? '';

        if (method === 'GET' && sub === '') {
          const dossier = await options.store.getDossier(slug);
          if (!dossier) return sendJson(res, 404, { error: `Board "${slug}" not found.` });
          sendJson(res, 200, { dossier, syncing: watcher.isSyncing(slug) });
          return;
        }

        if (method === 'POST' && sub === 'sync') {
          const dossier = await options.store.getDossier(slug);
          if (!dossier) return sendJson(res, 404, { error: `Board "${slug}" not found.` });
          const body = await readJsonBody(req);
          const backend = body.fast ? 'static' : 'auto';
          void watcher.triggerSync(slug, dossier.repoPath, 'manual', backend);
          sendJson(res, 202, { ok: true, syncing: true });
          return;
        }

        if (method === 'POST' && sub === 'visited') {
          const updated = await options.store.markVisited(slug);
          sendJson(res, 200, { dossier: updated });
          return;
        }

        if (method === 'POST' && sub === 'decisions') {
          const body = await readJsonBody(req);
          const updated = await options.store.recordDecision(slug, {
            title: String(body.title ?? ''),
            choice: String(body.choice ?? body.title ?? ''),
            rationale: String(body.rationale ?? 'Recorded from ContextDeck Dossier.'),
            tradeoff: body.tradeoff ? String(body.tradeoff) : undefined,
            source: 'human',
            linkedNodeIds: Array.isArray(body.linkedNodeIds) ? body.linkedNodeIds : [],
            resolvesQuestionId: body.resolvesQuestionId ? String(body.resolvesQuestionId) : undefined,
          });
          broadcast({ type: 'board-updated', slug, revision: updated.revision, timestamp: new Date().toISOString() });
          sendJson(res, 200, { dossier: updated });
          return;
        }

        if (method === 'POST' && sub === 'questions') {
          const body = await readJsonBody(req);
          const updated = await options.store.recordQuestion(slug, {
            question: String(body.question ?? ''),
            context: body.context ? String(body.context) : undefined,
            options: Array.isArray(body.options) ? body.options : [],
            askedBy: 'human',
          });
          broadcast({ type: 'board-updated', slug, revision: updated.revision, timestamp: new Date().toISOString() });
          sendJson(res, 200, { dossier: updated });
          return;
        }

        if (method === 'GET' && sub === 'pack') {
          const dossier = await options.store.getDossier(slug);
          if (!dossier) return sendJson(res, 404, { error: `Board "${slug}" not found.` });
          sendJson(res, 200, { markdown: renderContextPackWithProtocol(dossier, true) });
          return;
        }

        if (method === 'POST' && sub === 'pack/apply') {
          const body = await readJsonBody(req);
          const raw = typeof body.payload === 'string' ? body.payload : JSON.stringify(body);
          const parsed = parsePackUpdate(raw);
          const updated = await options.store.applyPackUpdate(slug, parsed);
          broadcast({ type: 'board-updated', slug, revision: updated.revision, timestamp: new Date().toISOString() });
          sendJson(res, 200, { dossier: updated });
          return;
        }

        // --- 2-Way Inline Annotations (Note / Ask Q&A / Request Change) ---
        if (method === 'POST' && sub === 'annotations') {
          const body = await readJsonBody(req);
          const kind = (['note', 'question', 'change'].includes(String(body.kind))
            ? String(body.kind)
            : 'note') as AnnotationKind;
          const { dossier, annotation } = await options.store.addAnnotation(slug, {
            kind,
            page: body.page === 'learn' ? 'learn' : 'state',
            targetLabel: String(body.targetLabel ?? 'Dossier'),
            selectedText: String(body.selectedText ?? ''),
            comment: String(body.comment ?? ''),
          });

          // Automatically route Q&A / Request Change to local CLI failover when requested
          if ((kind === 'question' || kind === 'change') && body.autoAnswer !== false) {
            await options.store.updateAnnotation(slug, annotation.id, { status: 'running' });
            broadcast({
              type: 'board-updated',
              slug,
              message: `Answering inline ${kind}...`,
              timestamp: new Date().toISOString(),
            });
            void answerAnnotationWithCli(dossier, annotation, 'auto', options.store.homeDir)
              .then(async ({ answer, answeredBy }) => {
                await options.store.updateAnnotation(slug, annotation.id, {
                  status: 'answered',
                  answer,
                  answeredBy,
                });
                broadcast({
                  type: 'board-updated',
                  slug,
                  message: `Answered inline ${kind} via ${answeredBy}`,
                  timestamp: new Date().toISOString(),
                });
              })
              .catch(async (err) => {
                await options.store.updateAnnotation(slug, annotation.id, {
                  status: 'open',
                  answer: err instanceof Error ? err.message : String(err),
                });
                broadcast({ type: 'board-updated', slug, timestamp: new Date().toISOString() });
              });
          } else {
            broadcast({ type: 'board-updated', slug, timestamp: new Date().toISOString() });
          }

          const latest = (await options.store.getDossier(slug)) ?? dossier;
          sendJson(res, 200, { dossier: latest, annotation });
          return;
        }

        const annMatch = sub.match(/^annotations\/([a-zA-Z0-9_-]+)\/(resolve|ask)$/);
        if (method === 'POST' && annMatch) {
          const [, annId, action] = annMatch;
          if (action === 'resolve') {
            const updated = await options.store.updateAnnotation(slug, annId!, { status: 'resolved' });
            broadcast({ type: 'board-updated', slug, timestamp: new Date().toISOString() });
            sendJson(res, 200, { dossier: updated });
            return;
          }
          if (action === 'ask') {
            const dossier = await options.store.getDossier(slug);
            const ann = dossier?.annotations.find((a) => a.id === annId);
            if (!dossier || !ann) return sendJson(res, 404, { error: 'Annotation not found.' });
            const running = await options.store.updateAnnotation(slug, ann.id, { status: 'running' });
            broadcast({ type: 'board-updated', slug, timestamp: new Date().toISOString() });
            void answerAnnotationWithCli(dossier, ann, 'auto', options.store.homeDir).then(async ({ answer, answeredBy }) => {
              await options.store.updateAnnotation(slug, ann.id, { status: 'answered', answer, answeredBy });
              broadcast({ type: 'board-updated', slug, timestamp: new Date().toISOString() });
            });
            sendJson(res, 202, { dossier: running });
            return;
          }
        }

        if (method === 'POST' && sub === 'mastery') {
          const body = await readJsonBody(req);
          const updated = await options.store.markMasteryAnswer(
            slug,
            String(body.checkId ?? ''),
            Number(body.selectedIndex),
          );
          sendJson(res, 200, { dossier: updated });
          return;
        }

        if (method === 'POST' && sub === 'video') {
          const dossier = await options.store.getDossier(slug);
          if (!dossier) return sendJson(res, 404, { error: `Board "${slug}" not found.` });
          const caps = detectVideoPlugin();
          if (!caps.available) return sendJson(res, 400, { error: caps.reason ?? 'Video plugin unavailable.' });
          void generateBoardExplainerVideo(options.store, slug)
            .then(() =>
              broadcast({
                type: 'board-updated',
                slug,
                message: 'Explainer video ready',
                timestamp: new Date().toISOString(),
              }),
            )
            .catch((err) =>
              broadcast({
                type: 'sync-error',
                slug,
                message: err instanceof Error ? err.message : String(err),
                timestamp: new Date().toISOString(),
              }),
            );
          sendJson(res, 202, { ok: true, status: 'rendering' });
          return;
        }

        if (method === 'GET' && sub === 'file') {
          const relPath = url.searchParams.get('path') ?? '';
          const dossier = await options.store.getDossier(slug);
          if (!dossier) return sendJson(res, 404, { error: `Board "${slug}" not found.` });
          const snippet = await readRepoFileSnippet(dossier.repoPath, relPath, 100, dossier.extraRepos);
          if (!snippet) return sendJson(res, 404, { error: 'File not found in repo.' });
          sendJson(res, 200, snippet);
          return;
        }
      }

      // --- Media Range Streaming (1080p MP4 Explainer Videos + Posters) ---
      const mediaMatch = pathname.match(/^\/media\/([a-z0-9-]+)\/([a-zA-Z0-9._-]+)$/);
      if (method === 'GET' && mediaMatch) {
        const [, slug, fileName] = mediaMatch;
        const filePath = path.join(options.store.mediaDir(slug!), fileName!);
        if (!fsSync.existsSync(filePath)) {
          res.writeHead(404);
          res.end('Not found');
          return;
        }
        const stat = await fs.stat(filePath);
        const ext = path.extname(filePath).toLowerCase();
        const contentType = MIME[ext] ?? 'application/octet-stream';
        const range = req.headers.range;
        if (range) {
          const match = range.match(/bytes=(\d*)-(\d*)/);
          const start = match?.[1] ? parseInt(match[1], 10) : 0;
          const end = match?.[2] ? parseInt(match[2], 10) : stat.size - 1;
          res.writeHead(206, {
            'Content-Range': `bytes ${start}-${end}/${stat.size}`,
            'Accept-Ranges': 'bytes',
            'Content-Length': end - start + 1,
            'Content-Type': contentType,
          });
          fsSync.createReadStream(filePath, { start, end }).pipe(res);
          return;
        }
        res.writeHead(200, {
          'Content-Length': stat.size,
          'Accept-Ranges': 'bytes',
          'Content-Type': contentType,
        });
        fsSync.createReadStream(filePath).pipe(res);
        return;
      }

      // --- Static Web UI ---
      if (method === 'GET' && !pathname.startsWith('/api/')) {
        const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        let target = path.resolve(webDistDir, rel);
        if (!target.startsWith(webDistDir) || !fsSync.existsSync(target) || fsSync.statSync(target).isDirectory()) {
          target = path.join(webDistDir, 'index.html');
        }
        if (fsSync.existsSync(target)) {
          const ext = path.extname(target).toLowerCase();
          res.writeHead(200, { 'Content-Type': MIME[ext] ?? 'application/octet-stream' });
          fsSync.createReadStream(target).pipe(res);
          return;
        }
      }

      res.writeHead(404);
      res.end('Not found');
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  await new Promise<void>((resolve) => server.listen(port, host, resolve));
  const actualPort = (server.address() as { port: number }).port;

  return {
    server,
    watcher,
    port: actualPort,
    close: async () => {
      watcher.close();
      for (const client of sseClients) client.end();
      sseClients.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
