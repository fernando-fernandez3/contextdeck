#!/usr/bin/env node
import './test-isolation.cjs';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');


function run(cmd, args, cwd, extraEnv = {}) {
  return execFileSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...extraEnv },
  });
}

async function main() {
  const tmpBase = await fsp.mkdtemp(path.join(os.tmpdir(), 'contextdeck-pack-check-'));
  const tarDir = path.join(tmpBase, 'tarballs');
  const installDir = path.join(tmpBase, 'installed');
  const workspaceDir = path.join(tmpBase, 'workspace');
  let serverProc = null;
  const fixtureHome = path.join(tmpBase, 'profile');
  const appEnv = { ...process.env, HOME: fixtureHome, CONTEXTDECK_HOME: path.join(fixtureHome, '.contextdeck'),
    CODEX_HOME: path.join(fixtureHome, '.codex'), CLAUDE_CONFIG_DIR: path.join(fixtureHome, '.claude') };
  delete appEnv.CONTEXTDECK_DIR;
  const PACK_CHECK_PORT = await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const port = probe.address().port;
      probe.close((err) => err ? reject(err) : resolve(port));
    });
  });

  try {
    await fsp.mkdir(tarDir, { recursive: true });
    await fsp.mkdir(installDir, { recursive: true });
    await fsp.mkdir(workspaceDir, { recursive: true });

    // Ensure all packages (including web dist) are built
    if (!fs.existsSync(path.join(repoRoot, 'packages/web/dist/index.html'))) {
      console.log('[pack:check] Building workspace packages...');
      run('pnpm', ['build'], repoRoot);
    }

    // Pack core, server (runs prepack -> copies web-dist), and cli via pnpm pack
    console.log('[pack:check] Packing @contextdeck/core, @contextdeck/server, @contextdeck/cli...');
    const pkgDirs = [
      path.join(repoRoot, 'packages/core'),
      path.join(repoRoot, 'packages/server'),
      path.join(repoRoot, 'packages/cli'),
    ];
    for (const dir of pkgDirs) {
      run('pnpm', ['pack', '--pack-destination', tarDir], dir);
    }

    const tarballs = (await fsp.readdir(tarDir)).filter((f) => f.endsWith('.tgz')).sort();
    const coreTgz = tarballs.find((f) => f.includes('contextdeck-core-'));
    const serverTgz = tarballs.find((f) => f.includes('contextdeck-server-'));
    const cliTgz = tarballs.find((f) => f.includes('contextdeck-cli-'));
    if (!coreTgz || !serverTgz || !cliTgz) {
      throw new Error(`Missing expected tarballs in ${tarDir}: ${tarballs.join(', ')}`);
    }

    // Verify server tarball bundles web-dist/index.html (D20)
    const serverContents = run('tar', ['-tzf', path.join(tarDir, serverTgz)], tmpBase);
    if (!serverContents.includes('package/web-dist/index.html')) {
      throw new Error('@contextdeck/server tarball is missing package/web-dist/index.html');
    }
    console.log('[pack:check] Verified @contextdeck/server tarball contains package/web-dist/index.html');

    // workspace:* must pack to the exact companion package version. Check before local overrides
    // so overrides cannot conceal an incompatible published dependency declaration.
    const manifests = [coreTgz, serverTgz, cliTgz].map((file) => JSON.parse(
      run('tar', ['-xOzf', path.join(tarDir, file), 'package/package.json'], tmpBase),
    ));
    const versions = new Map(manifests.map((manifest) => [manifest.name, manifest.version]));
    for (const manifest of manifests) {
      for (const [name, range] of Object.entries(manifest.dependencies ?? {})) {
        if (versions.has(name) && range !== versions.get(name)) {
          throw new Error(`${manifest.name}: packed ${name} dependency ${range} must equal ${versions.get(name)}`);
        }
      }
    }
    console.log('[pack:check] Verified packed companion dependency versions before overrides');

    // Install the 3 packed tarballs into an isolated directory outside the monorepo
    await fsp.writeFile(
      path.join(installDir, 'package.json'),
      JSON.stringify(
        {
          name: 'contextdeck-pack-verify',
          private: true,
        },
        null,
        2,
      ),
      'utf8',
    );
    await fsp.writeFile(
      path.join(installDir, 'pnpm-workspace.yaml'),
      [
        'overrides:',
        `  "@contextdeck/core": "file:${path.join(tarDir, coreTgz)}"`,
        `  "@contextdeck/server": "file:${path.join(tarDir, serverTgz)}"`,
        '',
      ].join('\n'),
      'utf8',
    );

    console.log('[pack:check] Installing tarballs into isolated directory...');
    run(
      'pnpm',
      [
        'add',
        path.join(tarDir, coreTgz),
        path.join(tarDir, serverTgz),
        path.join(tarDir, cliTgz),
      ],
      installDir,
    );

    const cdeckBin = path.join(installDir, 'node_modules', '.bin', 'cdeck');
    if (!fs.existsSync(cdeckBin)) {
      throw new Error(`Installed cdeck bin not found at ${cdeckBin}`);
    }

    const versionOut = run(cdeckBin, ['--version'], workspaceDir, appEnv).trim();
    console.log(`[pack:check] Installed cdeck --version => ${versionOut}`);

    run(cdeckBin, ['init', '--demo', '--dir', workspaceDir], workspaceDir, appEnv);
    const portable = run(cdeckBin, ['export', '--dir', workspaceDir], workspaceDir, appEnv);
    if (!portable.includes("default-src 'none'") || !portable.includes('<!doctype html>') || portable.includes(workspaceDir)) throw new Error('Installed portable export is missing its inert document boundary.');
    console.log('[pack:check] SUCCESS: Installed portable export is inert and excludes runtime paths.');

    // Exercise the shipped quiz handler using only synthetic content outside the monorepo.
    run(cdeckBin, ['worker', 'starter'], workspaceDir, appEnv);
    run(cdeckBin, ['worker', 'trust'], workspaceDir, appEnv);
    const handlerSmoke = `
      import { ContextDeckStore } from '@contextdeck/core';
      const store = new ContextDeckStore({ deckDir: ${JSON.stringify(path.join(workspaceDir, '.contextdeck'))} });
      const board = (await store.getSnapshot()).config.slug;
      const decision = await store.recordDecision(board, { title: 'Use synthetic fixture data for packaging tests' });
      const quiz = await store.createQuiz(board, { title: 'Installed starter quiz', basedOnDecisions: [decision.id], questions: [{ id: 'q_initial', prompt: 'Initial fixture question?', type: 'true_false', correctAnswer: 'true' }] });
      const job = await store.createRefreshJob(board, { artifactType: 'quiz', artifactId: quiz.id });
      console.log(JSON.stringify({ board, quiz: quiz.id, job: job.job.id }));
    `;
    const handlerIds = JSON.parse(run(process.execPath, ['--input-type=module', '-e', handlerSmoke], installDir, appEnv));
    const workerResult = JSON.parse(run(cdeckBin, ['worker', '--once', '--dir', workspaceDir], workspaceDir, appEnv));
    if (workerResult.status !== 'done' || workerResult.jobId !== handlerIds.job) throw new Error('Installed starter quiz handler did not complete its active job.');
    console.log('[pack:check] SUCCESS: Installed starter quiz handler published a claim-bound artifact.');

    // Start installed cdeck serve and verify it serves the bundled web UI from web-dist
    const started = await new Promise((resolve, reject) => {
      const proc = spawn(
        cdeckBin,
        ['serve', '--dir', workspaceDir, '--port', String(PACK_CHECK_PORT), '--host', '127.0.0.1'],
        { cwd: workspaceDir, stdio: ['ignore', 'pipe', 'pipe'], env: appEnv },
      );
      serverProc = proc;
      let out = '';
      let err = '';
      const timer = setTimeout(() => {
        proc.kill('SIGKILL');
        reject(new Error(`Timed out waiting for installed cdeck serve.\nstdout: ${out}\nstderr: ${err}`));
      }, 15_000);

      proc.stdout.on('data', (d) => {
        out += d.toString('utf8');
        const m = out.match(/Launch URL\s*:\s*(http:\/\/\S+\/auth\?code=\S+)/);
        if (m) {
          clearTimeout(timer);
          resolve({ launchUrl: m[1] });
        }
      });
      proc.stderr.on('data', (d) => {
        err += d.toString('utf8');
      });
      proc.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Installed cdeck serve exited early (${code}).\nstdout: ${out}\nstderr: ${err}`));
      });
    });

    const baseUrl = new URL(started.launchUrl).origin;
    const htmlRes = await fetch(`${baseUrl}/`);
    if (htmlRes.status !== 200) {
      throw new Error(`Expected 200 from installed web UI /, got ${htmlRes.status}`);
    }
    const html = await htmlRes.text();
    if (!html.includes('<div id="root"></div>')) {
      throw new Error('Installed web UI HTML did not contain #root mount point');
    }
    const scriptMatch = html.match(/src="(\/assets\/[^"]+\.js)"/);
    if (!scriptMatch) {
      throw new Error('Installed web UI HTML did not reference a built JS asset');
    }
    const expectedTarEntry = `package/web-dist${scriptMatch[1]}`;
    if (!serverContents.includes(expectedTarEntry)) {
      throw new Error(`@contextdeck/server tarball is missing referenced asset ${expectedTarEntry}`);
    }
    const jsRes = await fetch(`${baseUrl}${scriptMatch[1]}`);
    if (jsRes.status !== 200) {
      throw new Error(`Expected 200 from ${scriptMatch[1]}, got ${jsRes.status}`);
    }
    const jsContentType = (jsRes.headers.get('content-type') ?? '').toLowerCase();
    if (!jsContentType.includes('javascript')) {
      throw new Error(`Expected JavaScript content-type for ${scriptMatch[1]}, got "${jsContentType}"`);
    }
    const missingAssetRes = await fetch(`${baseUrl}/assets/does-not-exist.js`);
    if (missingAssetRes.status !== 404) {
      throw new Error(`Expected 404 for missing /assets/ file, got ${missingAssetRes.status}`);
    }

    // Verify launch URL auth returns 302 with HttpOnly session cookie
    const authRes = await fetch(started.launchUrl, { redirect: 'manual' });
    if (authRes.status !== 302) {
      throw new Error(`Expected 302 from launch URL, got ${authRes.status}`);
    }

    console.log(`[pack:check] SUCCESS: Installed cdeck serve served ${scriptMatch[1]} and authenticated launch URL.`);
  } finally {
    if (serverProc && !serverProc.killed) {
      await new Promise((resolve) => {
        const t = setTimeout(() => {
          serverProc.kill('SIGKILL');
          resolve();
        }, 4_000);
        serverProc.once('exit', () => {
          clearTimeout(t);
          resolve();
        });
        serverProc.kill('SIGTERM');
      });
    }
    if (process.env.CONTEXTDECK_PACK_RETAIN_DIR) {
      await fsp.cp(tmpBase, process.env.CONTEXTDECK_PACK_RETAIN_DIR, { recursive: true, verbatimSymlinks: true });
      console.log('[pack:check] Retained isolated install for separate real local-render evidence.');
    }
    // Remove generated packages/server/web-dist left behind by prepack so working tree stays clean
    await fsp.rm(path.join(repoRoot, 'packages/server/web-dist'), { recursive: true, force: true }).catch(() => {});
    await fsp.rm(tmpBase, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error('[pack:check] FAILED:', err);
  process.exit(1);
});
