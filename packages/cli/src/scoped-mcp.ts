import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { parse as parseToml } from 'smol-toml';
import { z } from 'zod';
import { atomicWriteFile, assertCanonicalOwnedDirectory, readLocalProject, resolveContextDeckHome, withLocalProjectLock, localHash, ContextDeckStore, SecurityError } from '@contextdeck/core';

const Name = z.string().regex(/^contextdeck-[a-z0-9_-]+-[a-f0-9]{16}$/).max(130);
const Registration = z.object({
  version: z.literal(1), name: Name, projectRoot: z.string(), deckDir: z.string(), board: z.string(), boardId: z.string(),
  profile: z.string(), profileRoot: z.string(), bindingRevision: z.string().uuid(), contextHome: z.string(),
  blocks: z.array(z.string().max(16384)).min(1).max(2),
}).strict();
type Registration = z.infer<typeof Registration>;
const nameFor = (r: Pick<Registration, 'projectRoot' | 'deckDir' | 'board' | 'profile'>) => `contextdeck-${r.board}-${localHash(JSON.stringify([r.projectRoot, r.deckDir, r.board, r.profile])).slice(0, 16)}`;
const registrationFile = (home: string, name: string) => path.join(home, 'mcp-registrations', `${Name.parse(name)}.json`);
async function readOwned(file: string, optional = false): Promise<string | null> {
  const st = await fs.lstat(file).catch((e: NodeJS.ErrnoException) => { if (optional && e.code === 'ENOENT') return null; throw e; });
  if (!st) return null;
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || st.size > 1024 * 1024 || (process.getuid && st.uid !== process.getuid())) throw new SecurityError('Unsafe MCP configuration file.');
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await handle.stat();
    if (opened.ino !== st.ino || opened.dev !== st.dev) throw new SecurityError('MCP configuration changed while opening.');
    const buffer = Buffer.alloc(1024 * 1024 + 1), { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > 1024 * 1024) throw new SecurityError('MCP configuration exceeds its read limit.');
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally { await handle.close(); }
}
async function readRegistration(file: string) {
  const raw = (await readOwned(file))!;
  if ((await fs.lstat(file)).mode & 0o077) throw new SecurityError('MCP registration must be private (0600).');
  const registration = Registration.parse(JSON.parse(raw));
  for (const dir of [registration.contextHome, path.dirname(file)]) assertCanonicalOwnedDirectory(dir);
  if (file !== registrationFile(registration.contextHome, registration.name) || registration.name !== nameFor(registration)) throw new SecurityError('MCP registration identity does not match its path.');
  return { registration, raw };
}
function replaceBlock(raw: string, name: string, allowed: string[], replacement: string): string {
  const start = `# contextdeck:${name}:start`, end = `# contextdeck:${name}:end`;
  const parsed: any = parseToml(raw);
  let a = raw.indexOf(start); const b = raw.indexOf(end);
  let outside = raw;
  if (a >= 0 || b >= 0) {
    if (a < 0 || b < a || raw.indexOf(start, a + start.length) !== -1 || raw.indexOf(end, b + end.length) !== -1
      || (a > 0 && raw[a - 1] !== '\n') || (b > 0 && raw[b - 1] !== '\n')) throw new SecurityError('Malformed or duplicate MCP ownership markers; configuration preserved.');
    let stop = b + end.length;
    if (raw.slice(stop, stop + 2) === '\r\n') stop += 2; else if (raw[stop] === '\n') stop++;
    else if (stop !== raw.length) throw new SecurityError('Modified MCP ownership marker; configuration preserved.');
    let current = raw.slice(a, stop);
    if (!allowed.includes(current) && a > 0 && raw[a - 1] === '\n' && allowed.includes('\n' + current)) { a--; current = '\n' + current; }
    if (!allowed.includes(current)) throw new SecurityError('MCP registration was edited; configuration preserved.');
    const block: any = parseToml(current);
    if (!block.mcp_servers?.[name] || !isDeepStrictEqual(parsed.mcp_servers?.[name], block.mcp_servers[name])) throw new SecurityError('MCP markers do not describe the registered table.');
    outside = raw.slice(0, a) + raw.slice(stop);
    const expected = parsed; delete expected.mcp_servers[name];
    if (Object.keys(expected.mcp_servers).length === 0) delete expected.mcp_servers;
    const remaining: any = parseToml(outside);
    if (remaining.mcp_servers && Object.keys(remaining.mcp_servers).length === 0) delete remaining.mcp_servers;
    if (!isDeepStrictEqual(remaining, expected)) throw new SecurityError('MCP markers contain unrelated configuration; preserved.');
    const next = raw.slice(0, a) + replacement + raw.slice(stop); parseToml(next); return next;
  }
  if (parsed.mcp_servers?.[name] !== undefined) throw new SecurityError('MCP name collides with an unowned registration.');
  if (!replacement) return raw;
  const next = outside + (outside && !outside.endsWith('\n') && !replacement.startsWith('\n') ? '\n' : '') + replacement;
  parseToml(next); return next;
}

