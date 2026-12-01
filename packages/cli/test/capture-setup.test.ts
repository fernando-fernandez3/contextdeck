import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { expect, it, vi } from 'vitest';
import { saveLocalProject } from '@contextdeck/core';
import { generatedCaptureHooks, setupCaptureHooks } from '../src/capture-setup.js';
import { validateNativeObserverProfile } from '../src/native-observer.js';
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
  const installed = JSON.parse(await fs.readFile(file, 'utf8')); expect(installed.hooks.Stop).toHaveLength(3); expect(installed.hooks.UserPromptSubmit).toHaveLength(4); expect(installed.hooks.SessionStart).toHaveLength(2);
  for (const group of Object.values(installed.hooks) as any[]) for (const item of group) if (item.hooks[0].command.includes("capture-hook 'claude-code' 'one'")) item.hooks[0].command = item.hooks[0].command.replace(/'[^']+' '[^']+'/ , "'/prior/node' '/prior/install/index.js'");
  await fs.writeFile(file, JSON.stringify(installed));
  await setupCaptureHooks(repo, 'claude-code', 'one', true);
  const after = JSON.parse(await fs.readFile(file, 'utf8')); expect(after.custom).toBe('preserve'); expect(after.hooks.Stop).toHaveLength(2); expect(after.hooks.Stop).toContainEqual(unrelated); expect(after.hooks.UserPromptSubmit).toHaveLength(2); expect(after.hooks.SessionStart).toHaveLength(1);
  await fs.rename(file, file + '.saved'); await fs.symlink(file + '.saved', file);
  await expect(setupCaptureHooks(repo, 'claude-code', 'two')).rejects.toThrow('Unsafe');
 } finally { vi.unstubAllEnvs(); await fs.rm(root, { recursive: true, force: true }); }
});

it('recognizes exactly the legacy native profile and its delivery upgrade, while rejecting foreign hooks', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'native-hooks-upgrade-')));
  try {
    for (const captureOnly of [true, false]) {
      const hooks = generatedCaptureHooks('codex', 'one', captureOnly);
      await fs.writeFile(path.join(root, 'hooks.json'), JSON.stringify(hooks), { mode: 0o600 });
      await expect(validateNativeObserverProfile(root, 'one', root, true)).resolves.toBeUndefined();
      hooks.hooks.Stop.push({ hooks: [{ type: 'command', command: 'echo unrelated' }] });
      await fs.writeFile(path.join(root, 'hooks.json'), JSON.stringify(hooks));
      await expect(validateNativeObserverProfile(root, 'one', root, true)).rejects.toThrow('exactly');
    }
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
