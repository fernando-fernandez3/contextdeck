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

it('installs and removes Cursor response observation while preserving unrelated hooks and rejecting incompatible schema', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cursor-observation-')));
  try {
    vi.stubEnv('HOME', root); vi.stubEnv('CONTEXTDECK_HOME', path.join(root, 'home')); vi.stubEnv('CURSOR_CONFIG_DIR', path.join(root, 'cursor'));
    const repo = path.join(root, 'repo'), deck = path.join(root, 'deck'), profile = path.join(root, 'cursor');
    for (const dir of [repo, deck, profile]) await fs.mkdir(dir, { mode: 0o700 });
    await saveLocalProject({ projectRoot: repo, deckDir: deck, board: 'main', zeroFootprint: true, profiles: [{ harness: 'cursor', id: 'observed', transcriptRoot: profile, observation: { contract: 'cursor-hooks-v1' } }] });
    const file = path.join(profile, 'hooks.json'); const foreign = { command: 'echo preserved' };
    await fs.writeFile(file, JSON.stringify({ version: 1, hooks: { afterAgentResponse: [foreign] } }));
    await setupCaptureHooks(repo, 'cursor', 'observed');
    expect(JSON.parse(await fs.readFile(file, 'utf8')).hooks.afterAgentResponse).toHaveLength(2);
    await setupCaptureHooks(repo, 'cursor', 'observed', true);
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({ version: 1, hooks: { afterAgentResponse: [foreign] } });
    const incompatible = JSON.stringify({ version: 2, hooks: {} }); await fs.writeFile(file, incompatible);
    await expect(setupCaptureHooks(repo, 'cursor', 'observed')).rejects.toThrow('Unsupported Cursor');
    expect(await fs.readFile(file, 'utf8')).toBe(incompatible); expect(await fs.readdir(repo)).toEqual([]);
  } finally { vi.unstubAllEnvs(); await fs.rm(root, { recursive: true, force: true }); }
});

it('installs only owned Grok lifecycle hooks and preserves other files, edited entries and unsupported home overrides', async () => {
 const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'grok-setup-')));
 try {
  vi.stubEnv('HOME',root);vi.stubEnv('CONTEXTDECK_HOME',path.join(root,'home'));vi.stubEnv('GROK_HOME','');
  const project=path.join(root,'project'),deck=path.join(root,'deck'),profile=path.join(root,'.grok');for(const dir of [project,deck,profile])await fs.mkdir(dir,{mode:0o700});
  await saveLocalProject({projectRoot:project,deckDir:deck,board:'main',zeroFootprint:true,profiles:[{harness:'grok-build',id:'local',transcriptRoot:profile,lifecycle:{contract:'grok-build-hooks-v1'}}]});
  const file=await setupCaptureHooks(project,'grok-build','local');const first=await fs.readFile(file,'utf8');expect(Object.keys(JSON.parse(first).hooks)).toEqual(['SessionStart','UserPromptSubmit']);expect(first).toContain('lifecycle-hook');expect(first).not.toContain('capture-hook');
  const foreign=path.join(profile,'hooks','other.json');await fs.writeFile(foreign,'preserve');await setupCaptureHooks(project,'grok-build','local');expect(await fs.readFile(file,'utf8')).toBe(first);
  await setupCaptureHooks(project,'grok-build','local',true);expect(await fs.readFile(foreign,'utf8')).toBe('preserve');expect(await fs.readdir(project)).toEqual([]);
  await fs.writeFile(file,'{"custom":true}');await expect(setupCaptureHooks(project,'grok-build','local',true)).rejects.toThrow('unowned');expect(await fs.readFile(file,'utf8')).toBe('{"custom":true}');
  vi.stubEnv('GROK_HOME',path.join(root,'other'));await expect(setupCaptureHooks(project,'grok-build','local')).rejects.toThrow('semantics');
 }finally{vi.unstubAllEnvs();await fs.rm(root,{recursive:true,force:true});}
});

it('supports context-only hook mode without prompt/response capture and strips capture hooks on mode switch', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'context-only-hooks-')));
  try {
    vi.stubEnv('HOME', root);
    vi.stubEnv('CONTEXTDECK_HOME', path.join(root, 'home'));
    vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(root, 'claude'));
    const repo = path.join(root, 'repo');
    const deck = path.join(root, 'deck');
    const profile = path.join(root, 'profile');
    const hooksDir = path.join(root, 'claude');
    for (const dir of [repo, deck, profile, hooksDir]) await fs.mkdir(dir, { mode: 0o700 });
    await saveLocalProject({
      projectRoot: repo,
      deckDir: deck,
      board: 'main',
      zeroFootprint: true,
      profiles: [{ harness: 'claude-code', id: 'work', transcriptRoot: profile }],
    });
    const file = path.join(hooksDir, 'settings.json');
    // Start with both hooks installed
    await setupCaptureHooks(repo, 'claude-code', 'work', false, 'both');
    const bothRaw = await fs.readFile(file, 'utf8');
    expect(bothRaw).toContain('capture-hook');
    expect(bothRaw).toContain('scoped-hook');

    // Switch to context-only -> must strip all capture-hook entries (including Stop) and keep scoped-hook
    await setupCaptureHooks(repo, 'claude-code', 'work', false, 'context-only');
    const ctxOnly = JSON.parse(await fs.readFile(file, 'utf8'));
    const ctxOnlyRaw = JSON.stringify(ctxOnly);
    expect(ctxOnlyRaw).not.toContain('capture-hook');
    expect(ctxOnlyRaw).toContain('scoped-hook');
    expect(ctxOnly.hooks.Stop).toBeUndefined();
    expect(ctxOnly.hooks.SessionStart).toHaveLength(1);
    expect(ctxOnly.hooks.UserPromptSubmit).toHaveLength(1);
    expect(ctxOnly.hooks.SessionEnd).toHaveLength(1);
  } finally {
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('setupCaptureHooks errors include the bind-profile command and offending symlink paths', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cd-hook-err-')));
  const home = path.join(root, 'home');
  const repo = path.join(root, 'repo');
  const deckDir = path.join(root, 'deck');
  const realClaude = path.join(home, 'real-claude');
  const symlinkClaude = path.join(home, 'symlink-claude');
  await fs.mkdir(realClaude, { recursive: true, mode: 0o700 });
  await fs.mkdir(repo, { recursive: true });
  await fs.mkdir(deckDir, { recursive: true });
  await fs.symlink(realClaude, symlinkClaude);
  vi.stubEnv('HOME', home);
  vi.stubEnv('CONTEXTDECK_HOME', path.join(home, '.contextdeck'));
  vi.stubEnv('CLAUDE_CONFIG_DIR', symlinkClaude);
  try {
    // 1) Missing profile error includes actionable bind-profile command
    await expect(setupCaptureHooks(repo, 'claude-code', 'work', false, 'context-only')).rejects.toThrow(
      /cdeck capture bind-profile claude-code work ~\/\.claude --observe --dir/,
    );

    // 2) Bind profile, then trigger symlink check -> error must name both requested and resolved paths
    await saveLocalProject({
      projectRoot: repo,
      deckDir,
      board: 'main',
      zeroFootprint: true,
      profiles: [{ harness: 'claude-code', id: 'work', transcriptRoot: realClaude }],
    });
    await expect(setupCaptureHooks(repo, 'claude-code', 'work', false, 'context-only')).rejects.toThrow(
      new RegExp(`"${symlinkClaude.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}" resolves to "${realClaude.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`),
    );
  } finally {
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  }
});