export async function setupScopedGrokMcp(projectRoot: string, profile: string) {
  const binding = readLocalProject(await fs.realpath(projectRoot));
  if (!binding) throw new SecurityError('Enroll the canonical project before installing scoped MCP.');
  const enrolled = binding.profiles.find(p => p.id === profile && p.harness === 'grok-build' && p.lifecycle);
  const root = path.join(process.env.HOME ?? '', '.grok');
  if (!process.env.HOME || !enrolled || enrolled.transcriptRoot !== root || (process.env.GROK_HOME && path.resolve(process.env.GROK_HOME) !== root)) throw new SecurityError('Select an enrolled profile at the documented ~/.grok location.');
  assertCanonicalOwnedDirectory(root);
  if (binding.zeroFootprint && (root === binding.projectRoot || root.startsWith(binding.projectRoot + path.sep))) throw new SecurityError('User MCP configuration must be outside the zero-footprint project.');
  const contextHome = resolveContextDeckHome(), name = nameFor({ ...binding, profile });
  const file = registrationFile(contextHome, name), config = path.join(root, 'config.toml');
  return withLocalProjectLock(root, {}, () => withLocalProjectLock(binding.projectRoot, {}, async () => {
    if (JSON.stringify(readLocalProject(binding.projectRoot)) !== JSON.stringify(binding)) throw new SecurityError('Enrollment changed during MCP setup.');
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 }); assertCanonicalOwnedDirectory(path.dirname(file));
    assertCanonicalOwnedDirectory(contextHome);
    const priorRaw = await readOwned(file, true), prior = priorRaw ? (await readRegistration(file)).registration : undefined;
    const raw = await readOwned(config, true) ?? '';
    const cli = await fs.realpath(fileURLToPath(new URL('./index.js', import.meta.url)));
    const node = await fs.realpath(process.execPath);
    const block = `\n# contextdeck:${name}:start\n[mcp_servers.${name}]\ncommand = ${JSON.stringify(node)}\nargs = ${JSON.stringify([cli, 'scoped-mcp', file])}\n# contextdeck:${name}:end\n`;
    const next = replaceBlock(raw, name, prior?.blocks ?? [], block);
    const store = new ContextDeckStore({ deckDir: binding.deckDir, projectRoot: binding.projectRoot });
    const registration = Registration.parse({ version: 1, name, projectRoot: binding.projectRoot, deckDir: binding.deckDir, board: binding.board, boardId: (await store.getSnapshot(binding.board)).config.id, profile, profileRoot: root, bindingRevision: binding.revision, contextHome, blocks: [...new Set([...(prior?.blocks ?? []).filter(b => raw.includes(b)), block])] });
    // Retain both exact old/new owned blocks across interrupted installation.
    await atomicWriteFile(file, JSON.stringify(registration) + '\n', 0o600);
    if ((await readOwned(config, true) ?? '') !== raw) throw new SecurityError('MCP configuration changed during setup; retry after reviewing it.');
    await atomicWriteFile(config, next, 0o600);
    await atomicWriteFile(file, JSON.stringify({ ...registration, blocks: [block] }) + '\n', 0o600);
    return { name, config, registration: file, board: binding.board, projectRoot: binding.projectRoot, nativeCompatibility: 'unverified; inspect this named server in Grok before use' };
  }));
}

export async function removeScopedGrokMcp(name: string) {
  const file = registrationFile(resolveContextDeckHome(), name), { registration: r } = await readRegistration(file);
  const config = path.join(r.profileRoot, 'config.toml'); assertCanonicalOwnedDirectory(r.profileRoot);
  return withLocalProjectLock(r.profileRoot, {}, () => withLocalProjectLock(r.projectRoot, {}, async () => {
    const current = await readRegistration(file);
    if (JSON.stringify(current.registration) !== JSON.stringify(r)) throw new SecurityError('Registration changed during removal.');
    const raw = await readOwned(config, true) ?? '', next = replaceBlock(raw, name, r.blocks, '');
    if ((await readOwned(config, true) ?? '') !== raw) throw new SecurityError('MCP configuration changed during removal.');
    if (next !== raw) await atomicWriteFile(config, next, 0o600);
    await fs.unlink(file); return { name, removed: true };
  }));
}

export async function scopedMcpStore(file: string) {
  const { registration: r, raw } = await readRegistration(file);
  const env = { ...process.env, CONTEXTDECK_HOME: r.contextHome };
  const validate = async () => {
    if ((await readRegistration(file)).raw !== raw) throw new SecurityError('MCP registration changed or was revoked; reconnect after setup.');
    assertCanonicalOwnedDirectory(r.profileRoot);
    const binding = readLocalProject(r.projectRoot, { env });
    if (!binding || binding.revision !== r.bindingRevision || binding.deckDir !== r.deckDir || binding.board !== r.board
      || !binding.profiles.some(p => p.harness === 'grok-build' && p.id === r.profile && p.transcriptRoot === r.profileRoot && p.lifecycle)) throw new SecurityError('MCP project enrollment changed or was revoked; reinstall this named registration.');
  };
  await validate();
  const { ScopedMcpStore } = await import('@contextdeck/server');
  return new ScopedMcpStore({ deckDir: r.deckDir, projectRoot: r.projectRoot, env }, { board: r.board, boardId: r.boardId,
    run: operation => withLocalProjectLock(r.projectRoot, { env }, async () => { await validate(); const result = await operation(); await validate(); return result; }),
  });
}
