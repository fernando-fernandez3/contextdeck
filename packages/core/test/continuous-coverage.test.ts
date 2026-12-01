import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { ContextDeckStore } from '../src/index.js';
it.each(['confirmation', 'scope edit'])('preserves custom inline media across coverage %s and reload', async operation => {
 const root = await fs.mkdtemp(path.join(os.tmpdir(), 'inline-coverage-'));
 try {
  const store = new ContextDeckStore(root); await store.createBoard({ title: 'Main', slug: 'main' });
  const body = 'Custom content with no backing file.\nKeep this exact body.';
  const media = await store.addMedia('main', { title: 'Custom', kind: 'custom', content: body });
  const notice = (await store.getCoverageNotices('main'))[0];
  await store.acknowledgeCoverage('main', 'media', media.id, notice.evaluationId, operation === 'scope edit' ? ['storage'] : undefined);
  const reloaded = new ContextDeckStore(root);
  expect((await reloaded.getSnapshot('main')).media.find(m => m.id === media.id)?.content).toBe(body);
  if (operation === 'confirmation') expect(await reloaded.getCoverageNotices('main')).toEqual([]);
 } finally { await fs.rm(root, { recursive: true, force: true }); }
});
it('tracks question-only quiz references through replacement, confirmation and stale scope edits', async () => {
 const root = await fs.mkdtemp(path.join(os.tmpdir(), 'quiz-question-coverage-'));
 try {
  const store = new ContextDeckStore(root); await store.createBoard({ title: 'Main', slug: 'main' });
  const a = await store.recordDecision('main', { title: 'Use SQLite', tags: ['storage'] });
  const quiz = await store.createQuiz('main', { title: 'Storage quiz', questions: [{ id: 'q1', prompt: 'Use SQLite?', type: 'true_false', correctAnswer: 'true', relatedDecisionIds: [a.id] }] });
  const initial = (await store.getCoverageNotices('main'))[0];
  await store.acknowledgeCoverage('main', 'quiz', quiz.id, initial.evaluationId, ['storage']);
  const scoped = (await store.getCoverageNotices('main'))[0];
  await store.acknowledgeCoverage('main', 'quiz', quiz.id, scoped.evaluationId);
  const b = await store.recordDecision('main', { title: 'Use Postgres', supersedes: a.id, expectedSupersedesVersion: a.version ?? 1, tags: ['different'] });
  const notice = (await store.getCoverageNotices('main'))[0];
  expect(notice.state).toBe('outdated');
  expect(notice.decisionIds).toContain(b.id);
  await store.acknowledgeCoverage('main', 'quiz', quiz.id, notice.evaluationId);
  expect((await store.listQuizzes('main'))[0].confirmations[a.id].againstDecisionId).toBe(b.id);
  expect(await store.getCoverageNotices('main')).toEqual([]);
  const c = await store.recordDecision('main', { title: 'Use MySQL', supersedes: b.id, expectedSupersedesVersion: b.version ?? 1, tags: ['other'] });
  const stale = (await store.getCoverageNotices('main'))[0];
  expect(stale.state).toBe('outdated'); expect(stale.decisionIds).toContain(c.id);
  await expect(store.acknowledgeCoverage('main', 'quiz', quiz.id, notice.evaluationId, [])).rejects.toThrow('changed');
  await expect(store.createRefreshJob('main', { artifactType: 'quiz', artifactId: quiz.id, evaluationId: notice.evaluationId })).rejects.toThrow('changed');
 } finally { await fs.rm(root, { recursive: true, force: true }); }
});
it('distinguishes relevant coverage, unrelated changes, outdated and stale acknowledgments', async () => {
 const root = await fs.mkdtemp(path.join(os.tmpdir(), 'coverage-'));
 try {
  const store = new ContextDeckStore(root); await store.createBoard({ title: 'Main', slug: 'main' });
  const a = await store.recordDecision('main', { title: 'Use SQLite', tags: ['storage'] });
  const artifact = await store.upsertDiagram('main', { title: 'Storage', kind: 'mermaid', content: 'graph TD; A-->B', basedOnDecisions: [a.id] });
  const first = (await store.getCoverageNotices('main'))[0]; expect(first.state).toBe('needs_review');
  await store.acknowledgeCoverage('main', 'diagram', artifact.id, first.evaluationId);
  expect(await store.getCoverageNotices('main')).toEqual([]);
  await store.recordDecision('main', { title: 'Use blue', tags: ['design'] });
  expect(await store.getCoverageNotices('main')).toEqual([]);
  await store.recordDecision('main', { title: 'Use WAL', tags: ['storage'] });
  const review = (await store.getCoverageNotices('main'))[0]; expect(review.state).toBe('needs_review');
  await store.recordDecision('main', { title: 'Use backups', tags: ['storage'] });
  await expect(store.acknowledgeCoverage('main', 'diagram', artifact.id, review.evaluationId)).rejects.toThrow('changed');
  await store.recordDecision('main', { title: 'Use Postgres', supersedes: a.id, expectedSupersedesVersion: a.version ?? 1, tags: ['storage'] });
  expect((await store.getCoverageNotices('main'))[0].state).toBe('outdated');
  const outdated = (await store.getCoverageNotices('main'))[0];
  await store.acknowledgeCoverage('main', 'diagram', artifact.id, outdated.evaluationId);
  const replacement = (await store.listDecisions('main')).find(d => d.title === 'Use Postgres')!;
  await store.recordDecision('main', { title: 'Use MySQL', supersedes: replacement.id, expectedSupersedesVersion: replacement.version ?? 1, tags: ['storage'] });
  expect((await store.getCoverageNotices('main'))[0].state).toBe('outdated');
  const catchup = await store.getCatchUp('main'); await store.ackReaderCursor('main', catchup.toRevision);
  expect((await store.getCoverageNotices('main'))[0].state).toBe('outdated');
 } finally { await fs.rm(root, { recursive: true, force: true }); }
});
it('blocks missing handlers truthfully and invalidates publication after a decision undo', async () => {
 const root = await fs.mkdtemp(path.join(os.tmpdir(), 'queue-'));
 try {
  const store = new ContextDeckStore(root); await store.createBoard({ title: 'Main', slug: 'main' });
  const decision = await store.recordDecision('main', { title: 'Use SQLite' });
  const artifact = await store.upsertDiagram('main', { title: 'Storage', kind: 'mermaid', content: 'graph TD; A-->B', basedOnDecisions: [decision.id] });
  const { job } = await store.createRefreshJob('main', { artifactType: 'diagram', artifactId: artifact.id });
  expect((await store.blockJob('main', job.id, 'Install handler')).status).toBe('blocked');
  expect((await store.createRefreshJob('main', { artifactType: 'diagram', artifactId: artifact.id })).deduplicated).toBe(true);
  await expect(store.claimJob('main', { jobId: job.id, claimedBy: 'fixture' })).rejects.toThrow();
  await store.retryJob('main', job.id);
  const claimed = await store.claimJob('main', { jobId: job.id, claimedBy: 'fixture' });
  await store.undoDecision('main', decision.id, 1);
  await expect(store.upsertDiagram('main', { id: artifact.id, title: artifact.title, content: 'graph TD; A-->C', jobId: job.id, leaseToken: claimed!.leaseToken })).rejects.toThrow('Decisions changed');
 } finally { await fs.rm(root, { recursive: true, force: true }); }
});
it('exports hostile content as inert text without runtime paths or authority', async () => {
 const root = await fs.mkdtemp(path.join(os.tmpdir(), 'export-'));
 try {
  const { exportPortableSnapshot, EXTERNAL_SURFACES } = await import('../src/index.js');
  const store = new ContextDeckStore(root); await store.createBoard({ title: '<script>alert(1)</script>', slug: 'main' });
  await store.recordDecision('main', { title: '<img src=x onerror=alert(1)>', rationale: 'not included' });
  const html = exportPortableSnapshot(await store.getSnapshot('main'));
  expect(html).not.toContain('<script>'); expect(html).not.toContain('<img '); expect(html).not.toContain(root);
  expect(html).toContain('&lt;script&gt;'); expect(html).toContain("default-src 'none'");
  expect(EXTERNAL_SURFACES.find(s => s.id === 'cursor-canvas')?.capability).toBe('native-source');
 } finally { await fs.rm(root, { recursive: true, force: true }); }
});

