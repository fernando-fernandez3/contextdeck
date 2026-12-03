import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { atomicWriteFile, resolveV2Home } from './store.js';
import { savePreservedDaemonEnv } from './env.js';

const execFileAsync = promisify(execFile);

export type DaemonAction = 'install' | 'status' | 'start' | 'stop' | 'restart' | 'uninstall';

export interface DaemonOptions {
  homeDir?: string;
  port?: number;
  nodePath?: string;
  entryPath?: string;
  preserveEnv?: string[];
}

export interface DaemonResult {
  action: DaemonAction;
  platform: string;
  serviceId: string;
  serviceFile: string;
  port: number;
  installed: boolean;
  running: boolean;
  message: string;
}

function xmlEscape(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!);
}

function serviceSpec(options: DaemonOptions) {
  const home = os.homedir();
  const contextHome = resolveV2Home(options.homeDir);
  const port = options.port ?? 4310;
  const serviceId = 'com.contextdeck.daemon';
  const nodePath = options.nodePath ?? process.execPath;
  const entryPath = options.entryPath ?? path.resolve(import.meta.dirname, 'cli.js');
  const logDir = path.join(contextHome, 'logs');
  const minimalPath = `${path.dirname(nodePath)}:${path.join(home, '.local', 'bin')}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`;

  if (process.platform === 'darwin') {
    const file = path.join(home, 'Library', 'LaunchAgents', `${serviceId}.plist`);
    const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(serviceId)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/env</string>
    <string>-i</string>
    <string>HOME=${xmlEscape(home)}</string>
    <string>PATH=${xmlEscape(minimalPath)}</string>
    <string>CONTEXTDECK_HOME=${xmlEscape(contextHome)}</string>
    <string>${xmlEscape(nodePath)}</string>
    <string>${xmlEscape(entryPath)}</string>
    <string>serve</string>
    <string>--port</string>
    <string>${port}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${xmlEscape(path.join(logDir, 'daemon.out.log'))}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(path.join(logDir, 'daemon.err.log'))}</string>
</dict>
</plist>
`;
    return { serviceId, file, content, logDir, port, kind: 'launchd' as const };
  }

  const file = path.join(home, '.config', 'systemd', 'user', 'contextdeck.service');
  const content = `[Unit]
Description=ContextDeck Living Project Dossier Server & Auto-Sync Watcher
After=network.target

[Service]
Type=simple
Environment="HOME=${home}"
Environment="PATH=${minimalPath}"
Environment="CONTEXTDECK_HOME=${contextHome}"
ExecStart=${nodePath} ${entryPath} serve --port ${port}
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
`;
  return { serviceId: 'contextdeck.service', file, content, logDir, port, kind: 'systemd' as const };
}

async function isDaemonRunning(spec: ReturnType<typeof serviceSpec>): Promise<boolean> {
  if (spec.kind === 'launchd') {
    const uid = process.getuid?.() ?? 501;
    try {
      const { stdout } = await execFileAsync('launchctl', ['print', `gui/${uid}/${spec.serviceId}`], { timeout: 4000 });
      return stdout.includes('state = running');
    } catch {
      return false;
    }
  }
  try {
    const { stdout } = await execFileAsync('systemctl', ['--user', 'is-active', spec.serviceId], { timeout: 4000 });
    return stdout.trim() === 'active';
  } catch {
    return false;
  }
}

export async function manageV2Daemon(action: DaemonAction, options: DaemonOptions = {}): Promise<DaemonResult> {
  const realNode = await fs.realpath(options.nodePath ?? process.execPath);
  const realEntry = await fs.realpath(options.entryPath ?? path.resolve(import.meta.dirname, 'cli.js'));
  const spec = serviceSpec({ ...options, nodePath: realNode, entryPath: realEntry });
  const uid = process.getuid?.() ?? 501;

  if (action === 'install') {
    await fs.mkdir(spec.logDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(path.dirname(spec.file), { recursive: true, mode: 0o700 });
    const dir = path.dirname(spec.file);
    const realDir = await fs.realpath(dir);
    if (realDir !== dir) {
      throw new Error(`Service directory crosses a symlink: "${dir}" resolves to "${realDir}".`);
    }
    let envNote = '';
    if (options.preserveEnv && options.preserveEnv.length > 0) {
      const saved = await savePreservedDaemonEnv(options.preserveEnv, process.env, options.homeDir);
      envNote = ` Saved ${saved.writtenKeys.length} env var(s) to ${saved.file}.`;
    }
    await atomicWriteFile(spec.file, spec.content, 0o600);
    if (spec.kind === 'systemd') {
      await execFileAsync('systemctl', ['--user', 'daemon-reload']).catch(() => {});
    }
    return {
      action,
      platform: process.platform,
      serviceId: spec.serviceId,
      serviceFile: spec.file,
      port: spec.port,
      installed: true,
      running: await isDaemonRunning(spec),
      message: `Installed ${spec.serviceId} on 127.0.0.1:${spec.port}.${envNote} Run \`cdeck daemon start\` (or \`restart\`) to launch.`,
    };
  }

  if (action === 'start') {
    if (!fsSync.existsSync(spec.file)) {
      await manageV2Daemon('install', options);
    }
    if (spec.kind === 'launchd') {
      await execFileAsync('launchctl', ['bootout', `gui/${uid}`, spec.file]).catch(() => {});
      await execFileAsync('launchctl', ['bootstrap', `gui/${uid}`, spec.file]);
      await execFileAsync('launchctl', ['kickstart', '-k', `gui/${uid}/${spec.serviceId}`]).catch(() => {});
    } else {
      await execFileAsync('systemctl', ['--user', 'enable', '--now', spec.serviceId]);
    }
    const running = await isDaemonRunning(spec);
    return {
      action,
      platform: process.platform,
      serviceId: spec.serviceId,
      serviceFile: spec.file,
      port: spec.port,
      installed: true,
      running,
      message: running
        ? `ContextDeck daemon running at http://127.0.0.1:${spec.port}`
        : `Daemon launch requested; check logs in ${spec.logDir}`,
    };
  }

  if (action === 'restart') {
    await manageV2Daemon('install', options);
    return manageV2Daemon('start', options);
  }

  if (action === 'stop') {
    if (spec.kind === 'launchd') {
      await execFileAsync('launchctl', ['bootout', `gui/${uid}`, spec.file]).catch(() => {});
    } else {
      await execFileAsync('systemctl', ['--user', 'stop', spec.serviceId]).catch(() => {});
    }
    return {
      action,
      platform: process.platform,
      serviceId: spec.serviceId,
      serviceFile: spec.file,
      port: spec.port,
      installed: fsSync.existsSync(spec.file),
      running: false,
      message: `Stopped ${spec.serviceId}.`,
    };
  }

  if (action === 'uninstall') {
    await manageV2Daemon('stop', options);
    await fs.rm(spec.file, { force: true }).catch(() => {});
    if (spec.kind === 'systemd') {
      await execFileAsync('systemctl', ['--user', 'daemon-reload']).catch(() => {});
    }
    return {
      action,
      platform: process.platform,
      serviceId: spec.serviceId,
      serviceFile: spec.file,
      port: spec.port,
      installed: false,
      running: false,
      message: `Uninstalled ${spec.serviceId}.`,
    };
  }

  const installed = fsSync.existsSync(spec.file);
  const running = installed ? await isDaemonRunning(spec) : false;
  return {
    action: 'status',
    platform: process.platform,
    serviceId: spec.serviceId,
    serviceFile: spec.file,
    port: spec.port,
    installed,
    running,
    message: running
      ? `Running at http://127.0.0.1:${spec.port}`
      : installed
        ? 'Installed but stopped.'
        : 'Not installed.',
  };
}
