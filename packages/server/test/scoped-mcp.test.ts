import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ContextDeckStore } from '@contextdeck/core';
import { createContextDeckMcpServer } from '../src/mcp.js';
import { ScopedMcpStore } from '../src/scoped-mcp.js';

it('keeps tools, resources, sessions and relations inside the fixed enrolled board', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'scoped-mcp-'));
  const base = new ContextDeckStore(root); const one = await base.createBoard({ slug: 'one', title: 'One' });
  await base.createBoard({ slug: 'two', title: 'Private Other Board', setAsDefault: true });
  const foreign = await base.registerSession('two', { title: 'Private Other Session', externalRef: 'other-ref', harness: 'grok' });
  const local = await base.registerSession('one', { title: 'Local' });
  let enrolled = true;
  const store = new ScopedMcpStore({ deckDir: base.deckDir, projectRoot: root }, { board: 'one', boardId: one.id, run: async fn => { if (!enrolled) throw new Error('Enrollment revoked'); return fn(); } });
  const server = createContextDeckMcpServer(store, 'one');
  const client = new Client({ name: 'fixture', version: '1' });
  const [c, s] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([client.connect(c), server.connect(s)]);
    const call = (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args });
    const list: any = await call('board_list');
    expect(JSON.parse(list.content[0].text).boards.map((b: any) => b.slug)).toEqual(['one']);
    expect(client.getServerCapabilities()?.resources?.subscribe).not.toBe(true);
    const snapshot = await client.readResource({ uri: 'contextdeck://snapshot' });
    expect(snapshot.contents[0].text).not.toContain('Private Other');
    for (const [name, args] of [
      ['board_get_brief', { board: 'two' }], ['board_get_brief', { board: 'one', sessionId: foreign.id }],
      ['session_register', { title: 'X', id: foreign.id }], ['session_register', { title: 'X', externalRef: 'other-ref', harness: 'grok' }],
      ['session_register', { title: 'X', parentSessionId: foreign.id }], ['session_register', { title: 'X', relatedSessionIds: [foreign.id] }],
      ['session_update', { sessionId: local.id, parentSessionId: foreign.id }],
      ['task_upsert', { title: 'X', linkedSessionIds: [foreign.id] }],
      ['decision_record', { title: 'X', board: 'two' }], ['decision_record', { title: 'X', board: 'one', sessionId: foreign.id }],
      ['media_attach', { title: 'X', kind: 'doc', sourceFilePath: '/unrelated/file.txt' }],
    ] as [string, Record<string, unknown>][]) {
      const result = await call(name, args); expect(result.isError, name).toBe(true);
      expect(JSON.stringify(result)).not.toContain('Private Other');
    }
    expect((await call('session_register', { title: 'Child', parentSessionId: local.id, relatedSessionIds: [local.id] })).isError).not.toBe(true);
    expect((await call('decision_record', { title: 'Use hourly backups', sessionId: local.id })).isError).not.toBe(true);
    expect(await base.listDecisions('two')).toEqual([]);
    enrolled = false;
    expect((await call('board_list')).isError).toBe(true);
    await expect(client.readResource({ uri: 'contextdeck://brief' })).rejects.toThrow('unavailable');
    enrolled = true;
    await fs.writeFile(path.join(base.sessionsDir, foreign.id + '.yaml'), 'title: [PRIVATE_FOREIGN_CONTENT\n');
    expect(JSON.stringify(await call('board_list'))).not.toContain('PRIVATE_FOREIGN_CONTENT');
    await expect(client.readResource({ uri: 'contextdeck://snapshot' })).rejects.toThrow('Scoped MCP request unavailable');
  } finally { await client.close(); await server.close(); await fs.rm(root, { recursive: true, force: true }); }
});
it('rechecks session membership inside cursor and mutation locks when a session moves after preflight', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'scoped-mcp-race-'));
  const base = new ContextDeckStore(root), board = await base.createBoard({ slug: 'one', title: 'One' });
  await base.createBoard({ slug: 'two', title: 'Two' });
  const session = await base.registerSession('one', { title: 'Will move' });
  const store = new ScopedMcpStore({ deckDir: base.deckDir }, { board: 'one', boardId: board.id, run: fn => fn() });
  try {
    const before = JSON.stringify(await base.getSession(session.id));
    let cursorBeforeSync = '';
    await expect(store.runRequest('board_get_brief', { sessionId: session.id }, async () => {
      await base.rebindSession(session.id, 'two');
      cursorBeforeSync = await fs.readFile(path.join(base.runtimeDir, 'cursors', session.id + '.json'), 'utf8');
      return store.syncSession('one', session.id);
    })).rejects.toThrow('restricted');
    const moved = await base.getSession(session.id);
    expect(moved?.board).toBe('two'); expect(JSON.stringify(moved)).not.toBe(before);
    const cursor = await fs.readFile(path.join(base.runtimeDir, 'cursors', session.id + '.json'), 'utf8');
    expect(cursor).toBe(cursorBeforeSync);
    await expect(store.runRequest('decision_record', { sessionId: session.id }, () => store.recordDecision('one', { title: 'Must not commit' }))).rejects.toThrow('restricted');
    expect(await fs.readFile(path.join(base.runtimeDir, 'cursors', session.id + '.json'), 'utf8')).toBe(cursor);
    expect(await base.listDecisions('one')).toEqual([]);
    // A reused slug with another immutable board ID cannot accept a mutation.
    const config = path.join(base.boardPath('one'), 'board.yaml');
    await expect(store.runRequest('decision_record', {}, async () => {
      const otherId = (await base.getSnapshot('two')).config.id;
      await fs.writeFile(config, (await fs.readFile(config, 'utf8')).replace(board.id, otherId));
      return store.recordDecision('one', { title: 'Must not write a recreated board' });
    })).rejects.toThrow('restricted');
    expect(await base.listDecisions('one')).toEqual([]);
    await expect(store.runRequest('read', {}, () => store.getSnapshot('one'))).rejects.toThrow('restricted');
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
