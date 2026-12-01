import { spawn, type SpawnOptionsWithoutStdio } from 'node:child_process';
import type { Writable } from 'node:stream';

// A separate pipe is a parent-lifetime capability, never inherited by the native
// client or its tools. Before GO there is no credential-bearing process. EOF at
// any point kills the entire detached group, including this guardian. No finally
// or signal handler in the parent is needed, including on SIGKILL.
const guardian = `
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const expectedParent = Number(process.argv[1]);
const stop = () => { try { process.kill(-process.pid, 'SIGKILL'); } catch { process.exit(125); } };
if (process.ppid !== expectedParent) stop();
const control = new (require('node:net').Socket)({ fd: 3, readable: true, writable: false });
let started = false;
control.on('error', stop); control.on('end', stop);
control.on('data', data => {
 if (started || data.toString() !== 'GO') return stop();
 started = true;
 if (process.ppid !== expectedParent) return stop();
 const child = spawn(process.argv[2], process.argv.slice(3), { stdio: ['inherit', 'inherit', 'inherit'], shell: false });
 child.on('error', () => process.exit(125));
 child.on('exit', (code, signal) => { if (signal) stop(); else process.exit(code ?? 125); });
});
`;
export function spawnNativeGuarded(binary: string, args: string[], options: SpawnOptionsWithoutStdio, deferStart = false, useStdinPipe = true) {
  const child = spawn(process.execPath, ['-e', guardian, String(process.pid), binary, ...args], { ...options, shell: false, detached: true, stdio: [useStdinPipe ? 'pipe' : 'ignore', 'pipe', 'pipe', 'pipe'] });
  const control = child.stdio[3] as Writable;
  control.on('error', () => {});
  const start = () => control.write('GO');
  // Keep the writable pipe open until child close. Kernel closes it on parent
  // death even between spawn and the caller's synchronous lease registration.
  child.once('exit', () => control.destroy());
  child.once('error', () => control.destroy());
  if (!deferStart) start();
  return { child, start };
}
