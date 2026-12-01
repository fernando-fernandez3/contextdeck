import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { ContextDeckStore, daemonDefinition, generateContextPack } from '../src/index.js';
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true }); });
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'review-r4-')); roots.push(root);
  const store = new ContextDeckStore(root); await store.createBoard({ slug: 'main', title: 'Main' });
  return { root, store };
}
it('rejects legacy accepted supersession without an observed target version after an edit', async () => {
  const { store } = await fixture();
  const a = await store.recordDecision('main', { title: 'Original' });
  await store.updateDecision('main', a.id, { expectedVersion: a.version ?? 1, title: 'Human correction' });
  const before = await store.getSnapshot('main');
  await expect(store.recordDecision('main', { title: 'Replacement', supersedes: a.id })).rejects.toThrow();
  const after = await store.getSnapshot('main');
  expect({ ...after, drift: { ...after.drift, evaluatedAt: before.drift.evaluatedAt } }).toEqual(before);
  await expect(store.recordDecision('main', { title: 'Replacement', supersedes: a.id, expectedSupersedesVersion: a.version ?? 1 })).rejects.toThrow('target changed');
  const target = before.decisions.find(d => d.id === a.id)!;
  expect(generateContextPack(before)).toContain(`(version ${target.version})`);
  const replacement = await store.recordDecision('main', { title: 'Replacement', supersedes: a.id, expectedSupersedesVersion: target.version ?? 1 });
  expect((await store.listDecisions('main')).find(d => d.id === a.id)?.supersededBy).toBe(replacement.id);
});
it.each(['diagram', 'media', 'quiz'] as const)('rejects legacy %s confirmation after same-ID replacement content changes', async type => {
  const { store } = await fixture();
  const a = await store.recordDecision('main', { title: 'Original' });
  const item = type === 'diagram' ? await store.upsertDiagram('main', { title: 'View', content: 'graph TD; A-->B', basedOnDecisions: [a.id] })
    : type === 'media' ? await store.addMedia('main', { title: 'Custom', kind: 'custom', content: 'Body', basedOnDecisions: [a.id] })
    : await store.createQuiz('main', { title: 'Quiz', questions: [{ id: 'q1', prompt: 'Current?', type: 'true_false', correctAnswer: 'true', explanation: 'Policy', relatedDecisionIds: [a.id] }] });
  const b = await store.recordDecision('main', { title: 'Replacement', supersedes: a.id, expectedSupersedesVersion: a.version ?? 1 });
  const displayed = { artifactVersion: item.version, expectedAgainst: { [a.id]: b.id }, evaluationId: (await store.getCoverageNotices('main')).find(n => n.artifactId === item.id)!.evaluationId };
  await store.updateDecision('main', b.id, { expectedVersion: b.version ?? 1, summary: 'Edited policy' });
  const before = await store.getSnapshot('main');
  await expect(store.confirmArtifact('main', type, item.id, displayed)).rejects.toThrow('changed since display');
  const after = await store.getSnapshot('main');
  expect({ ...after, drift: { ...after.drift, evaluatedAt: before.drift.evaluatedAt } }).toEqual(before);
  const current = (await store.getCoverageNotices('main')).find(n => n.artifactId === item.id)!;
  await expect(store.confirmArtifact('main', type, item.id, { artifactVersion: item.version, expectedAgainst: displayed.expectedAgainst } as never)).rejects.toThrow();
  const confirmed = await store.confirmArtifact('main', type, item.id, { ...displayed, evaluationId: current.evaluationId });
  expect(confirmed.confirmations[a.id].againstDecisionId).toBe(b.id);
  if (type === 'media') expect((await new ContextDeckStore({ deckDir: store.deckDir }).listMedia('main'))[0].content).toBe('Body');
});
// Model the documented user-manager environment merge, independently of manager-client env.
it.each(['linux', 'darwin'])('clears inherited service runtime environment on %s', async platform => {
  const { root, store } = await fixture();
  const definition = daemonDefinition({ home: root, deckDir: store.deckDir, entry: path.join(root, 'cli.js'), node: process.execPath, platform });
  const argv = platform === 'linux'
    ? [...definition.content.match(/^ExecStart=(.*)$/m)![1].matchAll(/"((?:\\.|[^"\\])*)"/g)].map(m => m[1].replace(/\\([\\"])/g, '$1').replace(/%%/g, '%').replace(/\$\$/g, '$'))
    : [...definition.content.match(/<key>ProgramArguments<\/key><array>(.*?)<\/array>/)![1].matchAll(/<string>(.*?)<\/string>/g)].map(m => m[1]);
  const inherited = { NODE_OPTIONS: '--require=/untrusted/preload.cjs', OPENAI_API_KEY: 'fixture-secret', CONTEXTDECK_RUNNER_CONFIG: '/untrusted/config', UNLISTED_POISON: 'retained', ...definition.env };
  let runtime: Record<string, string> = inherited;
  if (argv[0] === '/usr/bin/env' && argv[1] === '-i') {
    runtime = {};
    for (const arg of argv.slice(2)) { const split = arg.indexOf('='); if (split < 1) break; runtime[arg.slice(0, split)] = arg.slice(split + 1); }
  }
  expect(runtime).toEqual(definition.env);
  // Neutralize loader injection before the environment-clearing executable starts.
  if (platform === 'linux') expect(definition.content).toContain('UnsetEnvironment=LD_PRELOAD LD_AUDIT LD_LIBRARY_PATH');
  else expect(definition.content).toContain('<key>DYLD_INSERT_LIBRARIES</key><string></string>');
});

it('applies the same observed target CAS to context-update batches and concurrent recorders', async () => {
  const { store } = await fixture();
  const a = await store.recordDecision('main', { title: 'Original' });
  const updated = await store.updateDecision('main', a.id, { title: 'Edited', expectedVersion: a.version ?? 1 });
  for (const expectedSupersedesVersion of [undefined, a.version ?? 1]) {
    await expect(store.applyContextUpdate('main', { decisions: [{ title: 'Batch replacement', supersedes: a.id, expectedSupersedesVersion }] })).rejects.toThrow('target changed');
  }
  const results = await Promise.allSettled(['One', 'Two'].map(title => store.recordDecision('main', { title, supersedes: a.id, expectedSupersedesVersion: updated.version })));
  expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
  expect(results.filter(r => r.status === 'rejected')).toHaveLength(1);
  expect(await store.listDecisions('main')).toHaveLength(2);
});
