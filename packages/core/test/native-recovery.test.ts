import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { nativeParentStart, recoverNativeRuns } from '../src/native-recovery.js';
it.skipIf(process.platform !== 'linux')('cleans a dead private lease while preserving an active owner and unrelated directories', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'native-recovery-')));
  try {
    for (const name of ['contextdeck-native-dead', 'contextdeck-native-live', 'unrelated']) await fs.mkdir(path.join(root, name), { mode: 0o700 });
    await fs.writeFile(path.join(root, 'contextdeck-native-dead/lease.json'), JSON.stringify({ version: 1, parentPid: 2147483647, parentStart: 'never', child: null }), { mode: 0o600 });
    await fs.writeFile(path.join(root, 'contextdeck-native-live/lease.json'), JSON.stringify({ version: 1, parentPid: process.pid, parentStart: await nativeParentStart(process.pid), child: null }), { mode: 0o600 });
    expect(await recoverNativeRuns(root)).toBe(1);
    expect((await fs.readdir(root)).sort()).toEqual(['contextdeck-native-live', 'unrelated']);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
it('terminates a verified active orphan group before removing its synthetic credential lease', async () => {
 const { spawnNativeGuarded } = await import('../src/native-spawn.js');
 const { readProcessGroupIdentitySync } = await import('../src/process.js');
 const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'native-active-recovery-')));
 const run = path.join(root, 'contextdeck-native-orphan'); await fs.mkdir(run, { mode: 0o700 });
 const { child } = spawnNativeGuarded(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { cwd: root, env: process.env });
 child.stdout?.resume(); child.stderr?.resume();
 try {
  const identity = readProcessGroupIdentitySync(child.pid!); expect(identity).not.toBeNull();
  await fs.writeFile(path.join(run, 'auth.json'), 'synthetic credential', { mode: 0o600 });
  await fs.writeFile(path.join(run, 'lease.json'), JSON.stringify({ version: 1, parentPid: 2147483647, parentStart: 'never', child: identity }), { mode: 0o600 });
  expect(await recoverNativeRuns(root)).toBe(1); await expect(fs.stat(run)).rejects.toThrow();
 } finally { try { process.kill(-child.pid!, 'SIGKILL'); } catch {} await fs.rm(root, { recursive: true, force: true }); }
});