it('evaluates binary media without treating an absent inline body as hash input', async () => {
 const root = await fs.mkdtemp(path.join(os.tmpdir(), 'binary-coverage-'));
 try {
  const store = new ContextDeckStore(root); await store.createBoard({ title: 'Main', slug: 'main' });
  const media = await store.addMedia('main', { title: 'Video', kind: 'video' });
  expect((await store.getCoverageNotices('main'))[0].artifactId).toBe(media.id);
 } finally { await fs.rm(root, { recursive: true, force: true }); }
});
it('rejects stale queue requests and reused-revision reader acknowledgments', async () => {
 const root = await fs.mkdtemp(path.join(os.tmpdir(), 'coverage-history-'));
 try {
  const store = new ContextDeckStore(root); await store.createBoard({ title: 'Main', slug: 'main' });
  const a = await store.recordDecision('main', { title: 'Use SQLite' });
  const artifact = await store.upsertDiagram('main', { title: 'Storage', content: 'graph TD; A-->B', basedOnDecisions: [a.id] });
  const notice = (await store.getCoverageNotices('main'))[0];
  await store.recordDecision('main', { title: 'Use WAL' });
  await expect(store.createRefreshJob('main', { artifactType: 'diagram', artifactId: artifact.id, evaluationId: notice.evaluationId })).rejects.toThrow('changed');
  const report = await store.getCatchUp('main');
  const eventsFile = path.join(store.deckDir, 'boards/main/events.jsonl');
  const events = await fs.readFile(eventsFile, 'utf8');
  await fs.writeFile(eventsFile, events.replace('Use WAL', 'Use backups'));
  await expect(store.ackReaderCursor('main', report.toRevision, { historyIdentity: report.historyIdentity })).rejects.toThrow('history changed');
 } finally { await fs.rm(root, { recursive: true, force: true }); }
});
