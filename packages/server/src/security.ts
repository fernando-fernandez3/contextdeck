import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import {
  PayloadTooLargeError,
  SecurityError,
  ValidationError,
  canonicalizePath,
  isPathInside,
  readUserLocalConfig,
  resolveContextDeckHome,
} from '@contextdeck/core';

export const TOKEN_FILENAME = 'token';
export const DEFAULT_BOOTSTRAP_TTL_MS = 120_000; // 120 seconds (D8)
export const JSON_BODY_LIMIT_BYTES = 1024 * 1024; // 1 MB (AC2.8)
const VALID_TOKEN_REGEX = /^[0-9a-f]{64}$/;
const MAX_TOKEN_FILE_BYTES = 256;

export function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function assertSafeRuntimeDirSync(runtimeDir: string): string {
  const resolved = path.resolve(runtimeDir);
  const parent = path.dirname(resolved);
  const base = path.basename(resolved);
  try {
    const parentStat = fsSync.lstatSync(parent);
    if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
      throw new SecurityError(
        `Access denied: workspace directory "${parent}" must be a regular directory, not a symbolic link.`,
      );
    }
    if (typeof process.getuid === 'function' && parentStat.uid !== process.getuid()) {
      throw new SecurityError(
        `Access denied: workspace directory "${parent}" is not owned by the current user.`,
      );
    }
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      fsSync.mkdirSync(parent, { recursive: true, mode: 0o700 });
    } else {
      throw err;
    }
  }
  const realParent = fsSync.realpathSync(parent);
  const expectedPath = path.join(realParent, base);

  let existingStat: fsSync.Stats | null = null;
  try {
    existingStat = fsSync.lstatSync(expectedPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw err;
    }
  }

  if (!existingStat) {
    try {
      fsSync.mkdirSync(expectedPath, { recursive: false, mode: 0o700 });
    } catch (err) {
      // Round 3 P2: Concurrent first startup may race creating `.runtime`; handle EEXIST cleanly.
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw err;
      }
    }
    existingStat = fsSync.lstatSync(expectedPath);
  }

  if (existingStat.isSymbolicLink() || !existingStat.isDirectory()) {
    throw new SecurityError(
      `Access denied: runtime directory "${runtimeDir}" must be a regular directory, not a symbolic link or file.`,
    );
  }
  if (typeof process.getuid === 'function' && existingStat.uid !== process.getuid()) {
    throw new SecurityError(
      `Access denied: runtime directory "${runtimeDir}" is not owned by the current user.`,
    );
  }

  const realRuntimeDir = fsSync.realpathSync(expectedPath);
  if (realRuntimeDir !== expectedPath) {
    throw new SecurityError(
      `Access denied: runtime directory "${runtimeDir}" resolves through a symbolic link alias.`,
    );
  }

  try {
    fsSync.chmodSync(realRuntimeDir, 0o700);
  } catch {
    // best-effort on non-POSIX filesystems
  }

  return realRuntimeDir;
}

function readExistingVerifiedTokenSync(tokenPath: string): string | null {
  const noFollowFlag = fsSync.constants.O_NOFOLLOW ?? 0;
  let fd: number;
  try {
    fd = fsSync.openSync(tokenPath, fsSync.constants.O_RDONLY | noFollowFlag);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    if (code === 'ELOOP' || code === 'EMLINK') {
      throw new SecurityError(
        `Access denied: workspace token "${tokenPath}" must be a regular file, not a symbolic link.`,
      );
    }
    throw err;
  }

  try {
    const st = fsSync.fstatSync(fd);
    if (!st.isFile()) {
      throw new SecurityError(
        `Access denied: workspace token "${tokenPath}" must be a regular file.`,
      );
    }
    if (st.nlink !== 1) {
      throw new SecurityError(
        `Access denied: workspace token "${tokenPath}" must not be hard-linked (nlink=${st.nlink}).`,
      );
    }
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
      throw new SecurityError(
        `Access denied: workspace token "${tokenPath}" is not owned by the current user.`,
      );
    }
    if (st.size > MAX_TOKEN_FILE_BYTES) {
      throw new SecurityError(
        `Access denied: workspace token "${tokenPath}" has unexpected size (${st.size} bytes).`,
      );
    }
    const buf = Buffer.alloc(st.size);
    const bytesRead = st.size > 0 ? fsSync.readSync(fd, buf, 0, st.size, 0) : 0;
    const token = buf.subarray(0, bytesRead).toString('utf8').trim();
    if (!VALID_TOKEN_REGEX.test(token)) {
      throw new SecurityError(
        `Access denied: workspace token "${tokenPath}" does not match expected 64-char hex token format.`,
      );
    }
    try {
      fsSync.fchmodSync(fd, 0o600);
    } catch {
      // best-effort on non-POSIX filesystems
    }
    return token;
  } finally {
    fsSync.closeSync(fd);
  }
}

