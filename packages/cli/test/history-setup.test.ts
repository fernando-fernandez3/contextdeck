import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { readLocalProject } from '@contextdeck/core';

it('preserves account enrollment when adding history and re-enrolls only for an explicit valid account change', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'history-setup-')));
  try {
    const project = path.join(root, 'project'), home = path.join(root, 'home'), profile = path.join(root, 'profile');
    for (const dir of [project, home, profile]) await fs.mkdir(dir, { mode: 0o700 });
    const env = { ...process.env, HOME: home, CONTEXTDECK_HOME: path.join(home, '.contextdeck') };
    const run = (...args: string[]) => execFileSync(process.execPath, [path.resolve('dist/index.js'), ...args, '--dir', project], { env, encoding: 'utf8', stdio: 'pipe' });
    run('init', '--zero-footprint', 'history-setup');
    const bind = (...args: string[]) => JSON.parse(run('capture', 'bind-profile', 'codex', 'observed', profile, '--observe', ...args));
    const before = bind('--account-hash', 'a'.repeat(64));
    // Configuration-only test: no history process or provider is invoked.
    const history = ['--history-binary', process.execPath, '--codex-home', profile];
    const upgraded = bind(...history);
    expect(upgraded.revision).toBe(before.revision);
    expect(upgraded.profiles[0].accountHash).toBe(before.profiles[0].accountHash);
    expect(upgraded.profiles[0].observation.history.codexHome).toBe(profile);
    expect(bind(...history, '--account-hash', 'a'.repeat(64))).toEqual(upgraded);

    const changed = bind(...history, '--account-hash', 'b'.repeat(64));
    expect(changed.revision).not.toBe(before.revision);
    expect(changed.profiles[0].accountHash).toBe('b'.repeat(64));
    expect(() => bind(...history, '--account-hash', '')).toThrow();
    expect(readLocalProject(project, { env })).toEqual(changed);
    expect(await fs.readdir(project)).toEqual([]);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
