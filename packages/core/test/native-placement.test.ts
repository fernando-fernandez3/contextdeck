import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { assertNativeScratch, assertOutsideMappedProjects } from '../src/native-placement.js';
import { saveLocalProject } from '../src/local-projects.js';
it('rejects mapped project descendants, roots, ancestors and aliases; permits only dedicated private runner placement', async () => {
 const root = await fs.mkdtemp(path.join(os.tmpdir(), 'placement-'));
 try {
  const home = path.join(root, 'authority'), project = path.join(root, 'project'), deckDir = path.join(root, 'deck'); const scratch = path.join(home, 'native-runs');
  for (const p of [home, project, deckDir, scratch]) await fs.mkdir(p, { recursive: true, mode: 0o700 });
  const env = { CONTEXTDECK_HOME: home };
  await saveLocalProject({ projectRoot: project, deckDir, board: 'main', zeroFootprint: true, profiles: [] }, { env });
  await expect(assertNativeScratch(scratch, { env })).resolves.toBeUndefined();
  for (const p of [project, path.join(project, 'scratch'), root]) await expect(assertNativeScratch(p, { env })).rejects.toThrow(/scratch/);
  for (const p of [project, path.join(project, 'auth.json'), root]) await expect(assertOutsideMappedProjects([p], { env })).rejects.toThrow(/overlaps/);
  const real = path.join(home, 'other'); await fs.mkdir(real); await fs.rmdir(scratch); await fs.symlink(real, scratch);
  await expect(assertNativeScratch(scratch, { env })).rejects.toThrow(/canonical/);
  await fs.unlink(scratch); await fs.mkdir(scratch, { mode: 0o755 }); await expect(assertNativeScratch(scratch, { env })).rejects.toThrow(/private/);
 } finally { await fs.rm(root, { recursive: true, force: true }); }
});
