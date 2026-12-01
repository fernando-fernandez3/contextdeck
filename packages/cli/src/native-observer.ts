import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { assertNativeUserConfig, assertOutsideMappedProjects, SecurityError } from '@contextdeck/core';
import { parse as parseToml } from 'smol-toml';
import { generatedCaptureHooks } from './capture-setup.js';

/** Protect the installed observer and its runtime dependency trees from every
 * registered model-writable project, including pnpm/workspace symlink targets.
 * Immutability here is relative to the restricted model, not the trusted owner. */
export async function validateNativeObserverInstallation(): Promise<void> {
  const roots = new Set<string>([await fs.realpath(process.execPath)]);
  const visited = new Set<string>();
  const scan = async (entry: string): Promise<void> => {
    const real = await fs.realpath(entry);
    if (visited.has(real)) return;
    visited.add(real);
    const st = await fs.stat(real);
    roots.add(entry);
    roots.add(real);
    if (st.isDirectory()) for (const name of await fs.readdir(real)) {
      if (name !== 'node_modules' && name !== '.git') await scan(path.join(real, name));
    }
  };
  const packages = new Set<string>();
  const visit = async (directory: string): Promise<void> => {
    roots.add(directory);
    directory = await fs.realpath(directory);
    if (packages.has(directory)) return;
    packages.add(directory);
    await scan(directory);
    const manifest = JSON.parse(await fs.readFile(path.join(directory, 'package.json'), 'utf8'));
    const require = createRequire(path.join(directory, 'package.json'));
    const optional = manifest.optionalDependencies ?? {};
    const dependencies = { ...manifest.dependencies, ...optional, ...manifest.peerDependencies };
    for (const name of Object.keys(dependencies)) {
      let found: string | undefined;
      for (const base of require.resolve.paths(name) ?? []) {
        const candidate = path.join(base, name);
        if (await fs.stat(path.join(candidate, 'package.json')).catch(() => null)) { found = candidate; break; }
      }
      if (found) await visit(found);
      else if (!(name in optional) && !manifest.peerDependenciesMeta?.[name]?.optional) throw new SecurityError(`Native observer dependency is missing: ${name}`);
    }
  };
  await visit(fileURLToPath(new URL('..', import.meta.url)));
  await assertOutsideMappedProjects([...roots]);
}

/** A dedicated native profile may not merge arbitrary user hooks/configuration. */
export async function validateNativeObserverProfile(root: string, profile: string, project: string, required: boolean): Promise<void> {
  const config = path.join(root, 'config.toml');
  const configStat = await fs.lstat(config).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return null; throw e; });
  if (configStat) {
    if (!configStat.isFile() || configStat.isSymbolicLink() || configStat.nlink !== 1 || configStat.mode & 0o077 || configStat.uid !== process.getuid?.() || configStat.size > 1024 * 1024) throw new SecurityError('Unsafe native profile configuration.');
    let data: unknown;
    // TOML tables use null prototypes; normalize to the JSON layer shape used
    // by the native effective-config validator before structural comparison.
    try { data = JSON.parse(JSON.stringify(parseToml(await fs.readFile(config, 'utf8')))); } catch { throw new SecurityError('Invalid native profile configuration.'); }
    assertNativeUserConfig(data, project, true);
  }
  const file = path.join(root, 'hooks.json');
  const stat = await fs.lstat(file).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return null; throw e; });
  if (!stat && !required) return;
  if (!stat || !stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.mode & 0o077 || stat.uid !== process.getuid?.() || stat.size > 1024 * 1024) throw new SecurityError('Unsafe native observer configuration.');
  let hooks: unknown;
  try { hooks = JSON.parse(await fs.readFile(file, 'utf8')); } catch { throw new SecurityError('Invalid native observer configuration.'); }
  // Preserve already-enrolled capture-only profiles. Explicit re-enrollment can
  // upgrade this recognized document; the launch receipt still checks hooksHash.
  if (!isDeepStrictEqual(hooks, generatedCaptureHooks('codex', profile)) && !isDeepStrictEqual(hooks, generatedCaptureHooks('codex', profile, true))) throw new SecurityError('Native profile requires exactly the generated ContextDeck observer hooks.');
}
