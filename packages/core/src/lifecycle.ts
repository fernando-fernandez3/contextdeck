import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { ContextDeckStore } from './store.js';
import { findLocalProject, readLocalProject, enrolledSessionExternalRef, withLocalProjectLock } from './local-projects.js';
import { SecurityError } from './errors.js';
import type { ResolveWorkspaceOptions } from './workspace.js';

/** The documented Grok Build hook contract supplies lifecycle metadata only.
 * Extra payload fields, including prompt/parent/actor claims, are not retained. */
const Payload = z.object({ hookEventName: z.enum(['SessionStart', 'UserPromptSubmit']), sessionId: z.string().regex(/^[A-Za-z0-9_-]{1,160}$/), cwd: z.string().max(4096), workspaceRoot: z.string().max(4096) });
export async function observeGrokLifecycle(profileId: string, event: string, payload: unknown, options: ResolveWorkspaceOptions = {}): Promise<void> {
  const p = Payload.parse(payload);
  if (p.hookEventName !== event || !path.isAbsolute(p.cwd) || !path.isAbsolute(p.workspaceRoot)) throw new SecurityError('Unsupported Grok Build lifecycle payload. Check its installed hook contract.');
  const cwd = await fs.realpath(p.cwd), workspace = await fs.realpath(p.workspaceRoot);
  const binding = findLocalProject(workspace, options), current = findLocalProject(cwd, options);
  if (!binding && !current) return; // Global user hooks also run in unrelated projects.
  if (!binding || !current || workspace !== binding.projectRoot || current.projectRoot !== binding.projectRoot || current.revision !== binding.revision) throw new SecurityError('Grok Build cwd and workspaceRoot do not identify the same enrolled project.');
  const profile = binding.profiles.find(item => item.harness === 'grok-build' && item.id === profileId);
  if (!profile) return;
  if (profile.lifecycle?.contract !== 'grok-build-hooks-v1' || profile.observation || profile.native || profile.accountHash) throw new SecurityError('Grok Build lifecycle enrollment is incompatible.');
  await withLocalProjectLock(binding.projectRoot, options, async () => {
    if (readLocalProject(binding.projectRoot, options)?.revision !== binding.revision) throw new SecurityError('Lifecycle enrollment changed.');
    const store = new ContextDeckStore({ deckDir: binding.deckDir, projectRoot: binding.projectRoot });
    await store.observeSessionLifecycle(binding.board, { harness: 'grok-build', externalRef: enrolledSessionExternalRef(binding, 'grok-build', profileId, p.sessionId), title: 'Grok Build session' });
  });
}