function sleepSyncMs(ms: number): void {
  try {
    const sab = new SharedArrayBuffer(4);
    const view = new Int32Array(sab);
    Atomics.wait(view, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // fallback busy wait if SharedArrayBuffer is unavailable
    }
  }
}

function isPidAliveSync(pid: number | undefined): boolean {
  // Round 4 P2: PID 1 is a valid live process in containers (never classify PID 1 as dead).
  if (!pid || !Number.isInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const TOKEN_TEMP_FILE_REGEX = /^\.token\.tmp\.(\d+)\.[0-9a-f]{16}$/;

function withTokenLockSync<T>(
  safeRuntimeDir: string,
  fn: (assertLockOwned: () => void) => T,
): T {
  const lockDir = path.join(safeRuntimeDir, '.token.lock');
  const ownerFile = path.join(lockDir, 'owner.json');
  const lockToken = crypto.randomBytes(12).toString('hex');
  const deadline = Date.now() + 10_000;
  const orphanGraceMs = 10_000;

  // Atomically publish a non-empty lock directory containing owner.json via renameSync so
  // `.token.lock` NEVER exists in an ownerless empty state during creation.
  const initDir = path.join(
    safeRuntimeDir,
    `.token.lock.init.${process.pid}.${crypto.randomBytes(6).toString('hex')}`,
  );
  fsSync.mkdirSync(initDir, { mode: 0o700 });
  fsSync.writeFileSync(
    path.join(initDir, 'owner.json'),
    JSON.stringify({ pid: process.pid, token: lockToken, createdAt: Date.now() }),
    { mode: 0o600 },
  );

  let acquired = false;
  try {
    while (true) {
      try {
        fsSync.renameSync(initDir, lockDir);
        acquired = true;
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'EEXIST' && code !== 'ENOTEMPTY' && code !== 'EPERM' && code !== 'EACCES') {
          throw err;
        }
        // Never steal a lock held by a live PID; only break if owning PID is dead
        // or an unexpected orphan lockDir aged past orphanGraceMs.
        try {
          let shouldBreak = false;
          try {
            const parsed = JSON.parse(fsSync.readFileSync(ownerFile, 'utf8')) as { pid?: number };
            if (typeof parsed.pid === 'number' && !isPidAliveSync(parsed.pid)) {
              shouldBreak = true;
            }
          } catch {
            const st = fsSync.statSync(lockDir);
            if (Date.now() - st.mtimeMs > orphanGraceMs) {
              shouldBreak = true;
            }
          }
          if (shouldBreak) {
            fsSync.rmSync(lockDir, { recursive: true, force: true });
            continue;
          }
        } catch {
          // Lock was just released; retry immediately
          continue;
        }
        if (Date.now() >= deadline) {
          throw new SecurityError(
            `Timed out waiting for workspace token lock in "${safeRuntimeDir}".`,
          );
        }
        sleepSyncMs(10);
      }
    }
  } finally {
    if (!acquired) {
      try {
        fsSync.rmSync(initDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
    }
  }

  const readCurrentToken = (): string | null => {
    try {
      const parsed = JSON.parse(fsSync.readFileSync(ownerFile, 'utf8')) as { token?: string };
      return typeof parsed.token === 'string' ? parsed.token : null;
    } catch {
      return null;
    }
  };

  const assertLockOwned = () => {
    if (readCurrentToken() !== lockToken) {
      throw new SecurityError(`Lost workspace token lock ownership in "${safeRuntimeDir}".`);
    }
  };

  try {
    return fn(assertLockOwned);
  } finally {
    try {
      if (readCurrentToken() === lockToken) {
        fsSync.rmSync(lockDir, { recursive: true, force: true });
      }
    } catch {
      // ignore cleanup error
    }
  }
}

/**
 * Inspect sibling `.token.tmp.<pid>.<hex>` files in `safeRuntimeDir` that share the exact same
 * `(dev, ino)` as `tokenPath`. Returns whether any LIVE creator temp link still exists, and
 * optionally cleans up dead-PID temp links left behind if a previous creator crashed between
 * `linkSync(tmp, token)` and `unlinkSync(tmp)`. Never touches links outside `.token.tmp.*`.
 */
function inspectSiblingTokenTempLinksSync(
  safeRuntimeDir: string,
  tokenStat: fsSync.Stats,
  cleanupDead: boolean,
): { hasLiveTempLink: boolean; cleanedAny: boolean } {
  let hasLiveTempLink = false;
  let cleanedAny = false;
  let entries: string[];
  try {
    entries = fsSync.readdirSync(safeRuntimeDir);
  } catch {
    return { hasLiveTempLink: false, cleanedAny: false };
  }
  const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
  for (const name of entries) {
    const match = TOKEN_TEMP_FILE_REGEX.exec(name);
    if (!match) continue;
    const ownerPid = Number(match[1]);
    const full = path.join(safeRuntimeDir, name);
    let st: fsSync.Stats;
    try {
      st = fsSync.lstatSync(full);
    } catch {
      continue;
    }
    if (!st.isFile() || st.isSymbolicLink()) continue;
    if (myUid !== null && st.uid !== myUid) continue;
    if (st.dev !== tokenStat.dev || st.ino !== tokenStat.ino) continue;
    if (isPidAliveSync(ownerPid)) {
      hasLiveTempLink = true;
    } else if (cleanupDead) {
      try {
        fsSync.unlinkSync(full);
        cleanedAny = true;
      } catch {
        // already removed concurrently
      }
    }
  }
  return { hasLiveTempLink, cleanedAny };
}

/**
 * Read and strictly verify `tokenPath`, waiting briefly ONLY while a live concurrent initializer
 * finishes unlinking its own `.token.tmp.<pid>.<hex>` hard link after atomic `linkSync`.
 * Any hard link to an unrelated file (attacker hard-link) fails immediately with `SecurityError`.
 */
function readOrAwaitSettledTokenSync(
  safeRuntimeDir: string,
  tokenPath: string,
  cleanupDeadTemp: boolean,
): string | null {
  const settleDeadline = Date.now() + 2_000;
  let retriedAfterSettle = false;
  while (true) {
    try {
      return readExistingVerifiedTokenSync(tokenPath);
    } catch (err) {
      let st: fsSync.Stats | null = null;
      try {
        st = fsSync.lstatSync(tokenPath);
      } catch {
        return null;
      }
      if (!st.isFile() || st.isSymbolicLink()) {
        throw err;
      }
      if (st.nlink === 1) {
        // Round 7 P2: Publisher may have unlinked its `.token.tmp.*` between our failed
        // `readExistingVerifiedTokenSync` (nlink=2) and `lstatSync` (now nlink=1). Re-read once!
        if (!retriedAfterSettle) {
          retriedAfterSettle = true;
          continue;
        }
        // Recover a legacy 0-byte regular single-link file owned by us (e.g. interrupted prior
        // O_CREAT|O_EXCL startup) under the lock — safe because linkSync publishers NEVER create
        // empty `tokenPath` files.
        if (
          cleanupDeadTemp &&
          st.size === 0 &&
          (typeof process.getuid !== 'function' || st.uid === process.getuid())
        ) {
          fsSync.rmSync(tokenPath, { force: true });
          return null;
        }
        throw err;
      }
      const { hasLiveTempLink, cleanedAny } = inspectSiblingTokenTempLinksSync(
        safeRuntimeDir,
        st,
        cleanupDeadTemp,
      );
      if (cleanedAny) {
        retriedAfterSettle = false;
        continue;
      }
      if (hasLiveTempLink && Date.now() < settleDeadline) {
        retriedAfterSettle = false;
        sleepSyncMs(5);
        continue;
      }
      // Round 8 P2: Publisher may have unlinked its temp file AFTER `lstatSync` (nlink=2) and
      // BEFORE `readdirSync` enumerated siblings. Re-check nlink once before throwing!
      const postSt = (() => {
        try {
          return fsSync.lstatSync(tokenPath);
        } catch {
          return null;
        }
      })();
      if (postSt && postSt.isFile() && !postSt.isSymbolicLink() && postSt.nlink === 1 && !retriedAfterSettle) {
        retriedAfterSettle = true;
        continue;
      }
      throw err;
    }
  }
}

function resolvePrivateTokenDirSync(
  safeRuntimeDir: string,
  options: { env?: NodeJS.ProcessEnv; homeDir?: string } = {},
): string {
  const canonicalDeckDir = path.dirname(safeRuntimeDir);
  const workspaceHash = crypto.createHash('sha256').update(canonicalDeckDir, 'utf8').digest('hex').slice(0, 32);
  const home = resolveContextDeckHome(options);
  fsSync.mkdirSync(home, { recursive: true, mode: 0o700 });
  const runtimeRoot = path.join(home, 'runtime');
  const safeRuntimeRoot = assertSafeRuntimeDirSync(runtimeRoot);
  return assertSafeRuntimeDirSync(path.join(safeRuntimeRoot, workspaceHash));
}

function ensurePrivateAuthoritativeTokenSync(privateDir: string): string {
  const privateTokenPath = path.join(privateDir, TOKEN_FILENAME);
  try {
    const fastExisting = readExistingVerifiedTokenSync(privateTokenPath);
    if (fastExisting !== null) {
      return fastExisting;
    }
  } catch {
    // settle under lock
  }

  return withTokenLockSync(privateDir, () => {
    const existing = readOrAwaitSettledTokenSync(privateDir, privateTokenPath, true);
    if (existing !== null) {
      return existing;
    }

    const token = crypto.randomBytes(32).toString('hex');
    const noFollowFlag = fsSync.constants.O_NOFOLLOW ?? 0;
    const createFlags =
      fsSync.constants.O_WRONLY |
      fsSync.constants.O_CREAT |
      fsSync.constants.O_EXCL |
      noFollowFlag;
    const tmpPath = path.join(
      privateDir,
      `.token.tmp.${process.pid}.${crypto.randomBytes(8).toString('hex')}`,
    );

    const fd = fsSync.openSync(tmpPath, createFlags, 0o600);
    try {
      fsSync.writeSync(fd, `${token}\n`, null, 'utf8');
      fsSync.fsyncSync(fd);
      try {
        fsSync.fchmodSync(fd, 0o600);
      } catch {
        // best-effort
      }
    } catch (err) {
      try {
        fsSync.closeSync(fd);
      } catch {
        // ignore
      }
      fsSync.rmSync(tmpPath, { force: true });
      throw err;
    }
    fsSync.closeSync(fd);

    try {
      fsSync.linkSync(tmpPath, privateTokenPath);
    } catch (err) {
      fsSync.rmSync(tmpPath, { force: true });
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        const winner = readOrAwaitSettledTokenSync(privateDir, privateTokenPath, true);
        if (winner !== null) return winner;
        throw new SecurityError(
          `Access denied: user-private token "${privateTokenPath}" appeared concurrently but failed verification.`,
        );
      }
      throw err;
    }

    fsSync.rmSync(tmpPath, { force: true });
    return token;
  });
}

function writeVerifiedMirrorTokenSync(
  safeRuntimeDir: string,
  tokenPath: string,
  authoritativeToken: string,
  replaceExisting: boolean,
): void {
  const noFollowFlag = fsSync.constants.O_NOFOLLOW ?? 0;
  const createFlags =
    fsSync.constants.O_WRONLY |
    fsSync.constants.O_CREAT |
    fsSync.constants.O_EXCL |
    noFollowFlag;
  const tmpPath = path.join(
    safeRuntimeDir,
    `.token.tmp.${process.pid}.${crypto.randomBytes(8).toString('hex')}`,
  );
  const fd = fsSync.openSync(tmpPath, createFlags, 0o600);
  try {
    fsSync.writeSync(fd, `${authoritativeToken}\n`, null, 'utf8');
    fsSync.fsyncSync(fd);
    try {
      fsSync.fchmodSync(fd, 0o600);
    } catch {
      // best-effort
    }
  } catch (err) {
    try {
      fsSync.closeSync(fd);
    } catch {
      // ignore
    }
    fsSync.rmSync(tmpPath, { force: true });
    throw err;
  }
  fsSync.closeSync(fd);

  if (replaceExisting) {
    try {
      fsSync.renameSync(tmpPath, tokenPath);
    } catch (err) {
      fsSync.rmSync(tmpPath, { force: true });
      throw err;
    }
    return;
  }

  try {
    fsSync.linkSync(tmpPath, tokenPath);
  } catch (err) {
    fsSync.rmSync(tmpPath, { force: true });
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      const current = readOrAwaitSettledTokenSync(safeRuntimeDir, tokenPath, true);
      if (current !== null && timingSafeStringEqual(current, authoritativeToken)) {
        return;
      }
      writeVerifiedMirrorTokenSync(safeRuntimeDir, tokenPath, authoritativeToken, true);
      return;
    }
    throw err;
  }
  fsSync.rmSync(tmpPath, { force: true });
}

/**
 * Ensure a per-workspace 32-byte random bearer token exists with authoritative storage in
 * user-private `~/.contextdeck/runtime/<workspaceHash>/token` (mode 0600) and mirrored cleanly to
 * `<runtimeDir>/token` (mode 0600) for v0.2 CLI/API compatibility (P1 #3, P1 #10).
 *
 * Security invariants:
 * - Rejects symlinked `.contextdeck`, `.runtime`, or `token` files, hard-linked tokens,
 *   wrong ownership, and invalid encodings (`SecurityError`).
 * - Never adopts a pre-existing checkout-local `.runtime/token` that does not match the
 *   user-private authoritative token (preventing copied/imported checkouts from planting a known bearer).
 */
export function ensureWorkspaceTokenSync(
  runtimeDir: string,
  options: { env?: NodeJS.ProcessEnv; homeDir?: string } = {},
): string {
  const safeRuntimeDir = assertSafeRuntimeDirSync(runtimeDir);
  const tokenPath = path.join(safeRuntimeDir, TOKEN_FILENAME);

  const rejectSymlinkTarget = () => {
    try {
      const lst = fsSync.lstatSync(tokenPath);
      if (lst.isSymbolicLink() || !lst.isFile()) {
        throw new SecurityError(
          `Access denied: workspace token "${tokenPath}" must be a regular file, not a symbolic link.`,
        );
      }
    } catch (err) {
      if (err instanceof SecurityError) throw err;
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw err;
      }
    }
  };

  rejectSymlinkTarget();

  // Always obtain or mint the authoritative token in user-private storage first.
  const privateDir = resolvePrivateTokenDirSync(safeRuntimeDir, options);
  const authoritativeToken = ensurePrivateAuthoritativeTokenSync(privateDir);

  // Fast path: if checkout-local mirror already exists, passes all safety checks, and matches
  // the user-private authoritative token, return immediately without locking safeRuntimeDir.
  try {
    const fastExisting = readExistingVerifiedTokenSync(tokenPath);
    if (fastExisting !== null && timingSafeStringEqual(fastExisting, authoritativeToken)) {
      return authoritativeToken;
    }
  } catch {
    // Fall through under lock to validate tampering vs concurrent settlement.
  }

  return withTokenLockSync(safeRuntimeDir, () => {
    rejectSymlinkTarget();
    // Validate any pre-existing checkout-local file (still throws SecurityError on symlink,
    // hard-link, wrong uid, or invalid format; recovers legacy 0-byte files).
    const existingMirror = readOrAwaitSettledTokenSync(safeRuntimeDir, tokenPath, true);
    if (existingMirror !== null && timingSafeStringEqual(existingMirror, authoritativeToken)) {
      return authoritativeToken;
    }

    // If missing OR if checkout-local `.runtime/token` contained an unverified/copied 64-hex token
    // that disagrees with our user-private authoritative token, atomically publish authoritativeToken.
    writeVerifiedMirrorTokenSync(
      safeRuntimeDir,
      tokenPath,
      authoritativeToken,
      existingMirror !== null,
    );
    return authoritativeToken;
  });
}

