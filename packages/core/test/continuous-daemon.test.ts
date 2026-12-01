import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { daemonDefinition, manageDaemon, acquireSupervisor } from '../src/index.js';
it('escapes service paths and controls only owned units through an injected executor', async () => {
 const home = await fs.mkdtemp(path.join(os.tmpdir(), 'daemon home-%-')); const calls: string[][] = [];
 const deckDir = path.join(home, 'deck'); await fs.mkdir(deckDir);
 const entry = path.join(home, 'cli.js'); await fs.writeFile(entry, '// fixture');
 const options = { home, deckDir, entry, node: await fs.realpath(process.execPath), platform: 'linux', execute: async (argv: string[]) => { calls.push(argv); return { ok: true, stdout: '', stderr: '' }; } };
 try {
  const linux = daemonDefinition(options); expect(linux.content).toContain('%%'); expect(linux.content).not.toContain('0.0.0.0');
  const mac = daemonDefinition({ ...options, platform: 'darwin', entry: '/tmp/cli<&.js' }); expect(mac.content).toContain('cli&lt;&amp;.js');
  expect((await manageDaemon('install', options)).state).toBe('installed'); expect(calls).toEqual([]);
  await manageDaemon('install', options); await manageDaemon('start', options); await manageDaemon('stop', options);
  expect(calls.every(args => args[0] === '/usr/bin/systemctl')).toBe(true);
  await manageDaemon('uninstall', options); expect((await manageDaemon('uninstall', options)).state).toBe('not_installed');
  const release = await acquireSupervisor(deckDir); await expect(acquireSupervisor(deckDir)).rejects.toThrow(); await release();
  await manageDaemon('install', options); await fs.writeFile(linux.file, 'unowned service');
  await expect(manageDaemon('stop', options)).rejects.toThrow('changed');
 } finally { await fs.rm(home, { recursive: true, force: true }); }
});
it('supports idempotent launchd lifecycle and missing units with fixture executors only', async () => {
 const home = await fs.mkdtemp(path.join(os.tmpdir(), 'launchd-fixture-'));
 try {
  const deckDir = path.join(home, 'deck'); await fs.mkdir(deckDir); const entry = path.join(home, 'cli.js'); await fs.writeFile(entry, '// fixture');
  let loaded = false; let bootstraps = 0;
  const options = { home, deckDir, entry, node: await fs.realpath(process.execPath), platform: 'darwin', execute: async (argv: string[]) => {
    expect(argv[0]).toBe('/bin/launchctl');
    if (argv[1] === 'print') return { ok: loaded, stdout: loaded ? 'state = running\n\tpid = 123\n' : '', stderr: 'not found' };
    if (argv[1] === 'bootstrap') { loaded = true; bootstraps++; return { ok: true, stdout: '', stderr: '' }; }
    const prior = loaded; loaded = false; return { ok: prior, stdout: '', stderr: 'not loaded' };
  } };
  await manageDaemon('install', options); await manageDaemon('start', options); await manageDaemon('start', options);
  expect(bootstraps).toBe(1); expect((await manageDaemon('status', options)).state).toBe('running');
  await manageDaemon('stop', options); await manageDaemon('stop', options);
  await fs.rm(daemonDefinition(options).file); expect((await manageDaemon('status', options)).state).toBe('partial');
  await manageDaemon('uninstall', options); expect((await manageDaemon('uninstall', options)).state).toBe('not_installed');
 } finally { await fs.rm(home, { recursive: true, force: true }); }
});

it('restarts owned launchd jobs and distinguishes a loaded crash from a running process', async () => {
 const home = await fs.mkdtemp(path.join(os.tmpdir(), 'launchd-restart-'));
 try {
  const deckDir = path.join(home, 'deck'); await fs.mkdir(deckDir);
  const entry = path.join(home, 'cli.js'); await fs.writeFile(entry, '// fixture');
  let loaded = false; let teardownPending = false; let output = 'state = waiting\nlast exit code = 1\n'; const calls: string[][] = [];
  const options = { home, deckDir, entry, node: await fs.realpath(process.execPath), platform: 'darwin', execute: async (argv: string[]) => {
   calls.push(argv);
   if (argv[1] === 'print') return { ok: loaded, stdout: loaded ? output : '', stderr: loaded ? '' : 'Could not find service' };
   if (argv[1] === 'bootstrap') {
    if (teardownPending) { teardownPending = false; return { ok: false, stdout: '', stderr: 'Bootstrap failed: 5: Input/output error' }; }
    loaded = true;
   }
   if (argv[1] === 'bootout') { loaded = false; teardownPending = true; }
   return { ok: true, stdout: '', stderr: '' };
  } };
  await manageDaemon('install', options); await manageDaemon('start', options);
  expect((await manageDaemon('status', options)).state).toBe('failed');
  calls.length = 0;
  expect((await manageDaemon('restart', options)).state).toBe('restarted');
  expect(calls.map(c => c[1])).toEqual(['print', 'bootout', 'bootstrap', 'bootstrap']);
  output = 'state = running\n\tpid = 456\nlast exit code = 1\n';
  expect(await manageDaemon('status', options)).toMatchObject({ state: 'running', pid: 456 });
  await manageDaemon('stop', options); calls.length = 0;
  await manageDaemon('restart', options);
  expect(calls.map(c => c[1])).toEqual(['print', 'bootstrap', 'bootstrap']);
  await fs.writeFile(daemonDefinition(options).file, 'unowned'); calls.length = 0;
  await expect(manageDaemon('restart', options)).rejects.toThrow('changed'); expect(calls).toEqual([]);
 } finally { await fs.rm(home, { recursive: true, force: true }); }
});

it('reloads systemd definitions before restarting only the owned unit', async () => {
 const home = await fs.mkdtemp(path.join(os.tmpdir(), 'systemd-restart-'));
 try {
  const deckDir = path.join(home, 'deck'); await fs.mkdir(deckDir);
  const entry = path.join(home, 'cli.js'); await fs.writeFile(entry, '// fixture');
  const calls: string[][] = [];
  const options = { home, deckDir, entry, node: await fs.realpath(process.execPath), platform: 'linux', execute: async (argv: string[]) => { calls.push(argv); return { ok: true, stdout: '', stderr: '' }; } };
  await manageDaemon('install', options);
  expect((await manageDaemon('restart', options)).state).toBe('restarted');
  expect(calls).toEqual([['/usr/bin/systemctl', '--user', 'daemon-reload'], ['/usr/bin/systemctl', '--user', 'restart', daemonDefinition(options).id + '.service']]);
 } finally { await fs.rm(home, { recursive: true, force: true }); }
});

it('includes standard macOS Homebrew binary directories in LaunchAgent PATH even when node resolves inside Cellar', () => {
  const def = daemonDefinition({
    deckDir: '/Users/dev/.contextdeck/workspaces/demo',
    node: '/opt/homebrew/Cellar/node/22.0.0/bin/node',
    entry: '/opt/homebrew/lib/node_modules/contextdeck/dist/index.js',
    home: '/Users/dev',
    platform: 'darwin',
  });
  expect(def.env.PATH.split(':')).toEqual([
    '/opt/homebrew/Cellar/node/22.0.0/bin',
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
  ]);
  expect(def.content).toContain('/opt/homebrew/bin:/usr/local/bin');
});
