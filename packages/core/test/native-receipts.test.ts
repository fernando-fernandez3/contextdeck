import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { ContextDeckStore } from '../src/store.js';
import * as capture from '../src/capture-domain.js';

const roots: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true }); });
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'native-receipts-')); roots.push(root);
  const store = new ContextDeckStore({ deckDir: root, projectRoot: root });
  await store.createBoard({ slug: 'main', title: 'Main', setAsDefault: true });
  const batch: capture.CaptureBatch = { stream: 'immutable-enrollment:thread', sourceIdentity: 'native-file', harness: 'codex', profile: 'enrolled', session: 'thread', parserVersion: 'native-v1', finalizedNative: true, messages: [{ id: 'msg_1', turnId: 'turn1', branch: 'thread', role: 'user', origin: 'human', text: 'Thanks.' }] };
  return { store, batch };
}
it('durably retires ignored native messages across extractor and parser revisions', async () => {
  const { store, batch } = await fixture();
  expect((await store.commitCapture('main', batch)).decisions).toHaveLength(0);
  vi.spyOn(capture, 'extractCaptureCandidates').mockReturnValue([{ title: 'Use SQLite', kind: 'decision', messageId: 'msg_1', authority: true, evidence: [{ messageId: 'msg_1', role: 'user', origin: 'human', sha256: 'a'.repeat(64), start: 0, end: 7 }] }]);
  expect((await store.commitCapture('main', { ...batch, parserVersion: 'native-v2' })).replay).toBe(true);
  expect((await store.getSnapshot('main')).decisions).toHaveLength(0);
});
it('binds final native provenance and turn identity, and forbids downgrade to legacy receipts', async () => {
  const { store, batch } = await fixture();
  await store.commitCapture('main', batch);
  for (const patch of [{ origin: 'synthetic' as const }, { turnId: 'other' }]) {
    await expect(store.commitCapture('main', { ...batch, messages: [{ ...batch.messages[0], ...patch }] })).rejects.toThrow(/rewritten/);
  }
  await expect(store.commitCapture('main', { ...batch, finalizedNative: false })).rejects.toThrow(/receipt mode/);
});
it('native replay after rejection and restart cannot resurrect an accepted decision', async () => {
  const { store, batch } = await fixture();
  batch.messages[0].text = 'Use SQLite for storage.';
  const decision = (await store.commitCapture('main', batch)).decisions[0];
  expect(decision.status).toBe('accepted');
  await store.undoDecision('main', decision.id, decision.version ?? 1);
  const restarted = new ContextDeckStore({ deckDir: store.deckDir, projectRoot: store.deckDir });
  expect((await restarted.commitCapture('main', { ...batch, parserVersion: 'native-v2' })).replay).toBe(true);
  expect((await restarted.getSnapshot('main')).decisions[0].status).toBe('rejected');
});
