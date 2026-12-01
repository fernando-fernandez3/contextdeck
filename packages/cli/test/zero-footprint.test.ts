import fs from 'node:fs/promises';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { ContextDeckStore, resolveWorkspace } from '@contextdeck/core';
const entry = path.resolve('dist/index.js');
async function snapshot(root: string, prefix = ''): Promise<Record<string, string>> {
 const output: Record<string, string> = {};
 for (const dirent of await fs.readdir(path.join(root, prefix), { withFileTypes: true })) {
  const rel = path.join(prefix, dirent.name);
  if (dirent.isDirectory()) Object.assign(output, await snapshot(root, rel));
  else output[rel] = crypto.createHash('sha256').update(await fs.readFile(path.join(root, rel))).digest('hex');
 }
 return output;
}
it('keeps git status and ignored filesystem contents unchanged on clean and populated repositories', async () => {
 const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zero-footprint-'));
 try {
  for (const populated of [false, true]) {
   const repo = path.join(root, populated ? 'populated' : 'clean'); await fs.mkdir(repo);
   const home = path.join(root, 'home'); await fs.mkdir(home, { recursive: true });
   const env = { ...process.env, HOME: home, CONTEXTDECK_HOME: path.join(home, '.contextdeck'), CLAUDE_CONFIG_DIR: path.join(home, '.claude'), CODEX_HOME: path.join(home, '.codex'), CURSOR_CONFIG_DIR: path.join(home, '.cursor') };
   const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' });
   git('init', '-b', 'main');
   await fs.writeFile(path.join(repo, '.gitignore'), '.contextdeck/\n');
   if (populated) { await fs.mkdir(path.join(repo, '.contextdeck')); await fs.writeFile(path.join(repo, '.contextdeck', 'existing.txt'), 'Preserve ignored files'); await fs.writeFile(path.join(repo, 'AGENTS.md'), 'Existing rules'); }
   git('add', '.gitignore'); git('commit', '-m', 'fixture');
   const subdir = path.join(repo, 'subdir'); await fs.mkdir(subdir); const alias = path.join(root, populated ? 'alias-populated' : 'alias-clean'); await fs.symlink(repo, alias);
   const status = git('status', '--porcelain'); const before = await snapshot(repo);
   execFileSync(process.execPath, [entry, 'init', '--dir', repo, '--zero-footprint', populated ? 'populated' : 'clean'], { env });
   for (const dir of [subdir, path.join(alias, 'subdir')]) {
    expect(() => execFileSync(process.execPath, [entry, 'setup', 'claude-code', '--dir', dir], { env, stdio: 'pipe' })).toThrow();
    expect(() => execFileSync(process.execPath, [entry, 'init', '--dir', dir], { env, stdio: 'pipe' })).toThrow();
    expect(() => execFileSync(process.execPath, [entry, 'init', '--global', 'forbidden', '--dir', dir], { env, stdio: 'pipe' })).toThrow();
   }
   const resolved = resolveWorkspace({ cwd: repo, env }); const store = new ContextDeckStore({ ...resolved, env });
   await store.ingestHumanText('main', 'fixture001', 'Use SQLite.'); await store.writeLiveContextMirror('main', { env });
   const transcriptRoot = path.join(home, 'fixture-transcripts'); await fs.mkdir(transcriptRoot, { recursive: true });
   const run = (...args: string[]) => execFileSync(process.execPath, [entry, ...args, '--dir', repo], { env });
   run('capture', 'bind-profile', 'claude-code', 'fixture', transcriptRoot);
   run('capture', 'setup', 'claude-code', 'fixture');
   const { startServer } = await import('@contextdeck/server');
   for (let restart = 0; restart < 2; restart++) {
     const port = await new Promise<number>(resolve => { const probe = net.createServer(); probe.listen(0, '127.0.0.1', () => { const port = (probe.address() as net.AddressInfo).port; probe.close(() => resolve(port)); }); });
     const server = await startServer({ deckDir: resolved.deckDir, projectRoot: repo, port, env, homeDir: home });
     try { expect((await fetch(server.launchUrl, { redirect: 'manual' })).status).toBe(302); }
     finally { await server.close(); }
   }
   const { starterQuizQuestions } = await import('../src/starter-handlers.js');
   const quiz = await store.createQuiz('main', { title: 'Fixture quiz', questions: starterQuizQuestions(await store.listDecisions('main')) });
   await store.recordDecision('main', { title: 'Use WAL.' });
   await store.createRefreshJob('main', { artifactType: 'quiz', artifactId: quiz.id });
   execFileSync(process.execPath, [entry, 'worker', 'starter'], { env });
   execFileSync(process.execPath, [entry, 'worker', 'trust'], { env });
   const worker = JSON.parse(run('worker', '--once').toString()); expect(worker.status).toBe('done');
   run('capture', 'setup', 'claude-code', 'fixture', '--uninstall');
   expect(git('status', '--porcelain')).toBe(status); expect(await snapshot(repo)).toEqual(before);
  }
 } finally { await fs.rm(root, { recursive: true, force: true }); }
});
