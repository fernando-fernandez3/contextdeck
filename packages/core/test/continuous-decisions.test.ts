import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { ContextDeckStore } from '../src/index.js';
const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true }); });
async function fixture() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'continuous-decisions-')); dirs.push(dir);
  const store = new ContextDeckStore(dir); await store.createBoard({ slug: 'main', title: 'Main', setAsDefault: true }); return store;
}
it('a proposed replacement leaves the accepted graph active until acceptance', async () => {
  const store = await fixture();
  const a = await store.recordDecision('main', { title: 'A' });
  const b = await store.recordDecision('main', { title: 'B', status: 'proposed', supersedes: a.id, expectedSupersedesVersion: a.version ?? 1 });
  expect((await store.getSnapshot('main')).decisions.find(d => d.id === a.id)?.status).toBe('accepted');
  await observedUpdate(store, 'main', b.id, { status: 'accepted' });
  expect((await store.getSnapshot('main')).decisions.find(d => d.id === a.id)?.supersededBy).toBe(b.id);
});
it('explicit IDs are create only', async () => {
  const store = await fixture(); await store.recordDecision('main', { id: 'dec_fixed', title: 'Original' });
  await expect(store.recordDecision('main', { id: 'dec_fixed', title: 'Overwrite' })).rejects.toThrow();
  expect((await store.getSnapshot('main')).decisions[0].title).toBe('Original');
});
it('persists default ON and an explicit OFF across restart without accepting old proposals', async () => {
  const store = await fixture(); expect((await store.readBoardConfig('main')).automaticallyAcceptCapturedDecisions).toBe(true);
  await store.updateBoard('main', { automaticallyAcceptCapturedDecisions: false });
  const restarted = new ContextDeckStore({ deckDir: store.deckDir });
  expect((await restarted.readBoardConfig('main')).automaticallyAcceptCapturedDecisions).toBe(false);
  const decision = await store.recordDecision('main', { title: 'Review', status: 'proposed' });
  await store.updateBoard('main', { automaticallyAcceptCapturedDecisions: true });
  expect((await restarted.getSnapshot('main')).decisions.find(d => d.id === decision.id)?.status).toBe('proposed');
});
it('uses audited idempotent compensation and rejects stale graph correction', async () => {
  const store = await fixture(); const a = await store.recordDecision('main', { title: 'A' });
  const b = await store.recordDecision('main', { title: 'B', supersedes: a.id, expectedSupersedesVersion: a.version ?? 1 });
  const undone = await store.undoDecision('main', b.id, b.version ?? 1);
  expect(undone.status).toBe('rejected');
  expect((await store.getSnapshot('main')).decisions.find(d => d.id === a.id)?.status).toBe('accepted');
  expect(await store.undoDecision('main', b.id, b.version ?? 1)).toEqual(undone);
  await expect(observedUpdate(store, 'main', b.id, { status: 'accepted', expectedVersion: 1 })).rejects.toThrow('changed');
  const restored = (await store.listDecisions('main')).find(d => d.id === a.id)!;
  const c = await store.recordDecision('main', { title: 'C', supersedes: a.id, expectedSupersedesVersion: restored.version ?? 1 });
  await store.recordDecision('main', { title: 'D', supersedes: c.id, expectedSupersedesVersion: c.version ?? 1 });
  await expect(store.undoDecision('main', c.id, c.version ?? 1)).rejects.toThrow('changed');
});
it('does not activate rejected proposals and rejects accepting a proposal after a different replacement', async () => {
  const store = await fixture(); const a = await store.recordDecision('main', { title: 'A' });
  const b = await store.recordDecision('main', { title: 'B', status: 'proposed', supersedes: a.id, expectedSupersedesVersion: a.version ?? 1 });
  await observedUpdate(store, 'main', b.id, { status: 'rejected' });
  expect((await store.getSnapshot('main')).decisions.find(d => d.id === a.id)?.status).toBe('accepted');
  const c = await store.recordDecision('main', { title: 'C', status: 'proposed', supersedes: a.id, expectedSupersedesVersion: a.version ?? 1 });
  await store.recordDecision('main', { title: 'D', supersedes: a.id, expectedSupersedesVersion: a.version ?? 1 });
  await expect(observedUpdate(store, 'main', c.id, { status: 'accepted' })).rejects.toThrow();
});

async function observedUpdate(store: ContextDeckStore, slug: string, id: string, patch: Parameters<ContextDeckStore['updateDecision']>[2]) {
 const decisions = await store.listDecisions(slug); const current = decisions.find(d => d.id === id)!;
 const target = patch.supersedes ?? current.supersedes;
 return store.updateDecision(slug, id, { expectedVersion: current.version ?? 1, ...(target ? { expectedSupersedesVersion: decisions.find(d => d.id === target)?.version ?? 1 } : {}), ...patch });
}
