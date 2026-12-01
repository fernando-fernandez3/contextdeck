import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { expect, it } from 'vitest';
import { executeSupervisedCommand } from '../src/process.js';
import { spawnNativeGuarded } from '../src/native-spawn.js';

it('requires registration handshake before the credential-bearing process starts', async () => {
 const root = await fs.mkdtemp(path.join(os.tmpdir(), 'native-handshake-'));
 const marker = path.join(root, 'started');
 const { child, start } = spawnNativeGuarded(process.execPath, ['-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'synthetic')`], { cwd: root, env: process.env }, true);
 try {
  await new Promise(r => setTimeout(r, 100)); await expect(fs.stat(marker)).rejects.toThrow();
  start(); await once(child, 'close'); expect(await fs.readFile(marker, 'utf8')).toBe('synthetic');
 } finally { try { process.kill(-child.pid!, 'SIGKILL'); } catch {} await fs.rm(root, { recursive: true, force: true }); }
});
it.each([false, true])('SIGKILL of the parent closes the guard at launch boundary / active=%s', async active => {
 const root = await fs.mkdtemp(path.join(os.tmpdir(), 'native-parent-death-'));
 // Use built production module in a separate parent to exercise actual kernel fd
 // close on SIGKILL, not a simulated finally or manual child cleanup.
 const module = path.resolve('dist/native-spawn.js');
 const marker = path.join(root, 'heartbeat');
 const code = `import { spawnNativeGuarded } from ${JSON.stringify('file://' + module)};
 const {child,start}=spawnNativeGuarded(process.execPath,['-e',${JSON.stringify(`setInterval(()=>require('node:fs').appendFileSync(${JSON.stringify(marker)},'x'),20)`)}],{cwd:${JSON.stringify(root)},env:process.env},true);
 ${active ? 'start();' : ''}
 process.stdout.write(String(child.pid)+'\\n'); setInterval(()=>{},1000);`;
 const parent = spawn(process.execPath, ['--input-type=module', '-e', code], { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
 let guardianPid = 0;
 try {
  const [data] = await once(parent.stdout, 'data'); guardianPid = Number(data.toString().trim()); expect(guardianPid).toBeGreaterThan(1);
  if (active) for (let i = 0; i < 100 && !(await fs.stat(marker).catch(() => null)); i++) await new Promise(r => setTimeout(r, 10));
  parent.kill('SIGKILL'); await once(parent, 'close'); await new Promise(r => setTimeout(r, 150));
  const before = await fs.readFile(marker, 'utf8').catch(() => ''); await new Promise(r => setTimeout(r, 150));
  expect(await fs.readFile(marker, 'utf8').catch(() => '')).toBe(before);
  if (active) expect(before.length).toBeGreaterThan(0); else expect(before).toBe('');
 } finally { parent.kill('SIGKILL'); if (guardianPid > 1) { try { process.kill(-guardianPid, 'SIGKILL'); } catch {} } await fs.rm(root, { recursive: true, force: true }); }
});
it('guards timeouts, pre-aborted calls and callback registration failure', async () => {
 for (const patch of [{ timeoutMs: 50 }, { signal: AbortSignal.abort() }, { onSpawn: () => { throw new Error('synthetic registration failure'); } }]) {
  const result = await executeSupervisedCommand({ argv: [process.execPath, '-e', 'setInterval(()=>{},1000)'], cwd: os.tmpdir(), env: process.env, timeoutMs: 5000, parentDeathGuard: true, ...patch });
  expect(result).toMatchObject({ ok: false, terminated: true });
 }
});
it('does not execute native code during the spawn-to-registration boundary', async () => {
 const root = await fs.mkdtemp(path.join(os.tmpdir(), 'native-register-'));
 const marker = path.join(root, 'opened-auth'); let executedBeforeRegistration = false;
 try {
  const sync = await import('node:fs');
  const result = await executeSupervisedCommand({ argv: [process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)},'synthetic')`], cwd: root, env: process.env, timeoutMs: 5000, parentDeathGuard: true,
   onSpawn: () => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250); executedBeforeRegistration = sync.existsSync(marker); } });
  expect(result.ok).toBe(true); expect(executedBeforeRegistration).toBe(false);
  expect(await fs.readFile(marker, 'utf8')).toBe('synthetic');
 } finally { await fs.rm(root, { recursive: true, force: true }); }
});
it('ignores stdin for parent-death-guarded commands when stdin is omitted so readers reach EOF immediately', async () => {
 const result = await executeSupervisedCommand({
  argv: [process.execPath, '-e', 'process.stdin.resume(); process.stdin.on("end", () => process.stdout.write("eof"));'],
  cwd: os.tmpdir(), env: process.env, timeoutMs: 2000, parentDeathGuard: true,
 });
 expect(result).toMatchObject({ ok: true, timedOut: false, stdout: 'eof' });
});