export async function readWorkspaceToken(
  runtimeDir: string,
  options: { env?: NodeJS.ProcessEnv; homeDir?: string } = {},
): Promise<string> {
  const safeRuntimeDir = assertSafeRuntimeDirSync(runtimeDir);
  const privateDir = resolvePrivateTokenDirSync(safeRuntimeDir, options);
  const privateTokenPath = path.join(privateDir, TOKEN_FILENAME);
  const privateToken = readOrAwaitSettledTokenSync(privateDir, privateTokenPath, false);
  if (privateToken) {
    return privateToken;
  }
  // Never fall back to an untrusted checkout-local token without user-private provenance.
  throw new SecurityError('Workspace bearer token is missing or unverified in user-private storage.');
}

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return (
    normalized === '127.0.0.1' ||
    normalized === 'localhost' ||
    normalized === '::1' ||
    normalized === '[::1]'
  );
}

function parseHostEntry(rawHost: string): { hostPart: string; portPart?: string } {
  const clean = rawHost.trim().toLowerCase();
  if (!clean) return { hostPart: '' };

  if (clean.startsWith('[')) {
    const bracketed = clean.match(/^(\[[^\]]+\])(?::(\d+))?$/);
    if (bracketed) {
      return { hostPart: bracketed[1], portPart: bracketed[2] };
    }
    return { hostPart: clean };
  }

  const firstColon = clean.indexOf(':');
  const lastColon = clean.lastIndexOf(':');
  if (firstColon === -1) {
    return { hostPart: clean };
  }
  // Only a single unbracketed colon carries a port (H16); multiple colons indicate bare IPv6.
  if (firstColon === lastColon) {
    const maybePort = clean.slice(firstColon + 1);
    if (/^\d+$/.test(maybePort)) {
      return { hostPart: clean.slice(0, firstColon), portPart: maybePort };
    }
    return { hostPart: clean };
  }
  return { hostPart: `[${clean}]` };
}

