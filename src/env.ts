import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicWriteFile, resolveV2Home } from './store.js';

export function resolveDaemonEnvPath(homeDir?: string): string {
  return path.join(resolveV2Home(homeDir), 'daemon.env');
}

export function parseDotEnv(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const stripped = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eq = stripped.indexOf('=');
    if (eq <= 0) continue;
    const key = stripped.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let val = stripped.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

/**
 * Loads optional `$CONTEXTDECK_HOME/daemon.env` (0600) so background launchd/systemd daemons
 * can pass corporate/custom CLI endpoint & auth variables without inheriting an interactive shell.
 */
export function loadDaemonEnv(homeDir?: string): Record<string, string> {
  const file = resolveDaemonEnvPath(homeDir);
  if (!fsSync.existsSync(file)) return {};
  try {
    const st = fsSync.lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink() || st.size > 64 * 1024) return {};
    if (process.getuid && st.uid !== process.getuid()) return {};
    return parseDotEnv(fsSync.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

export async function savePreservedDaemonEnv(
  varNames: string[],
  sourceEnv: NodeJS.ProcessEnv = process.env,
  homeDir?: string,
): Promise<{ file: string; writtenKeys: string[] }> {
  const file = resolveDaemonEnvPath(homeDir);
  const existing = loadDaemonEnv(homeDir);
  const merged: Record<string, string> = { ...existing };
  const writtenKeys: string[] = [];

  for (const name of varNames) {
    const key = name.trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    const val = sourceEnv[key];
    if (val !== undefined) {
      merged[key] = val;
      writtenKeys.push(key);
    }
  }

  const lines = [
    '# ContextDeck daemon environment overrides (0600, loaded by launchd/systemd & CLI synthesis)',
    ...Object.entries(merged).map(([k, v]) => `${k}=${JSON.stringify(v)}`),
    '',
  ];
  await atomicWriteFile(file, lines.join('\n'), 0o600);
  return { file, writtenKeys };
}

export function buildSynthesizerEnv(homeDir?: string): NodeJS.ProcessEnv {
  const daemonEnv = loadDaemonEnv(homeDir);
  // Explicit process.env wins over daemon.env when running interactively;
  // under launchd `/usr/bin/env -i`, daemon.env fills in the needed endpoint/auth vars.
  return {
    ...daemonEnv,
    ...process.env,
  };
}

export async function ensureDaemonEnvReadable(homeDir?: string): Promise<boolean> {
  const file = resolveDaemonEnvPath(homeDir);
  return fs.stat(file).then(() => true).catch(() => false);
}
