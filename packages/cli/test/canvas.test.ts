import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { ContextDeckStore, saveLocalProject } from '@contextdeck/core';

const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url));
it('watches a zero-footprint board, publishes its changed revision and stops cleanly', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'canvas-cli-')));
  const project = path.join(root, 'project');
  const deckDir = path.join(root, 'deck');
  await fs.mkdir(project); await fs.mkdir(deckDir);
  const env = { ...process.env, CONTEXTDECK_HOME: path.join(root, 'context-home') };
  const store = new ContextDeckStore({ deckDir, projectRoot: project, env });
  await store.createBoard({ title: 'Canvas project', slug: 'main' });
  await saveLocalProject({ projectRoot: project, deckDir, board: 'main', zeroFootprint: true, profiles: [] }, { env });
  const output = path.join(root, 'project.canvas.tsx');
  const child = spawn(process.execPath, [cli, 'export', '--dir', project, '--format', 'cursor-canvas', '--output', output, '--watch'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = once(child, 'close');
  let stdout = ''; let stderr = '';
  child.stdout.on('data', d => { stdout += d; }); child.stderr.on('data', d => { stderr += d; });
  const waitFor = async (text: string) => {
    for (let n = 0; n < 100; n++) {
      if ((await fs.readFile(output, 'utf8').catch(() => '')).includes(text)) return;
      if (child.exitCode !== null) throw new Error(stderr);
      await delay(50);
    }
    throw new Error(`Canvas did not update: ${stderr}`);
  };
  try {
    await waitFor('Canvas project');
    await store.recordDecision('main', { title: 'Use hourly backups' });
    await waitFor('hourly backups');
    child.kill('SIGTERM');
    expect((await closed)[0]).toBe(0);
    expect(stderr).toBe('');
    expect(stdout).toContain('"status":"created"');
    expect(stdout).toContain('"status":"updated"');
    await expect(promisify(execFile)(process.execPath, [cli, 'export', '--dir', project, '--format', 'cursor-canvas', '--output', path.join(project, 'bad.canvas.tsx')], { env })).rejects.toThrow('outside the zero-footprint project');
    expect(await fs.readdir(project)).toEqual([]);
  } finally {
    if (child.exitCode === null) { child.kill('SIGTERM'); await closed; }
    await fs.rm(root, { recursive: true, force: true });
  }
});
