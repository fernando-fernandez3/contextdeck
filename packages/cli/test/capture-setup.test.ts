import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { expect, it, vi } from 'vitest';
import { saveLocalProject } from '@contextdeck/core';
import { setupCaptureHooks } from '../src/capture-setup.js';
it('serializes shared user-hook merges and removes only the requested owned profile', async () => {
 const root = await fs.mkdtemp(path.join(os.tmpdir(), 'capture-setup-'));
 try {
  vi.stubEnv('HOME', root); vi.stubEnv('CONTEXTDECK_HOME', path.join(root, 'home')); vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(root, 'claude'));
  const repo = path.join(root, 'repo'); const deck = path.join(root, 'deck'); const profile = path.join(root, 'profile'); const hooks = path.join(root, 'claude');
  for (const dir of [repo, deck, profile, hooks]) await fs.mkdir(dir);
  await saveLocalProject({ projectRoot: repo, deckDir: deck, board: 'main', zeroFootprint: true, profiles: ['one', 'two'].map(id => ({ harness: 'claude-code', id, transcriptRoot: profile })) });
  const file = path.join(hooks, 'settings.json'); const unrelated = { hooks: [{ type: 'command', command: 'echo preserve' }] };
  await fs.writeFile(file, JSON.stringify({ custom: 'preserve', hooks: { Stop: [unrelated] } }));
  await Promise.all(['one', 'two'].map(id => setupCaptureHooks(repo, 'claude-code', id)));
  const installed = JSON.parse(await fs.readFile(file, 'utf8')); expect(installed.hooks.Stop).toHaveLength(3); expect(installed.hooks.UserPromptSubmit).toHaveLength(2);
  for (const group of Object.values(installed.hooks) as any[]) for (const item of group) if (item.hooks[0].command.includes("capture-hook 'claude-code' 'one'")) item.hooks[0].command = item.hooks[0].command.replace(/'[^']+' '[^']+'/ , "'/prior/node' '/prior/install/index.js'");
  await fs.writeFile(file, JSON.stringify(installed));
  await setupCaptureHooks(repo, 'claude-code', 'one', true);
  const after = JSON.parse(await fs.readFile(file, 'utf8')); expect(after.custom).toBe('preserve'); expect(after.hooks.Stop).toHaveLength(2); expect(after.hooks.Stop).toContainEqual(unrelated);
  await fs.rename(file, file + '.saved'); await fs.symlink(file + '.saved', file);
  await expect(setupCaptureHooks(repo, 'claude-code', 'two')).rejects.toThrow('Unsafe');
 } finally { vi.unstubAllEnvs(); await fs.rm(root, { recursive: true, force: true }); }
});