export function formatHostForUrl(host: string): string {
  return parseHostEntry(host).hostPart;
}

export function formatHostPortForUrl(rawHost: string, defaultPort?: number): string {
  const { hostPart, portPart } = parseHostEntry(rawHost);
  if (!hostPart) return '';
  if (portPart !== undefined) return `${hostPart}:${portPart}`;
  if (defaultPort !== undefined) return `${hostPart}:${defaultPort}`;
  return hostPart;
}

export interface HostPolicy {
  allowedHosts: Set<string>;
  allowedOrigins: Set<string>;
}

/**
 * Build Host & Origin allowlists (AC2.2, D6).
 * Non-loopback `--host` and `--allowed-hosts` both require `allowRemote: true`.
 */
export function buildHostPolicy(options: {
  host?: string;
  port?: number;
  allowRemote?: boolean;
  allowedHosts?: string[];
}): HostPolicy {
  const host = (options.host ?? '127.0.0.1').trim();
  const port = options.port;
  const allowRemote = options.allowRemote === true;
  const extraHosts = (options.allowedHosts ?? []).map((h) => h.trim()).filter(Boolean);

  if (!isLoopbackHost(host) && !allowRemote) {
    throw new ValidationError(
      `Refusing to bind non-loopback host "${host}" without --allow-remote (traffic is plain HTTP).`,
    );
  }

  if (extraHosts.length > 0 && !allowRemote) {
    throw new ValidationError(
      '--allowed-hosts requires --allow-remote because it permits non-loopback HTTP access.',
    );
  }

  const allowedHosts = new Set<string>();
  const addHostEntry = (rawHost: string) => {
    const formatted = formatHostPortForUrl(rawHost, port);
    if (formatted) {
      allowedHosts.add(formatted);
    }
  };

  // Always allow loopback variants for the bound port (or bare loopback if port omitted in unit tests)
  if (port !== undefined) {
    allowedHosts.add(`127.0.0.1:${port}`);
    allowedHosts.add(`localhost:${port}`);
    allowedHosts.add(`[::1]:${port}`);
  } else {
    allowedHosts.add('127.0.0.1');
    allowedHosts.add('localhost');
    allowedHosts.add('[::1]');
    allowedHosts.add('127.0.0.1:4310');
    allowedHosts.add('localhost:4310');
    allowedHosts.add('[::1]:4310');
  }

  if (allowRemote) {
    if (!isLoopbackHost(host) && host !== '0.0.0.0' && host !== '::' && host !== '[::]') {
      addHostEntry(host);
    }
    for (const entry of extraHosts) {
      addHostEntry(entry);
    }
  }

  const allowedOrigins = new Set<string>();
  for (const h of allowedHosts) {
    allowedOrigins.add(`http://${h}`);
  }

  return { allowedHosts, allowedOrigins };
}

