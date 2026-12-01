import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { assertCanonicalOwnedDirectory } from './local-projects.js';
import { SecurityError } from './errors.js';

export async function subscriptionDirectory(directory: string): Promise<void> {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  assertCanonicalOwnedDirectory(directory);
  if ((await fs.lstat(directory)).mode & 0o077) throw new SecurityError('Subscription directory must be private (0700).');
}
export async function readSubscriptionFile(file: string): Promise<any | null> {
  await subscriptionDirectory(path.dirname(file));
  const st = await fs.lstat(file).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return null; throw e; });
  if (!st) return null;
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || st.mode & 0o077 || st.size > 65536 || (process.getuid && st.uid !== process.getuid())) throw new SecurityError('Unsafe subscription record.');
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await handle.stat();
    if (opened.ino !== st.ino || opened.dev !== st.dev) throw new SecurityError('Subscription record changed while opening.');
    const bytes = Buffer.alloc(65537), { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead > 65536) throw new SecurityError('Subscription record is oversized.');
    try { return JSON.parse(bytes.subarray(0, bytesRead).toString('utf8')); } catch { throw new SecurityError('Invalid subscription record.'); }
  } finally { await handle.close(); }
}
export async function writeSubscriptionFile(file: string, value: unknown): Promise<void> {
  await subscriptionDirectory(path.dirname(file));
  await readSubscriptionFile(file); // Existing unsafe files are never replaced.
  const data = JSON.stringify(value) + '\n';
  if (Buffer.byteLength(data) > 65536) throw new SecurityError('Subscription record is oversized.');
  const temporary = `${file}.${randomUUID()}.tmp`, handle = await fs.open(temporary, 'wx', 0o600);
  let closed = false;
  try {
    await handle.writeFile(data); await handle.sync(); await handle.close(); closed = true;
    await fs.rename(temporary, file);
    const directory = await fs.open(path.dirname(file), constants.O_RDONLY);
    try { await directory.sync(); } finally { await directory.close(); }
  } finally { if (!closed) await handle.close(); await fs.rm(temporary, { force: true }); }
}
