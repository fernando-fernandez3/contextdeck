import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import { assertCanonicalOwnedDirectory } from './local-projects.js';
import path from 'node:path';
import crypto from 'node:crypto';
import lockfile from 'proper-lockfile';
import { atomicWriteFile } from './txn.js';
import { SecurityError } from './errors.js';
import { executeSupervisedCommand } from './process.js';
import { resolveContextDeckHome } from './workspace.js';

export type DaemonExecutor = (argv: string[], env: NodeJS.ProcessEnv) => Promise<{ ok: boolean; stdout: string; stderr: string }>;
export type DaemonAction = 'install' | 'status' | 'start' | 'restart' | 'stop' | 'uninstall';
const digest = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const xml = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!);
const unitQuote = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%').replace(/\$/g, '$$')}"`;
export interface DaemonOptions { deckDir: string; node: string; entry: string; port?: number; home: string; contextHome?: string; platform?: string; execute?: DaemonExecutor; managerEnv?: NodeJS.ProcessEnv }
export function daemonDefinition(options: DaemonOptions) {
  for (const value of [options.deckDir, options.node, options.entry, options.home, options.contextHome ?? options.home]) if (!path.isAbsolute(value) || /[\r\n\0]/.test(value)) throw new SecurityError('Daemon paths must be absolute single-line paths.');
  const port = options.port ?? 4310;
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new SecurityError('Daemon port must be between 1024 and 65535.');
  const platform = options.platform ?? process.platform;
  if (!['linux', 'darwin'].includes(platform)) throw new SecurityError('User services support Linux systemd and macOS launchd only.');
  const id = `contextdeck.${digest(options.deckDir).slice(0, 16)}`;
  const pathParts = [path.dirname(options.node), ...(platform === 'darwin' ? ['/opt/homebrew/bin', '/usr/local/bin'] : []), '/usr/bin', '/bin'];
  const env = { HOME: options.home, CONTEXTDECK_HOME: options.contextHome ?? resolveContextDeckHome({ homeDir: options.home, env: {} }), PATH: [...new Set(pathParts)].join(':') };
  // User managers merge their environment into jobs. Clear it before Node can
  // interpret NODE_OPTIONS or provider/config variables, not inside daemon run.
  const loaderEnv = { LD_PRELOAD: '', LD_AUDIT: '', LD_LIBRARY_PATH: '', DYLD_INSERT_LIBRARIES: '', DYLD_LIBRARY_PATH: '', DYLD_FRAMEWORK_PATH: '', DYLD_FALLBACK_LIBRARY_PATH: '', DYLD_FALLBACK_FRAMEWORK_PATH: '' };
  const argv = ['/usr/bin/env', '-i', ...Object.entries(env).map(([key, value]) => `${key}=${value}`), options.node, options.entry, 'daemon', 'run', '--dir', options.deckDir, '--port', String(port)];
  const file = platform === 'darwin' ? path.join(options.home, 'Library/LaunchAgents', `${id}.plist`) : path.join(options.home, '.config/systemd/user', `${id}.service`);
  const content = platform === 'darwin'
    ? `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>Label</key><string>${id}</string><key>ProgramArguments</key><array>${argv.map(a => `<string>${xml(a)}</string>`).join('')}</array><key>EnvironmentVariables</key><dict>${Object.entries({ ...env, ...loaderEnv }).map(([k,v]) => `<key>${k}</key><string>${xml(v)}</string>`).join('')}</dict><key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>10</integer><key>Umask</key><integer>63</integer></dict></plist>\n`
    : `[Unit]\nDescription=ContextDeck local workspace\nStartLimitIntervalSec=60\nStartLimitBurst=3\n[Service]\nType=simple\nExecStart=${argv.map(unitQuote).join(' ')}\nEnvironment=${Object.entries(env).map(([k,v]) => unitQuote(`${k}=${v}`)).join(' ')}\nUnsetEnvironment=${Object.keys(loaderEnv).join(' ')}\nWorkingDirectory=${unitQuote(options.home)}\nUMask=0077\nRestart=on-failure\nRestartSec=10\nKillMode=control-group\n[Install]\nWantedBy=default.target\n`;
  return { id, file, content, env, platform };
}

