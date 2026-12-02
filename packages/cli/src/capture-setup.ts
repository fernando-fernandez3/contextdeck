import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteFile, assertCanonicalOwnedDirectory, findLocalProject, withLocalProjectLock, SecurityError } from '@contextdeck/core';

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
// Parse only the single-quoted argv emitted by this installer, including escaped quotes.
// Do not execute shell text or treat arbitrary commands containing capture-hook as owned.
function installedHookArgs(command: string): string[] | null {
  const args: string[] = []; let word = ''; let quoted = false; let started = false;
  for (let i = 0; i < command.length; i++) {
    const char = command[i];
    if (char === "'") { quoted = !quoted; started = true; }
    else if (!quoted && char === '\\' && command[i + 1] === "'") { word += "'"; i++; }
    else if (!quoted && char === ' ') { if (started) { args.push(word); word = ''; started = false; } }
    else if (quoted || /[a-z-]/.test(char)) { word += char; started = true; }
    else return null;
  }
  if (quoted) return null;
  if (started) args.push(word);
  return args;
}
export type CaptureHookMode = 'both' | 'capture-only' | 'context-only';

/** Shared exact document for the dedicated native profile and generic installer. */
export function generatedCaptureHooks(
  harness: string,
  profile: string,
  modeOrCaptureOnly: boolean | CaptureHookMode = 'both',
): { hooks: Record<string, any[]>; version?: number } {
  const mode: CaptureHookMode =
    typeof modeOrCaptureOnly === 'boolean'
      ? modeOrCaptureOnly
        ? 'capture-only'
        : 'both'
      : modeOrCaptureOnly;
  const cli = fileURLToPath(new URL('./index.js', import.meta.url));
  const hooks: Record<string, any[]> = {};
  const add = (subcommand: string, events: string[]) => {
    const prefix = `${quote(process.execPath)} ${quote(cli)} ${subcommand} ${quote(harness)} ${quote(profile)} `;
    for (const event of events) {
      const command = prefix + quote(event);
      (hooks[event] ??= []).push(harness === 'cursor' ? { command } : { hooks: [{ type: 'command', command, timeout: 2 }] });
    }
  };
  if (mode !== 'context-only') {
    add('capture-hook', harness === 'cursor' ? ['beforeSubmitPrompt', 'afterAgentResponse', 'stop'] : ['UserPromptSubmit', 'Stop']);
  }
  if (mode !== 'capture-only') {
    add('scoped-hook', harness === 'cursor' ? ['sessionStart', 'postToolUse', 'sessionEnd'] : ['SessionStart', 'UserPromptSubmit', 'SessionEnd']);
  }
  return { ...(harness === 'cursor' ? { version: 1 } : {}), hooks };
}
/** User-scoped hooks merge only the owned capture/delivery commands, including prior install paths. */
export async function setupCaptureHooks(
  projectRoot: string,
  harness: string,
  profile: string,
  uninstall = false,
  mode: CaptureHookMode = 'both',
): Promise<string> {
  const binding = findLocalProject(projectRoot);
  if (!binding?.profiles.some(p => p.harness === harness && p.id === profile)) {
    const defaultRoot =
      harness === 'claude-code'
        ? '~/.claude'
        : harness === 'codex'
          ? '~/.codex'
          : harness === 'cursor'
            ? '~/.cursor'
            : '<profileRoot>';
    throw new SecurityError(
      `Bind the capture profile before installing hooks. Run:\n  cdeck capture bind-profile ${harness} ${profile} ${defaultRoot} --observe --dir ${JSON.stringify(projectRoot)}`,
    );
  }
  if (harness === 'grok-build') return setupGrokLifecycleHooks(projectRoot, profile, uninstall);
  const home = process.env.HOME;
  if (!home) throw new SecurityError('Explicit user HOME is required.');
  const allPossible = generatedCaptureHooks(harness, profile, 'both');
  const generated = generatedCaptureHooks(harness, profile, mode);
  const file = harness === 'claude-code' ? path.join(process.env.CLAUDE_CONFIG_DIR ?? path.join(home, '.claude'), 'settings.json') : harness === 'codex' ? path.join(process.env.CODEX_HOME ?? path.join(home, '.codex'), 'hooks.json') : harness === 'cursor' ? path.join(process.env.CURSOR_CONFIG_DIR ?? path.join(home, '.cursor'), 'hooks.json') : null;
  if (!file) throw new SecurityError('Unsupported hook harness.');
  const configDir = path.dirname(file);
  return withLocalProjectLock(configDir, {}, async () => {
  await fs.mkdir(configDir, { recursive: true, mode: 0o700 });
  const realConfigDir = await fs.realpath(configDir);
  if (realConfigDir !== configDir) {
    throw new SecurityError(
      `Hook configuration crosses a symlink: "${configDir}" resolves to "${realConfigDir}". Use the canonical path directly (on macOS, /tmp is a symlink to /private/tmp).`,
    );
  }
  const stat = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error; });
  if (stat && (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 1024 * 1024 || (process.getuid && stat.uid !== process.getuid()))) throw new SecurityError('Unsafe hook configuration.');
  const raw = await fs.readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return '{}'; throw error; });
  const data = JSON.parse(raw);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new SecurityError('Invalid user hooks document.');
  if (harness === 'cursor' && data.version !== undefined && data.version !== 1) throw new SecurityError('Unsupported Cursor hooks version. Expected version 1; existing configuration was preserved.');
  data.hooks ??= {};
  for (const event of Object.keys(allPossible.hooks)) {
    const current = data.hooks[event] ?? [];
    if (!Array.isArray(current)) throw new SecurityError('Invalid existing hook list.');
    const ownedCommand = (command: unknown) => {
      if (typeof command !== 'string') return false;
      const args = installedHookArgs(command);
      return args?.length === 6 && path.isAbsolute(args[0]) && path.isAbsolute(args[1]) && ['index.js', 'index.ts'].includes(path.basename(args[1])) && ['capture-hook', 'scoped-hook'].includes(args[2]) && args[3] === harness && args[4] === profile && args[5] === event;
    };
    const owned = (entry: any) => harness === 'cursor' ? ownedCommand(entry.command) : Array.isArray(entry.hooks) && entry.hooks.length === 1 && ownedCommand(entry.hooks[0].command);
    data.hooks[event] = current.filter((entry: any) => !owned(entry));
    if (!uninstall && generated.hooks[event]) data.hooks[event].push(...generated.hooks[event]);
    if (!data.hooks[event].length) delete data.hooks[event];
  }
  if (harness === 'cursor') data.version ??= 1;
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await atomicWriteFile(file, JSON.stringify(data, null, 2) + '\n', 0o600);
  return file;
  });
}