/**
 * Server-controlled media MIME allowlist by extension ONLY (AC2.7, D5).
 * HTML, SVG, XML, JS, and unknown extensions are NEVER in this map and are
 * forced to application/octet-stream + Content-Disposition: attachment.
 */
const INLINE_SAFE_MEDIA_MIME: Record<string, string> = {
  // Video
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.m4v': 'video/mp4',
  // Audio
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.flac': 'audio/flac',
  // Raster images ONLY (never .svg!)
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  // Safe document/data formats
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

export function sanitizeDispositionFilename(rawName: string): string {
  const base = path.basename(rawName).replace(/[^A-Za-z0-9._-]/g, '_');
  const trimmed = base.replace(/^\.+/, '').slice(0, 120);
  return trimmed || 'download.bin';
}

export function resolveMediaServePolicy(filePath: string): {
  contentType: string;
  contentDisposition: string;
  isInline: boolean;
} {
  const ext = path.extname(filePath).toLowerCase();
  const safeFilename = sanitizeDispositionFilename(filePath);
  const allowlisted = INLINE_SAFE_MEDIA_MIME[ext];
  if (allowlisted) {
    return {
      contentType: allowlisted,
      contentDisposition: `inline; filename="${safeFilename}"`,
      isInline: true,
    };
  }
  return {
    contentType: 'application/octet-stream',
    contentDisposition: `attachment; filename="${safeFilename}"`,
    isInline: false,
  };
}

const SECRET_BASENAME_PATTERNS = [
  /^\.env(\.|$)/i,
  /\.pem$/i,
  /\.key$/i,
  /^id_/i,
  /credentials/i,
];

const FORBIDDEN_SEGMENTS = new Set(['.contextdeck', '.git', 'node_modules']);

/**
 * Validate MCP `media_attach` `sourceFilePath` (AC2.5, E2 amended):
 * - Must resolve (realpath) to an existing regular file
 * - Must NOT be inside deckDir
 * - Must be inside projectRoot OR a user-local `~/.contextdeck/config.yaml` `mediaRoots` directory
 * - No path segment relative to the allowed root may start with `.` or match `.contextdeck`/`.git`/`node_modules`
 * - Basename must not match secret patterns (`.env*`, `*.pem`, `*.key`, `id_*`, `*credentials*`)
 * - Size must be <= maxMediaBytes
 */
export async function validateMcpMediaSourcePath(
  rawSourcePath: string,
  options: {
    projectRoot?: string;
    deckDir: string;
    maxMediaBytes: number;
    env?: NodeJS.ProcessEnv;
    homeDir?: string;
  },
): Promise<string> {
  if (!rawSourcePath || typeof rawSourcePath !== 'string') {
    throw new ValidationError('sourceFilePath must be a non-empty string.');
  }

  let realFilePath: string;
  try {
    // H14: Resolve relative sourceFilePath against projectRoot rather than process.cwd()
    const candidatePath = path.isAbsolute(rawSourcePath)
      ? path.resolve(rawSourcePath)
      : path.resolve(options.projectRoot ?? process.cwd(), rawSourcePath);
    realFilePath = await fs.realpath(candidatePath);
  } catch {
    throw new SecurityError('sourceFilePath does not exist or cannot be accessed.');
  }

  let st;
  try {
    st = await fs.stat(realFilePath);
  } catch {
    throw new SecurityError('sourceFilePath cannot be inspected.');
  }
  if (!st.isFile()) {
    throw new SecurityError('sourceFilePath must refer to a regular file.');
  }
  if (st.size > options.maxMediaBytes) {
    throw new PayloadTooLargeError(
      `File size (${st.size} bytes) exceeds media limit of ${options.maxMediaBytes} bytes.`,
    );
  }

  // Always block anything inside the workspace deckDir (e.g. .contextdeck/.runtime/token)
  const realDeckDir = await canonicalizePath(options.deckDir);
  if (isPathInside(realDeckDir, realFilePath, true)) {
    throw new SecurityError('Access denied: cannot attach files from inside .contextdeck.');
  }

  // Build allowed roots: projectRoot + user-local ~/.contextdeck/config.yaml mediaRoots ONLY
  const allowedRoots: string[] = [];
  if (options.projectRoot) {
    allowedRoots.push(await canonicalizePath(options.projectRoot));
  }
  const userCfg = readUserLocalConfig({ env: options.env, homeDir: options.homeDir });
  for (const root of userCfg.mediaRoots) {
    allowedRoots.push(await canonicalizePath(root));
  }

  const matchedRoot = allowedRoots.find((root) => isPathInside(root, realFilePath, false));
  if (!matchedRoot) {
    throw new SecurityError(
      'Access denied: sourceFilePath must be inside the project root or user-local ~/.contextdeck/config.yaml mediaRoots.',
    );
  }

  // Check every path segment relative to matched root (also check raw path segments if inside root)
  const relSegments = path.relative(matchedRoot, realFilePath).split(path.sep).filter(Boolean);
  for (const seg of relSegments) {
    if (seg.startsWith('.') || FORBIDDEN_SEGMENTS.has(seg.toLowerCase())) {
      throw new SecurityError(`Access denied: hidden or restricted path segment "${seg}" is not allowed.`);
    }
  }

  const baseName = path.basename(realFilePath);
  for (const pattern of SECRET_BASENAME_PATTERNS) {
    if (pattern.test(baseName)) {
      throw new SecurityError(`Access denied: file "${baseName}" matches a restricted secret pattern.`);
    }
  }

  return realFilePath;
}
