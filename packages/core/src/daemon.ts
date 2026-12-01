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
  const env = { HOME: options.home, CONTEXTDECK_HOME: options.contextHome ?? resolveContextDeckHome({ homeDir: options.home, env: {} }), PATH: `${path.dirname(options.node)}:/usr/bin:/bin` };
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

async function manageDaemonUnlocked(action: 'install' | 'status' | 'start' | 'stop' | 'uninstall', options: DaemonOptions) {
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
    await fs.mkdir(path.dirname(definition.file), { recursive: true, mode: 0o700 });
    if (await fs.realpath(path.dirname(definition.file)) !== path.dirname(definition.file)) throw new SecurityError('Service directory crosses a symlink.');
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
    return { installed: true, id: definition.id, state: result.ok ? 'running' : 'stopped_or_unavailable' };
  }
  const domain = `gui/${process.getuid?.() ?? 0}`;
  let argv: string[];
  if (definition.platform === 'linux') {
    if (action === 'start') {
      const reload = await execute(['/usr/bin/systemctl', '--user', 'daemon-reload'], managerEnv);
      if (!reload.ok) throw new Error('User systemd is unavailable. Run cdeck serve or enable a user service manager.');
    }
    argv = ['/usr/bin/systemctl', '--user', action === 'start' ? 'start' : 'stop', `${definition.id}.service`];
  } else {
    if (action === 'start' && (await execute(['/bin/launchctl', 'print', `${domain}/${definition.id}`], managerEnv)).ok) return { installed: true, id: definition.id, state: 'started' };
    argv = ['/bin/launchctl', ...(action === 'start' ? ['bootstrap', domain, definition.file] : ['bootout', `${domain}/${definition.id}`])];
  }
  const result = await execute(argv, managerEnv);
  if (!result.ok && !(action !== 'start' && /not found|not loaded|not exist|could not find/i.test(result.stderr))) throw new Error(`User service ${action} failed: ${result.stderr.slice(0, 500)}`);
  if (action === 'uninstall') {
    await fs.rm(definition.file, { force: true }); await fs.rm(manifestPath, { force: true });
    return { installed: false, id: definition.id, state: 'uninstalled' };
  }
  return { installed: true, id: definition.id, state: action === 'start' ? 'started' : 'stopped' };
}

export async function manageDaemon(action: 'install' | 'status' | 'start' | 'stop' | 'uninstall', options: DaemonOptions) {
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
