import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ContextDeckStore, seedDemoBoard } from '@contextdeck/core';
import { createApp } from '../src/app.js';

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
});