async function manageDaemonUnlocked(action: DaemonAction, options: DaemonOptions) {
  const definition = daemonDefinition(options);
  const manifestDir = path.join(definition.env.CONTEXTDECK_HOME, 'services');
  const manifestPath = path.join(manifestDir, `${definition.id}.json`);
  // Connection settings belong to the manager client only, never the service unit.
  const managerEnv: NodeJS.ProcessEnv = { ...definition.env };
  const supplied = options.managerEnv ?? process.env;
  if (definition.platform === 'linux' && supplied.XDG_RUNTIME_DIR) {
    const runtime = supplied.XDG_RUNTIME_DIR;
    if (!path.isAbsolute(runtime) || /[\r\n\0;%]/.test(runtime)) throw new SecurityError('Invalid manager runtime directory.');
    const st = await fs.lstat(runtime);
    if (!st.isDirectory() || st.isSymbolicLink() || (st.mode & 0o077) || await fs.realpath(runtime) !== runtime || (process.getuid && st.uid !== process.getuid())) throw new SecurityError('Unsafe manager runtime directory.');
    managerEnv.XDG_RUNTIME_DIR = runtime;
    const bus = supplied.DBUS_SESSION_BUS_ADDRESS;
    if (bus && bus !== `unix:path=${path.join(runtime, 'bus')}`) throw new SecurityError('Unsupported manager bus address.');
    if (bus) managerEnv.DBUS_SESSION_BUS_ADDRESS = bus;
  } else if (definition.platform === 'linux' && supplied.DBUS_SESSION_BUS_ADDRESS) throw new SecurityError('Manager bus requires a validated runtime directory.');
  const execute = options.execute ?? (async (argv, env) => executeSupervisedCommand({ argv, env, cwd: options.home, timeoutMs: 15000 }));
  const readManifest = async () => {
    const stat = await fs.lstat(manifestPath).catch(() => null);
    if (!stat) return null;
    if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid())) throw new SecurityError('Unsafe service manifest.');
    return JSON.parse(await fs.readFile(manifestPath, 'utf8')) as { file: string; hash: string; id: string; previousHash?: string };
  };
  let manifest = await readManifest();
  if (action === 'install') {
    for (const executable of [options.node, options.entry]) {
      const stat = await fs.stat(executable); if (!stat.isFile() || await fs.realpath(executable) !== executable) throw new SecurityError('Use canonical installed executable paths.');
    }
    const existing = await fs.readFile(definition.file, 'utf8').catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error; });
    if (existing && (!manifest || digest(existing) !== manifest.hash && digest(existing) !== manifest.previousHash)) throw new SecurityError('Service path is not owned by this installation.');
    const serviceDir = path.dirname(definition.file);
    await fs.mkdir(serviceDir, { recursive: true, mode: 0o700 });
    const realServiceDir = await fs.realpath(serviceDir);
    if (realServiceDir !== serviceDir) {
      throw new SecurityError(
        `Service directory crosses a symlink: "${serviceDir}" resolves to "${realServiceDir}". Use the canonical path directly.`,
      );
    }
    await fs.mkdir(manifestDir, { recursive: true, mode: 0o700 });
    manifest = { id: definition.id, file: definition.file, hash: digest(definition.content), ...(existing ? { previousHash: digest(existing) } : {}) };
    // Manifest first makes a partial installation reviewable and uninstallable.
    await atomicWriteFile(manifestPath, JSON.stringify(manifest) + '\n', 0o600);
    await atomicWriteFile(definition.file, definition.content, 0o600);
    delete manifest.previousHash;
    await atomicWriteFile(manifestPath, JSON.stringify(manifest) + '\n', 0o600);
    return { installed: true, id: definition.id, state: 'installed', message: 'Installed. Run cdeck daemon start to launch the service.' };
  }
  if (!manifest) return { installed: false, id: definition.id, state: 'not_installed' };
  if (manifest.file !== definition.file || manifest.id !== definition.id) throw new SecurityError('Service manifest identity mismatch.');
  const st = await fs.lstat(manifest.file).catch(() => null);
  if (st && (!st.isFile() || st.isSymbolicLink() || (st.mode & 0o022) || (process.getuid && st.uid !== process.getuid()) || ![manifest.hash, manifest.previousHash].includes(digest(await fs.readFile(manifest.file, 'utf8'))))) throw new SecurityError('Installed service changed. Refusing to manage another service.');
  if (action === 'status') {
    if (!st) return { installed: false, id: definition.id, state: 'partial' };
    const result = await execute(definition.platform === 'linux' ? ['/usr/bin/systemctl', '--user', 'is-active', `${definition.id}.service`] : ['/bin/launchctl', 'print', `gui/${process.getuid?.() ?? 0}/${definition.id}`], managerEnv);
    if (definition.platform === 'linux') return { installed: true, id: definition.id, state: result.ok ? 'running' : result.stdout.trim() === 'failed' ? 'failed' : 'stopped_or_unavailable' };
    // launchctl print succeeds for loaded jobs even when they have no process.
    // Never report a crash/retry loop as a healthy running service.
    const pid = Number(result.stdout.match(/^\s*pid = (\d+)\s*$/m)?.[1]);
    const state = result.stdout.match(/^\s*state = (.+)\s*$/m)?.[1]?.trim();
    const lastExitCode = Number(result.stdout.match(/^\s*last exit code = (-?\d+)\s*$/m)?.[1]);
    return { installed: true, id: definition.id,
      state: !result.ok ? 'stopped_or_unavailable' : state === 'running' && pid > 0 ? 'running' : Number.isFinite(lastExitCode) && lastExitCode !== 0 ? 'failed' : 'loaded',
      ...(pid > 0 ? { pid } : {}), ...(Number.isFinite(lastExitCode) ? { lastExitCode } : {}) };
  }
  const domain = `gui/${process.getuid?.() ?? 0}`;
  let argv: string[];
  if (definition.platform === 'linux') {
    if (action === 'start' || action === 'restart') {
      const reload = await execute(['/usr/bin/systemctl', '--user', 'daemon-reload'], managerEnv);
      if (!reload.ok) throw new Error('User systemd is unavailable. Run cdeck serve or enable a user service manager.');
    }
    argv = ['/usr/bin/systemctl', '--user', action === 'start' || action === 'restart' ? action : 'stop', `${definition.id}.service`];
  } else {
    if (action === 'start' || action === 'restart') {
      const loaded = await execute(['/bin/launchctl', 'print', `${domain}/${definition.id}`], managerEnv);
      if (loaded.ok) {
        if (action === 'start') return { installed: true, id: definition.id, state: 'started' };
        // Unload before loading the current definition, so an explicit reinstall
        // followed by restart applies changed paths/ports as well as replacing PID.
        const stopped = await execute(['/bin/launchctl', 'bootout', `${domain}/${definition.id}`], managerEnv);
        if (!stopped.ok) throw new Error(`User service restart failed: ${stopped.stderr.slice(0, 500)}`);
      }
    }
    argv = ['/bin/launchctl', ...(action === 'start' || action === 'restart' ? ['bootstrap', domain, definition.file] : ['bootout', `${domain}/${definition.id}`])];
  }
  let result = await execute(argv, managerEnv);
  // bootout can return while launchd is still tearing the old job down. A
  // bootstrap during that interval returns EIO, even for the valid owned plist.
  // Retry this specific transition briefly; never fall back to another domain
  // or elevated privileges, and preserve the manager error if it persists.
  if (definition.platform === 'darwin' && (action === 'start' || action === 'restart')) {
    const deadline = Date.now() + 5000;
    while (!result.ok && /bootstrap failed: 5:/i.test(result.stderr) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 250));
      result = await execute(argv, managerEnv);
    }
  }
  if (!result.ok && !(['stop', 'uninstall'].includes(action) && /not found|not loaded|not exist|could not find|no such process/i.test(result.stderr))) throw new Error(`User service ${action} failed: ${result.stderr.slice(0, 500)}`);
  if (action === 'uninstall') {
    await fs.rm(definition.file, { force: true }); await fs.rm(manifestPath, { force: true });
    return { installed: false, id: definition.id, state: 'uninstalled' };
  }
  return { installed: true, id: definition.id, state: action === 'start' ? 'started' : action === 'restart' ? 'restarted' : 'stopped' };
}

export async function manageDaemon(action: DaemonAction, options: DaemonOptions) {
  const directory = path.join(daemonDefinition(options).env.CONTEXTDECK_HOME, 'services');
  await fs.mkdir(directory, { recursive: true, mode: 0o700 }); assertCanonicalOwnedDirectory(directory);
  const sentinel = path.join(directory, '.management');
  const handle = await fs.open(sentinel, constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600); await handle.close();
  const release = await lockfile.lock(sentinel, { realpath: false, stale: 15000, update: 5000, retries: { retries: 20, minTimeout: 25, maxTimeout: 100 } });
  try { return await manageDaemonUnlocked(action, options); } finally { await release(); }
}

export async function acquireSupervisor(deckDir: string): Promise<() => Promise<void>> {
  const directory = path.join(deckDir, '.runtime'); await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  assertCanonicalOwnedDirectory(directory);
  const sentinel = path.join(directory, 'supervisor.sentinel');
  const handle = await fs.open(sentinel, constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600); await handle.close();
  return lockfile.lock(sentinel, { realpath: false, stale: 15000, update: 5000, retries: 0 });
}
