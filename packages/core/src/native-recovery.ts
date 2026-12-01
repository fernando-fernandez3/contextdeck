import fs from 'node:fs/promises';
import path from 'node:path';
import { SecurityError } from './errors.js';
import { terminateProcessGroup } from './process.js';

export async function nativeParentStart(pid: number): Promise<string | null> {
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new SecurityError('Invalid native lease owner.');
  try { const stat = await fs.readFile(`/proc/${pid}/stat`, 'utf8'); return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw new SecurityError('Cannot verify native lease owner.'); }
}
/** Scratch cleanup, not an entity persistence authority. Only our private leased
 * directories are eligible; never signal an unverified or recycled process group. */
export async function recoverNativeRuns(scratchRoot: string): Promise<number> {
  let removed = 0; let checked = 0;
  const directory = await fs.opendir(scratchRoot);
  for await (const entry of directory) {
    if (!/^contextdeck-native-[A-Za-z0-9_-]+$/.test(entry.name)) continue;
    if (++checked > 1000) throw new SecurityError('Native scratch recovery limit exceeded.');
    const root = path.join(scratchRoot, entry.name); const st = await fs.lstat(root);
    if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== process.getuid?.() || st.mode & 0o077 || await fs.realpath(root) !== root) throw new SecurityError('Unsafe native recovery directory.');
    const file = path.join(root, 'lease.json'); const leaseStat = await fs.lstat(file).catch(() => null);
    if (!leaseStat) continue; // A crash before lease creation occurs before credential copying.
    if (!leaseStat.isFile() || leaseStat.isSymbolicLink() || leaseStat.nlink !== 1 || leaseStat.size > 4096 || leaseStat.mode & 0o077 || leaseStat.uid !== process.getuid?.()) throw new SecurityError('Unsafe native recovery lease.');
    const lease = JSON.parse(await fs.readFile(file, 'utf8'));
    if (lease.version !== 1 || typeof lease.parentStart !== 'string') throw new SecurityError('Unsupported native recovery lease.');
    if (await nativeParentStart(lease.parentPid) === lease.parentStart) continue;
    if (lease.child && (!Number.isInteger(lease.child.pgid) || typeof lease.child.startTime !== 'string' || !await terminateProcessGroup(lease.child.pgid, 1000, lease.child.startTime))) throw new SecurityError('Cannot retire native process safely.');
    await fs.rm(root, { recursive: true, force: true }); removed++;
  }
  return removed;
}