/** Dedicated user hook file; no inferred MCP cwd or context-output contract. */
async function setupGrokLifecycleHooks(projectRoot: string, profileId: string, uninstall: boolean): Promise<string> {
  const binding = findLocalProject(projectRoot)!;
  const profile = binding.profiles.find(p => p.harness === 'grok-build' && p.id === profileId);
  if (!profile?.lifecycle || !process.env.HOME) throw new SecurityError('Bind a Grok Build lifecycle profile first.');
  const root = path.join(process.env.HOME, '.grok');
  if (profile.transcriptRoot !== root || (process.env.GROK_HOME && path.resolve(process.env.GROK_HOME) !== root)) throw new SecurityError('Only the documented ~/.grok/hooks location is verified. GROK_HOME hook-directory semantics require native verification; configuration was preserved.');
  assertCanonicalOwnedDirectory(root);
  if (binding.zeroFootprint && (root === binding.projectRoot || root.startsWith(binding.projectRoot + path.sep))) throw new SecurityError('User hook directory must be outside the zero-footprint project.');
  const dir = path.join(root, 'hooks'), file = path.join(dir, `contextdeck-${profileId}.json`);
  const events = ['SessionStart', 'UserPromptSubmit'];
  const cli = fileURLToPath(new URL('./index.js', import.meta.url));
  const hooks = Object.fromEntries(events.map(event => [event, [{ hooks: [{ type: 'command', command: [process.execPath, cli, 'lifecycle-hook', 'grok-build', profileId, event].map(quote).join(' '), timeout: 2 }] }]]));
  return withLocalProjectLock(root, {}, async () => {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 }); assertCanonicalOwnedDirectory(dir);
    const stat = await fs.lstat(file).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return null; throw e; });
    if (stat) {
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 32768 || (process.getuid && stat.uid !== process.getuid())) throw new SecurityError('Unsafe existing lifecycle hooks file.');
      const old = JSON.parse(await fs.readFile(file, 'utf8'));
      const owned = old && Object.keys(old).join() === 'hooks' && old.hooks && Object.keys(old.hooks).length === 2 && events.every(event => {
        const entries = old.hooks[event], h = entries?.[0]?.hooks?.[0];
        const args = typeof h?.command === 'string' ? installedHookArgs(h.command) : null;
        return Array.isArray(entries) && entries.length === 1 && Object.keys(entries[0]).join() === 'hooks' && entries[0].hooks.length === 1 && h.type === 'command' && h.timeout === 2 && Object.keys(h).length === 3 && args?.length === 6 && path.isAbsolute(args[0]) && path.isAbsolute(args[1]) && path.basename(args[1]) === 'index.js' && args.slice(2).join('\0') === ['lifecycle-hook', 'grok-build', profileId, event].join('\0');
      });
      if (!owned) throw new SecurityError('Lifecycle hook file has unowned content; preserve it and choose another profile ID.');
    }
    if (uninstall) { if (stat) await fs.unlink(file); }
    else await atomicWriteFile(file, JSON.stringify({ hooks }, null, 2) + '\n', 0o600);
    return file;
  });
}
