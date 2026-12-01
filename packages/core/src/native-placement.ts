import fs from 'node:fs/promises';
import path from 'node:path';
import { SecurityError } from './errors.js';
import { resolveContextDeckHome, type ResolveWorkspaceOptions } from './workspace.js';
import { readLocalProject } from './local-projects.js';
const overlaps = (a: string, b: string) => a === b || a.startsWith(b + path.sep) || b.startsWith(a + path.sep);

/** Native state shares one protected user-local authority root. A runner scratch
 * root is never a caller-selected subdirectory of a model-writable project. */
export async function assertNativeScratch(root: string, options: ResolveWorkspaceOptions = {}): Promise<void> {
  const home = resolveContextDeckHome(options);
  if (root !== path.join(home, 'native-runs')) throw new SecurityError('Native scratch must be the dedicated CONTEXTDECK_HOME/native-runs directory.');
  for (const dir of [home, root]) {
    const st = await fs.lstat(dir);
    if (await fs.realpath(dir) !== dir || !st.isDirectory() || st.uid !== process.getuid?.() || st.mode & 0o077) throw new SecurityError('Native scratch and authority must be canonical, owned and private.');
  }
  await assertOutsideMappedProjects([home], options);
}
export async function assertOutsideMappedProjects(roots: string[], options: ResolveWorkspaceOptions = {}): Promise<void> {
  const directory = path.join(resolveContextDeckHome(options), 'projects');
  for (const name of await fs.readdir(directory).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return []; throw e; })) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    const st = await fs.lstat(path.join(directory, name));
    if (!st.isFile() || st.nlink !== 1 || st.mode & 0o077 || st.uid !== process.getuid?.() || st.size > 32768) throw new SecurityError('Unsafe native project mapping.');
    const raw = JSON.parse(await fs.readFile(path.join(directory, name), 'utf8'));
    const binding = readLocalProject(raw.projectRoot, options);
    if (!binding || roots.some(root => overlaps(root, binding.projectRoot))) throw new SecurityError('Native authority overlaps a mapped writable project.');
  }
}
