import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ts from 'typescript';
import { ContextDeckStore, exportCursorCanvas, writeCursorCanvas } from '../src/index.js';

let root: string;
let store: ContextDeckStore;
let output: string;
beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'canvas-')));
  store = new ContextDeckStore(path.join(root, 'deck'));
  await store.createBoard({ title: 'Synthetic project', slug: 'main' });
  output = path.join(root, 'context.canvas.tsx');
});
afterEach(async () => { vi.restoreAllMocks(); await fs.rm(root, { recursive: true, force: true }); });

it('keeps source content inert and excludes local paths and quiz answers', async () => {
  const hostile = '</script><img src=x onerror=alert(1)> ${process.exit()} ` " [link](javascript:alert(1))\u2028';
  await store.recordDecision('main', { title: hostile });
  await store.createQuiz('main', { title: 'Quiz', questions: [{ id: 'q1', prompt: 'Pick one', type: 'multiple_choice', options: ['secret-answer', 'other'], correctAnswer: 'secret-answer' }] });
  const source = exportCursorCanvas(await store.getSnapshot('main'));
  const result = ts.transpileModule(source, { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 }, reportDiagnostics: true });
  expect(result.diagnostics?.filter(d => d.category === ts.DiagnosticCategory.Error)).toEqual([]);
  expect(source).not.toContain('<img');
  expect(source).not.toContain('secret-answer');
  expect(source).not.toContain(root);
  // Only the constant data expression is evaluated, never the generated component.
  const literal = source.match(/^const board = JSON.parse\((.*)\);$/m)![1];
  expect(JSON.parse(JSON.parse(literal)).decisions[0].title).toBe(hostile);
  expect(source).not.toMatch(/dangerouslySetInnerHTML|useCanvasAction|fetch\(/);
});

it('publishes newer revisions, rejects stale snapshots, and survives publisher restart', async () => {
  const before = await store.getSnapshot('main');
  expect(await writeCursorCanvas(before, output, store.deckDir)).toBe('created');
  const a = await store.recordDecision('main', { title: 'Use SQLite' });
  const first = await store.getSnapshot('main');
  expect(await writeCursorCanvas(first, output, store.deckDir)).toBe('updated');
  await store.recordDecision('main', { title: 'Use PostgreSQL', supersedes: a.id, expectedSupersedesVersion: a.version ?? 1 });
  const reopened = new ContextDeckStore(path.join(root, 'deck'));
  const next = await reopened.getSnapshot('main');
  expect(await writeCursorCanvas(next, output, reopened.deckDir)).toBe('updated');
  const bytes = await fs.readFile(output, 'utf8');
  expect(await writeCursorCanvas(next, output, reopened.deckDir)).toBe('unchanged');
  await expect(writeCursorCanvas(first, output, store.deckDir)).rejects.toThrow('newer');
  expect(await fs.readFile(output, 'utf8')).toBe(bytes);
  expect(bytes).toContain('PostgreSQL');
  expect(bytes).toContain('superseded');
});

it('preserves user edits, foreign files, cross-board destinations and symlink targets', async () => {
  const snapshot = await store.getSnapshot('main');
  await fs.writeFile(output, '// my own canvas');
  await expect(writeCursorCanvas(snapshot, output, store.deckDir)).rejects.toThrow('managed');
  await fs.unlink(output);
  await writeCursorCanvas(snapshot, output, store.deckDir);
  await expect(writeCursorCanvas(snapshot, output, 'another-workspace')).rejects.toThrow('another board');
  await expect(writeCursorCanvas({ ...snapshot, config: { ...snapshot.config, id: 'board_recreated' } }, output, store.deckDir)).rejects.toThrow('another board');
  await fs.appendFile(output, '\n// manual edit');
  await expect(writeCursorCanvas(snapshot, output, store.deckDir)).rejects.toThrow('edited');
  const bytes = await fs.readFile(output, 'utf8');
  const alias = path.join(root, 'alias.canvas.tsx');
  await fs.symlink(output, alias);
  await expect(writeCursorCanvas(snapshot, alias, store.deckDir)).rejects.toThrow('Unsafe');
  expect(await fs.readFile(output, 'utf8')).toBe(bytes);
});

it('does not stop the projection when ordinary sessions start or become idle', async () => {
  const first = await store.getSnapshot('main');
  await writeCursorCanvas(first, output, store.deckDir);
  await store.upsertHookSession({ externalRef: 'codex:synthetic-session', harness: 'codex', defaultTitle: 'Synthetic session', cwd: path.join(root, 'deck') });
  const active = await store.getSnapshot('main');
  expect(active.config.revision).toBe(first.config.revision);
  expect(active.sessions).toHaveLength(1);
  expect(await writeCursorCanvas(active, output, store.deckDir)).toBe('unchanged');
  await store.markHookSessionIdle({ externalRef: 'codex:synthetic-session', harness: 'codex' });
  expect(await writeCursorCanvas(await store.getSnapshot('main'), output, store.deckDir)).toBe('unchanged');
});

it.each(['before move', 'before install'])('preserves an editor save racing %s', async timing => {
  await writeCursorCanvas(await store.getSnapshot('main'), output, store.deckDir);
  await store.recordDecision('main', { title: 'Use hourly backups' });
  const edit = '// user edit made during publication';
  if (timing === 'before move') {
    const rename = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (from === output) await fs.writeFile(output, edit);
      return rename(from, to);
    });
  } else {
    const link = fs.link.bind(fs);
    vi.spyOn(fs, 'link').mockImplementation(async (from, to) => {
      if (String(from).endsWith('next.canvas.tsx')) await fs.writeFile(output, edit);
      return link(from, to);
    });
  }
  await expect(writeCursorCanvas(await store.getSnapshot('main'), output, store.deckDir)).rejects.toThrow('preserved');
  expect(await fs.readFile(output, 'utf8')).toBe(edit);
  const history = output + '.history';
  const saved = path.join(history, (await fs.readdir(history))[0], 'previous.canvas.tsx');
  expect(await fs.readFile(saved, 'utf8')).toContain(timing === 'before move' ? edit : 'ContextDeck Canvas v1');
});

it('serializes competing publishers without allowing revision rollback', async () => {
  const old = await store.getSnapshot('main');
  await store.recordDecision('main', { title: 'Use hourly backups' });
  const next = await store.getSnapshot('main');
  const results = await Promise.allSettled([writeCursorCanvas(next, output, store.deckDir), writeCursorCanvas(old, output, store.deckDir)]);
  expect(results[0].status).toBe('fulfilled');
  const header = JSON.parse((await fs.readFile(output, 'utf8')).split('\n')[0].slice('// ContextDeck Canvas v1 '.length));
  expect(header.revision).toBe(next.config.revision);
});

it('forwards ResolveWorkspaceOptions to the canvas lock directory', async () => {
  const customHome = path.join(root, 'isolated-home');
  expect(await writeCursorCanvas(await store.getSnapshot('main'), output, store.deckDir, { env: { CONTEXTDECK_HOME: customHome } })).toBe('created');
  const sentinels = await fs.readdir(path.join(customHome, 'projects'));
  expect(sentinels.some(n => n.endsWith('.sentinel'))).toBe(true);
});
