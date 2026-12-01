import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ContextDeckStore } from '@contextdeck/core';
import { observeConfirmation } from '../../core/test/observations.js';
import { createApp } from '../src/app.js';
import { createContextDeckMcpServer } from '../src/mcp.js';

it.each(['REST', 'MCP'])('%s requires observed supersession versions and artifact content tokens', async transport => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'r4-api-'));
  const store = new ContextDeckStore(root);
  await store.createBoard({ slug: 'main', title: 'Main', setAsDefault: true });
  const server = createContextDeckMcpServer(store, { defaultBoard: 'main' });
  const client = new Client({ name: 'r4-fixture', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const { app, token, close } = createApp({ store, port: 4310 });
  const send = async (tool: string, endpoint: string, input: Record<string, unknown>) => {
    if (transport === 'MCP') {
      const result = await client.callTool({ name: tool, arguments: input });
      return !result.isError;
    }
    const result = await app.request(`http://127.0.0.1:4310/api/boards/main/${endpoint}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(input) });
    return result.ok;
  };
  try {
    if (transport === 'MCP') {
      await Promise.all([server.connect(st), client.connect(ct)]);
      const schema = (await client.listTools()).tools.find(t => t.name === 'artifact_confirm')!.inputSchema;
      expect(schema.required).toEqual(expect.arrayContaining(['artifactVersion', 'expectedAgainst', 'evaluationId']));
    }
    const a = await store.recordDecision('main', { title: 'Original' });
    const art = await store.upsertDiagram('main', { title: 'View', content: 'graph TD; A-->B', basedOnDecisions: [a.id] });
    const corrected = await store.updateDecision('main', a.id, { title: 'Corrected', expectedVersion: a.version ?? 1 });
    const input = { title: 'Replacement', supersedes: a.id };
    expect(await send('decision_record', 'decisions', input)).toBe(false);
    expect(await send('decision_record', 'decisions', { ...input, expectedSupersedesVersion: a.version ?? 1 })).toBe(false);
    expect(await send('decision_record', 'decisions', { ...input, expectedSupersedesVersion: corrected.version })).toBe(true);
    const replacement = (await store.listDecisions('main')).find(d => d.supersedes === a.id)!;
    const observed = await observeConfirmation(store, 'main', 'diagram', art.id);
    await store.updateDecision('main', replacement.id, { summary: 'Same-ID edit after display', expectedVersion: replacement.version ?? 1 });
    const confirm = (observation: Record<string, unknown>) => send('artifact_confirm', `artifacts/diagram/${art.id}/confirm`, { ...(transport === 'MCP' ? { artifactType: 'diagram', artifactId: art.id } : {}), note: 'Reviewed', ...observation });
    const { evaluationId: _, ...legacy } = observed;
    expect(await confirm(legacy)).toBe(false);
    expect(await confirm(observed)).toBe(false);
    expect((await store.getSnapshot('main')).drift.staleArtifacts).toHaveLength(1);
    expect(await confirm(await observeConfirmation(store, 'main', 'diagram', art.id))).toBe(true);
    expect((await store.getSnapshot('main')).drift.staleArtifacts).toHaveLength(0);
  } finally {
    await client.close(); await server.close(); await close();
    await fs.rm(root, { recursive: true, force: true });
  }
});
