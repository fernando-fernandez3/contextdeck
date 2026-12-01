import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ContextDeckStore, seedDemoBoard } from '@contextdeck/core';
import { createApp } from '../src/app.js';
import { startServer } from '../src/server.js';

function rawPost(
  urlStr: string,
  headers: Record<string, string>,
  body?: string,
): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    const req = http.request(
      {
        hostname: url.hostname,
        port: Number(url.port),
        path: `${url.pathname}${url.search}`,
        method: 'POST',
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
            headers: res.headers,
          });
        });
      },
    );
    req.once('error', reject);
    if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

function rawTcpRequest(
  port: number,
  frames: string | string[],
): Promise<{ status: number; raw: string }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const list = Array.isArray(frames) ? frames : [frames];
    const chunks: Buffer[] = [];
    const finish = () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8');
      const firstLine = raw.split('\r\n')[0] ?? '';
      const match = firstLine.match(/^HTTP\/\d\.\d\s+(\d{3})/);
      resolve({ status: match ? Number(match[1]) : 0, raw });
    };

    const sock = net.createConnection({ host: '127.0.0.1', port }, () => {
      let idx = 0;
      const writeNext = () => {
        if (settled || sock.destroyed || !sock.writable || idx >= list.length) return;
        const ok = sock.write(list[idx++]);
        if (idx < list.length) {
          if (ok) {
            setImmediate(writeNext);
          } else {
            sock.once('drain', writeNext);
          }
        }
      };
      writeNext();
    });

    sock.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    sock.on('end', finish);
    sock.on('close', () => {
      if (chunks.length > 0) finish();
    });
    sock.once('error', (err) => {
      const code = (err as NodeJS.ErrnoException).code;
      if ((code === 'ECONNRESET' || code === 'EPIPE') && chunks.length > 0) {
        finish();
        return;
      }
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

const tmpDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'contextdeck-v4-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tmpDirs.length > 0) {
    await fs.rm(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('v4 visual studio + v0.2 backend integration', () => {
  it('enforces v0.2 auth on all v4 endpoints', async () => {
    const dir = await makeTempDir();
    const store = new ContextDeckStore(dir);
    const slug = await seedDemoBoard(store, 'demo');
    const { app, close } = createApp({ store, port: 4310 });

    try {
      const checks = [
        app.request('http://127.0.0.1:4310/api/runners'),
        app.request('http://127.0.0.1:4310/api/sessions/discover'),
        app.request(`http://127.0.0.1:4310/api/boards/${slug}/annotations`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ kind: 'note', prompt: 'unauth' }),
        }),
        app.request(`http://127.0.0.1:4310/api/boards/${slug}/brief-depth`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sections: [] }),
        }),
        app.request(`http://127.0.0.1:4310/api/boards/${slug}/backfill/run`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        }),
        app.request(`http://127.0.0.1:4310/api/boards/${slug}/hooks/install`, {
          method: 'POST',
        }),
      ];
      const results = await Promise.all(checks);
      for (const res of results) {
        expect(res.status).toBe(401);
      }
    } finally {
      await close();
    }
  });

  it('supports atomic annotations CRUD, rejects path traversal IDs, and persists briefDepth + LIVE_CONTEXT.md', async () => {
    const dir = await makeTempDir();
    const unrelatedDir = await makeTempDir();
    const store = new ContextDeckStore(dir);
    const slug = await seedDemoBoard(store, 'demo');
    const { app, token, close } = createApp({ store, port: 4310 });
    const authJson = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };

    try {
      // 1. Create a pinned note annotation (dispatch: false)
      const createRes = await app.request(`http://127.0.0.1:4310/api/boards/${slug}/annotations`, {
        method: 'POST',
        headers: authJson,
        body: JSON.stringify({
          kind: 'note',
          lens: 'brief',
          selectedText: 'WebSockets',
          regionLabel: 'brief-section',
          prompt: 'Remember heartbeat interval is 20s',
          dispatch: false,
        }),
      });
      expect(createRes.status).toBe(201);
      const created = await createRes.json();
      expect(created.id).toMatch(/^ann_/);
      expect(created.status).toBe('resolved');

      // 2. Patch annotation
      const patchRes = await app.request(
        `http://127.0.0.1:4310/api/boards/${slug}/annotations/${created.id}`,
        {
          method: 'PATCH',
          headers: authJson,
          body: JSON.stringify({ prompt: 'Heartbeat interval is 20s on SSE' }),
        },
      );
      expect(patchRes.status).toBe(200);
      const patched = await patchRes.json();
      expect(patched.prompt).toBe('Heartbeat interval is 20s on SSE');

      // 3. Reject invalid/path-traversal annotation IDs with 400
      const badPatch = await app.request(
        `http://127.0.0.1:4310/api/boards/${slug}/annotations/..%2Fboard`,
        {
          method: 'PATCH',
          headers: authJson,
          body: JSON.stringify({ prompt: 'escape' }),
        },
      );
      expect(badPatch.status).toBe(400);

      // 4. Update depth-layered brief and verify LIVE_CONTEXT.md mirror + snapshot
      const depthRes = await app.request(`http://127.0.0.1:4310/api/boards/${slug}/brief-depth`, {
        method: 'PUT',
        headers: authJson,
        body: JSON.stringify({
          sections: [
            {
              id: 'sec_arch',
              title: 'Core Architecture',
              glance: ['Local-first Git files', 'Strict bearer + cookie auth'],
              detail: 'Full detail markdown for depth 2.',
              deep: 'Deep implementation notes for depth 3.',
              linkedDecisionIds: ['dec_001'],
            },
          ],
        }),
      });
      expect(depthRes.status).toBe(200);

      const snapRes = await app.request(`http://127.0.0.1:4310/api/boards/${slug}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(snapRes.status).toBe(200);
      const snap = await snapRes.json();
      expect(snap.briefDepth).toHaveLength(1);
      expect(snap.briefDepth[0].title).toBe('Core Architecture');
      expect(snap.annotations.some((a: { id: string }) => a.id === created.id)).toBe(true);
      expect(Array.isArray(snap.jobs)).toBe(true);
      expect(Array.isArray(snap.backfillJobs)).toBe(true);

      const liveContext = await fs.readFile(path.join(dir, '.contextdeck', 'LIVE_CONTEXT.md'), 'utf8');
      expect(liveContext).toContain('Core Architecture');
      expect(liveContext).toContain('Local-first Git files');

      // 5. Setting projectPath to an unrelated directory without .contextdeck must NOT create .contextdeck there
      const cfgRes = await app.request(`http://127.0.0.1:4310/api/boards/${slug}/config`, {
        method: 'PATCH',
        headers: authJson,
        body: JSON.stringify({ projectPath: unrelatedDir, autoBackfill: false }),
      });
      expect(cfgRes.status).toBe(200);
      await expect(fs.access(path.join(unrelatedDir, '.contextdeck'))).rejects.toThrow();

      // 6. Delete annotation
      const delRes = await app.request(
        `http://127.0.0.1:4310/api/boards/${slug}/annotations/${created.id}`,
        {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${token}` },
        },
      );
      expect(delRes.status).toBe(200);
      const listAfter = await store.listAnnotations(slug);
      expect(listAfter.some((a) => a.id === created.id)).toBe(false);
    } finally {
      await close();
    }
  });

  it('exposes annotation_list and annotation_resolve over Streamable HTTP MCP', async () => {
    const dir = await makeTempDir();
    const store = new ContextDeckStore(dir);
    const slug = await seedDemoBoard(store, 'demo');
    const ann = await store.createAnnotation(slug, {
      kind: 'question',
      lens: 'brief',
      prompt: 'Why is WAL used?',
      status: 'open',
    });
    const { app, token, close } = createApp({ store, port: 4310 });

    try {
      const mcpHeaders = {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${token}`,
      };

      const listRes = await app.request('http://127.0.0.1:4310/mcp', {
        method: 'POST',
        headers: mcpHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'annotation_list',
            arguments: { board: slug, status: 'open' },
          },
        }),
      });
      expect(listRes.status).toBe(200);
      const listBody = await listRes.text();
      expect(listBody).toContain(ann.id);
      expect(listBody).toContain('Why is WAL used?');

      const resolveRes = await app.request('http://127.0.0.1:4310/mcp', {
        method: 'POST',
        headers: mcpHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'annotation_resolve',
            arguments: {
              board: slug,
              id: ann.id,
              status: 'answered',
              response: 'WAL enables concurrent readers without blocking writers.',
            },
          },
        }),
      });
      expect(resolveRes.status).toBe(200);

      const updated = (await store.listAnnotations(slug)).find((a) => a.id === ann.id);
      expect(updated?.status).toBe('answered');
      expect(updated?.response).toContain('concurrent readers');
    } finally {
      await close();
    }
  });

  it('persists projectPath/autoBackfill on createBoard, clears annotation error via null, and enforces 400/404/413 + symlink guards', async () => {
    const dir = await makeTempDir();
    const externalDir = await makeTempDir();
    const escapeTarget = await makeTempDir();
    // Create a symlinked .contextdeck pointing outside externalDir
    await fs.symlink(escapeTarget, path.join(externalDir, '.contextdeck'));

    const store = new ContextDeckStore(dir);
    const createdBoard = await store.createBoard({
      title: 'Project Board',
      slug: 'proj-board',
      projectPath: externalDir,
      autoBackfill: true,
    });
    expect(createdBoard.projectPath).toBe(externalDir);
    expect(createdBoard.autoBackfill).toBe(true);

    const { app, token, close } = createApp({ store, port: 4310 });
    const authJson = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };

    try {
      // 1. Symlinked .contextdeck in projectPath must NOT receive LIVE_CONTEXT.md
      const written = await store.writeLiveContextMirror('proj-board');
      expect(written.some((p) => p.includes(escapeTarget))).toBe(false);
      await expect(fs.stat(path.join(escapeTarget, 'LIVE_CONTEXT.md'))).rejects.toThrow();

      // 2. PATCH annotation clears error via error: null
      const q = await store.createAnnotation('proj-board', {
        kind: 'question',
        lens: 'brief',
        prompt: 'Will error clear?',
        status: 'error',
      });
      await store.updateAnnotation('proj-board', q.id, { status: 'error', error: 'Previous error' });
      const clearRes = await app.request(
        `http://127.0.0.1:4310/api/boards/proj-board/annotations/${q.id}`,
        {
          method: 'PATCH',
          headers: authJson,
          body: JSON.stringify({ status: 'answered', response: 'Fixed!', error: null }),
        },
      );
      expect(clearRes.status).toBe(200);
      const cleared = await clearRes.json();
      expect(cleared.error).toBeUndefined();
      expect(cleared.response).toBe('Fixed!');

      // 3. Oversized (>1MB) and malformed JSON on optional-body v4 POST routes must NOT be swallowed
      const bigBody = JSON.stringify({ reason: 'x'.repeat(1_200_000) });
      for (const routePath of [
        '/api/boards/proj-board/backfill/run',
        '/api/boards/proj-board/sessions/discover-link',
        `/api/boards/proj-board/annotations/${q.id}/dispatch`,
      ]) {
        const res413 = await app.request(`http://127.0.0.1:4310${routePath}`, {
          method: 'POST',
          headers: authJson,
          body: bigBody,
        });
        expect(res413.status).toBe(413);

        const res400 = await app.request(`http://127.0.0.1:4310${routePath}`, {
          method: 'POST',
          headers: authJson,
          body: '{malformed',
        });
        expect(res400.status).toBe(400);
      }

      // 4. Dispatching a missing annotation returns 404; dispatching a note returns 400
      const missingDispatch = await app.request(
        'http://127.0.0.1:4310/api/boards/proj-board/annotations/ann_missing01/dispatch',
        { method: 'POST', headers: { Authorization: `Bearer ${token}` } },
      );
      expect(missingDispatch.status).toBe(404);

      const note = await store.createAnnotation('proj-board', {
        kind: 'note',
        lens: 'brief',
        prompt: 'Personal note',
      });
      const noteDispatch = await app.request(
        `http://127.0.0.1:4310/api/boards/proj-board/annotations/${note.id}/dispatch`,
        { method: 'POST', headers: { Authorization: `Bearer ${token}` } },
      );
      expect(noteDispatch.status).toBe(400);

      // 5. Missing session cli-sync returns 404 (not 500)
      const missingCliSync = await app.request(
        'http://127.0.0.1:4310/api/boards/proj-board/sessions/sess_missing01/cli-sync',
        { method: 'POST', headers: { Authorization: `Bearer ${token}` } },
      );
      expect(missingCliSync.status).toBe(404);

      // 6. PATCH decision updates LIVE_CONTEXT.md mirror
      const dec = await store.recordDecision('proj-board', {
        title: 'Original Decision',
        status: 'proposed',
      });
      const patchDec = await app.request(
        `http://127.0.0.1:4310/api/boards/proj-board/decisions/${dec.id}`,
        {
          method: 'PATCH',
          headers: authJson,
          body: JSON.stringify({ status: 'accepted', summary: 'Accepted via PATCH', expectedVersion: dec.version ?? 1 }),
        },
      );
      expect(patchDec.status).toBe(200);
      const mirror = await fs.readFile(path.join(dir, '.contextdeck', 'LIVE_CONTEXT.md'), 'utf8');
      expect(mirror).toContain('Accepted via PATCH');
    } finally {
      await close();
    }
  });

  it('handles real TCP HTTP empty-body POST without Content-Type while enforcing 415/413/400 on non-empty bodies', async () => {
    const dir = await makeTempDir();
    const fixtureHome = await makeTempDir();
    const store = new ContextDeckStore(dir);
    await store.createBoard({ title: 'Clean HTTP Test', slug: 'clean-http' });
    const slug = 'clean-http';
    const port = await getFreePort();
    const srv = await startServer({
      deckDir: store.deckDir,
      projectRoot: dir,
      homeDir: fixtureHome,
      host: '127.0.0.1',
      port,
    });

    try {
      const endpoint = `${srv.url}/api/boards/${slug}/backfill/run`;

      // 1. Real TCP empty POST with NO Content-Type header (Content-Length: 0) succeeds
      const emptyNoCt = await rawPost(endpoint, {
        Authorization: `Bearer ${srv.token}`,
        'Content-Length': '0',
      });
      expect(emptyNoCt.status).toBe(200);
      const emptyBody = JSON.parse(emptyNoCt.body) as {
        jobs: Array<{ targetType: string }>;
        writtenMirrors: string[];
      };
      expect(emptyBody.writtenMirrors.length).toBeGreaterThan(0);
      expect(emptyBody.jobs[0]?.targetType).toBe('live_context');

      // 2. Real TCP empty POST with Content-Type: application/json also succeeds
      const emptyJsonCt = await fetch(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${srv.token}`,
          'Content-Type': 'application/json',
        },
      });
      expect(emptyJsonCt.status).toBe(200);

      // 3. Real TCP non-empty POST with NO Content-Type header at all is rejected with 415
      const nonEmptyPayload = JSON.stringify({ reason: 'missing content type' });
      const nonEmptyNoCt = await rawPost(
        endpoint,
        {
          Authorization: `Bearer ${srv.token}`,
          'Content-Length': String(Buffer.byteLength(nonEmptyPayload)),
        },
        nonEmptyPayload,
      );
      expect(nonEmptyNoCt.status).toBe(415);

      // 4. Real TCP non-empty POST with text/plain Content-Type is rejected with 415
      const wrongCt = await fetch(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${srv.token}`,
          'Content-Type': 'text/plain',
        },
        body: JSON.stringify({ reason: 'wrong content type' }),
      });
      expect(wrongCt.status).toBe(415);

      // 5. Real TCP malformed JSON POST is rejected with 400
      const malformed = await fetch(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${srv.token}`,
          'Content-Type': 'application/json',
        },
        body: '{malformed',
      });
      expect(malformed.status).toBe(400);

      // 6. Real TCP oversized (>1MB) JSON POST is rejected with 413 and sends Connection: close
      // so HTTP/1.1 keep-alive clients do not hit ECONNRESET on the subsequent request.
      const hostHeader = `127.0.0.1:${port}`;
      const oversized = await rawTcpRequest(port, [
        `POST /api/boards/${slug}/backfill/run HTTP/1.1\r\n` +
          `Host: ${hostHeader}\r\n` +
          `Authorization: Bearer ${srv.token}\r\n` +
          `Content-Type: application/json\r\n` +
          `Content-Length: 1200000\r\n` +
          `Connection: keep-alive\r\n\r\n`,
        '{"reason":"' + 'x'.repeat(32_768),
      ]);
      expect(oversized.status).toBe(413);
      expect(oversized.raw.toLowerCase()).toContain('connection: close');

      // 7. Chunked 0-byte POST with no Content-Type succeeds (200)
      const chunkedEmpty = await rawTcpRequest(
        port,
        `POST /api/boards/${slug}/backfill/run HTTP/1.1\r\n` +
          `Host: ${hostHeader}\r\n` +
          `Authorization: Bearer ${srv.token}\r\n` +
          `Transfer-Encoding: chunked\r\n` +
          `Connection: close\r\n\r\n` +
          `0\r\n\r\n`,
      );
      expect(chunkedEmpty.status).toBe(200);

      // 8. Chunked non-empty POST with no Content-Type is rejected with 415
      const chunkedPayload = JSON.stringify({ reason: 'chunked without ct' });
      const chunkedNonEmpty = await rawTcpRequest(
        port,
        `POST /api/boards/${slug}/backfill/run HTTP/1.1\r\n` +
          `Host: ${hostHeader}\r\n` +
          `Authorization: Bearer ${srv.token}\r\n` +
          `Transfer-Encoding: chunked\r\n` +
          `Connection: close\r\n\r\n` +
          `${Buffer.byteLength(chunkedPayload).toString(16)}\r\n${chunkedPayload}\r\n0\r\n\r\n`,
      );
      expect(chunkedNonEmpty.status).toBe(415);

      // 9. Chunked >1MB POST with no Content-Type is rejected with 413
      const chunk64k = 'a'.repeat(65_536);
      const chunkFrame = `${Buffer.byteLength(chunk64k).toString(16)}\r\n${chunk64k}\r\n`;
      const chunkedOversized = await rawTcpRequest(port, [
        `POST /api/boards/${slug}/backfill/run HTTP/1.1\r\n` +
          `Host: ${hostHeader}\r\n` +
          `Authorization: Bearer ${srv.token}\r\n` +
          `Transfer-Encoding: chunked\r\n` +
          `Connection: close\r\n\r\n`,
        ...Array.from({ length: 18 }, () => chunkFrame),
        '0\r\n\r\n',
      ]);
      expect(chunkedOversized.status).toBe(413);

      // 10. Bare POST with no Content-Length / Transfer-Encoding / Content-Type succeeds (200)
      const barePost = await rawTcpRequest(
        port,
        `POST /api/boards/${slug}/backfill/run HTTP/1.1\r\n` +
          `Host: ${hostHeader}\r\n` +
          `Authorization: Bearer ${srv.token}\r\n` +
          `Connection: close\r\n\r\n`,
      );
      expect(barePost.status).toBe(200);

      // 11. Strict schema validation rejects string boolean coercion & invalid parentSessionId
      const badBoolBackfill = await fetch(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${srv.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ pushToCliSessions: 'false' }),
      });
      expect(badBoolBackfill.status).toBe(400);

      const badDiscoverLink = await fetch(`${srv.url}/api/boards/${slug}/sessions/discover-link`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${srv.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ parentSessionId: '../../etc/passwd', externalRefs: ['nonexistent'] }),
      });
      expect(badDiscoverLink.status).toBe(400);

      // 12. Real TCP empty POSTs across discover-link, dispatch, and sessions/:id/sync + 415 on sync text/plain
      const sess = await store.registerSession(slug, { title: 'HTTP Sync Session', harness: 'codex' });
      const note = await store.createAnnotation(slug, {
        kind: 'note',
        lens: 'brief',
        prompt: 'Note cannot be dispatched',
      });

      const emptySync = await rawPost(`${srv.url}/api/boards/${slug}/sessions/${sess.id}/sync`, {
        Authorization: `Bearer ${srv.token}`,
        'Content-Length': '0',
      });
      expect(emptySync.status).toBe(200);

      const syncWrongCt = await fetch(`${srv.url}/api/boards/${slug}/sessions/${sess.id}/sync`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${srv.token}`,
          'Content-Type': 'text/plain',
        },
        body: 'not json',
      });
      expect(syncWrongCt.status).toBe(415);

      const emptyDispatchNote = await rawPost(
        `${srv.url}/api/boards/${slug}/annotations/${note.id}/dispatch`,
        {
          Authorization: `Bearer ${srv.token}`,
          'Content-Length': '0',
        },
      );
      // Passes readOptionalJson and hits business validation (400), not 415
      expect(emptyDispatchNote.status).toBe(400);

      // P1 #4: Empty discover-link must reject with 400 (explicit externalRefs required) rather than auto-linking random sessions
      const emptyDiscoverLink = await rawPost(`${srv.url}/api/boards/${slug}/sessions/discover-link`, {
        Authorization: `Bearer ${srv.token}`,
        'Content-Length': '0',
      });
      expect(emptyDiscoverLink.status).toBe(400);
    } finally {
      await srv.close();
    }
  });
});
