#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import { setupScopedGrokMcp, removeScopedGrokMcp, scopedMcpStore } from './scoped-mcp.js';
import {
  ContextDeckStore,
  ValidationError,
  WorkspaceNotFoundError,
  capSingleLine,
  ensureContextDeckGitignore,
  generateContextPack,
  initGlobalWorkspacePointer,
  parseContextUpdatePayload,
  saveLocalProject,
  removeLocalProject,
  configureObservationHistory,
  readLocalProject,
  findLocalProject,
  spoolCaptureHook,
  processCaptureQueue, retryAbandonedCapture,
  observationStatus, retryObservedCapture, archiveObservedCapture, sessionLineageStatus, observeGrokLifecycle,
  SubscriptionAccounts, subscriptionModels, configureSubscriptionCapture, subscriptionCaptureStatus,
  exportPortableSnapshot,
  exportCursorCanvas,
  writeCursorCanvas,
  EXTERNAL_SURFACES,
  manageDaemon,
  acquireSupervisor,
  resolveContextDeckHome,
  neutralizeUntrustedDelimiters,
  removeBoardBinding,
  resolveTrustedRunnerConfig,
  resolveWorkspace,
  saveBoardBinding,
  seedDemoBoard,
  trustRunnerConfig,
  configureRunnerMode,
  RunnerHarnessIdSchema,
  RunnerModeSchema,
  RunnerModelSettingsSchema,
  trustWorkerConfig,
  loadWorkerConfig,
  resolveWorkerConfigPaths,
  atomicWriteFile,
  updateGlobalWorkspacePointerBoard,
  validateBoardSlug,
  type Actor,
  type DecisionStatus,
  type DiagramKind,
  type MediaKind,
  type RefreshJobArtifactType,
  type RefreshJobStatus,
  type ResolvedWorkspace,
  type TaskColumn,
  type TaskPriority,
} from '@contextdeck/core';
import { runStarterHandler, starterQuizQuestions } from './starter-handlers.js';
import { setupCaptureHooks } from './capture-setup.js';
import { enrollNativeCodex, launchNativeCodex } from './native-codex.js';
import { runHookCli } from './hooks.js';
import { HARNESS_TARGETS, setupHarness, type HarnessTarget } from './setup.js';
import { runWorkerLoop, runWorkerOnce } from './worker.js';
import { runDaemonLoops } from './daemon-loops.js';

// Fast-path hook execution: avoids Commander error output and lazy-loads server deps,
// guaranteeing silent exit 0 on unknown harness/event or any runtime failure (C5, D12)
// without force-exiting before stdout drains.
if (process.argv[2] === 'hook') {
  process.exitCode = 0;
  void runHookCli(process.argv[3], process.argv[4], process.env, {
    exitOnHardDeadline: true,
  }).catch(() => {});
} else if (process.argv[2] === 'scoped-hook' && process.argv.length === 6) {
  process.exitCode = 0;
  void runHookCli(process.argv[3], process.argv[5], process.env, {
    profile: process.argv[4],
    exitOnHardDeadline: true,
  }).catch(() => {});
} else {
const program = new Command();

program
  .name('cdeck')
  .description('ContextDeck — Local-first, Git-backed shared context board for humans and AI agents')
  .version('0.2.0');

function parseStrictIntFlag(raw: unknown, flagName: string, min: number, max?: number): number {
  const str = String(raw).trim();
  if (!/^-?\d+$/.test(str)) {
    throw new ValidationError(
      `Invalid value "${str}" for ${flagName}: expected an integer >= ${min}.`,
    );
  }
  const value = Number(str);
  if (!Number.isSafeInteger(value) || value < min || (max !== undefined && value > max)) {
    throw new ValidationError(
      `Invalid value "${str}" for ${flagName}: expected an integer >= ${min}${max !== undefined ? ` and <= ${max}` : ''}.`,
    );
  }
  return value;
}

function resolveStore(dir?: string): { store: ContextDeckStore; resolved: ResolvedWorkspace } {
  const resolved = resolveWorkspace({ dir });
  return {
    store: new ContextDeckStore({
      deckDir: resolved.deckDir,
      projectRoot: resolved.projectRoot,
      defaultBoard: resolved.defaultBoard,
      pointerPath: resolved.pointerPath,
    }),
    resolved,
  };
}

async function resolveTargetBoard(
  store: ContextDeckStore,
  explicitBoard: string | undefined,
  sessionId: string | undefined,
): Promise<string | undefined> {
  if (explicitBoard) return explicitBoard;
  if (sessionId) {
    const sess = await store.getSession(sessionId);
    if (sess?.board) return sess.board;
  }
  return undefined;
}

program
  .command('hook <harness> <event>')
  .description('Handle harness lifecycle hooks (claude-code | codex | cursor)')
  .action(async (harness: string, event: string) => {
    await runHookCli(harness, event);
  });

program.command('capture-hook <harness> <profile> <event>').description('Spool a bounded passive capture event').action(async (harness, profile, event) => {
  const chunks: Buffer[] = []; let bytes = 0;
  const deadline = setTimeout(() => process.exit(0), 1500); deadline.unref();
  const timer = setTimeout(() => { process.stdin.destroy(); }, 750); timer.unref();
  try {
    for await (const chunk of process.stdin) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buf.byteLength;
      if (bytes > 32768) throw new Error('Capture hook payload exceeds limit.');
      chunks.push(buf);
    }
    await spoolCaptureHook(harness, profile, event, JSON.parse(Buffer.concat(chunks).toString('utf8')));
  } catch { /* No continuation, stdout prompt, or model invocation from a hook. */ }
  finally { clearTimeout(timer); clearTimeout(deadline); }
});
program.command('scoped-hook <harness> <profile> <event>').description('Deliver context for an enrolled user-local profile').action(async (harness, profile, event) => {
  await runHookCli(harness, event, process.env, { profile, exitOnHardDeadline: true });
});
program.command('lifecycle-hook <harness> <profile> <event>').description('Observe session activity without acknowledging context delivery').action(async (harness, profile, event) => {
  if (harness !== 'grok-build') return;
  const chunks: Buffer[] = []; let bytes = 0;
  const deadline = setTimeout(() => process.exit(0), 1500); deadline.unref();
  const timer = setTimeout(() => process.stdin.destroy(), 750); timer.unref();
  try {
    for await (const chunk of process.stdin) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buf.byteLength;
      if (bytes > 32768) throw new Error('Lifecycle payload exceeds limit.');
      chunks.push(buf);
    }
    await observeGrokLifecycle(profile, event, JSON.parse(Buffer.concat(chunks).toString('utf8')));
  } catch { process.stderr.write('[ContextDeck] Grok Build lifecycle observation unavailable. Check enrollment and the installed hook schema; context delivery was not acknowledged.\n'); }
  finally { clearTimeout(timer); clearTimeout(deadline); }
});
program.command('export').description('Export a read-only board snapshot').option('--dir <path>').option('--board <slug>').option('--output <path>').option('--format <format>', 'html or cursor-canvas', 'html').option('--watch', 'Regenerate managed Canvas source when the board changes').option('--capabilities').action(async opts => {
  if (opts.capabilities) { console.log(JSON.stringify(EXTERNAL_SURFACES, null, 2)); return; }
  if (!['html', 'cursor-canvas'].includes(opts.format)) throw new ValidationError('Choose html or cursor-canvas.');
  if (opts.watch && (opts.format !== 'cursor-canvas' || !opts.output)) throw new ValidationError('--watch requires --format cursor-canvas and --output.');
  const { store, resolved } = resolveStore(opts.dir);
  if (!opts.output) { const snapshot = await store.getSnapshot(opts.board); console.log(opts.format === 'html' ? exportPortableSnapshot(snapshot) : exportCursorCanvas(snapshot)); return; }
  const requestedOutput = path.resolve(opts.output);
  const output = path.join(await fs.realpath(path.dirname(requestedOutput)), path.basename(requestedOutput));
  if (resolved.zeroFootprint && resolved.projectRoot && (output === resolved.projectRoot || output.startsWith(resolved.projectRoot + path.sep))) throw new ValidationError('Choose an export destination outside the zero-footprint project.');
  if (opts.format === 'html') {
    await fs.writeFile(output, exportPortableSnapshot(await store.getSnapshot(opts.board)), { flag: 'wx', mode: 0o600 });
    console.log(`Exported ${output}`); return;
  }
  const abort = new AbortController();
  const stop = () => abort.abort();
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  try {
    do {
      const snapshot = await store.getSnapshot(opts.board);
      const status = await writeCursorCanvas(snapshot, output, await fs.realpath(store.deckDir));
      if (status !== 'unchanged' || !opts.watch) console.log(JSON.stringify({ status, output, board: snapshot.config.slug, revision: snapshot.config.revision }));
      if (!opts.watch) break;
      const { setTimeout: delay } = await import('node:timers/promises');
      await delay(1000, undefined, { signal: abort.signal }).catch(error => { if (!abort.signal.aborted) throw error; });
    } while (!abort.signal.aborted);
  } finally { process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop); }
});
const daemon = program.command('daemon').description('Manage an explicitly installed local user service');
for (const action of ['install', 'status', 'start', 'restart', 'stop', 'uninstall'] as const) {
  daemon.command(action).option('--dir <path>').option('--port <port>', 'Loopback port', '4310').action(async opts => {
    const { store } = resolveStore(opts.dir);
    console.log(JSON.stringify(await manageDaemon(action, { deckDir: store.deckDir, node: await fs.realpath(process.execPath), entry: await fs.realpath(fileURLToPath(import.meta.url)), home: process.env.HOME ?? os.homedir(), contextHome: resolveContextDeckHome(), port: Number(opts.port) }), null, 2));
  });
}
daemon.command('run').option('--dir <path>').option('--port <port>', 'Loopback port', '4310').action(async opts => {
  const { store } = resolveStore(opts.dir); const release = await acquireSupervisor(store.deckDir);
  let srv: Awaited<ReturnType<typeof import('@contextdeck/server')['startServer']>> | undefined;
  const controller = new AbortController();
  const stop = () => controller.abort(); process.once('SIGTERM', stop); process.once('SIGINT', stop);
  try {
    const { startServer } = await import('@contextdeck/server');
    srv = await startServer({ deckDir: store.deckDir, projectRoot: store.projectRoot, port: Number(opts.port), host: '127.0.0.1' });
    console.log('ContextDeck user service started on loopback. Use cdeck open for access.');
    await runDaemonLoops({
      signal: controller.signal,
      capture: async signal => { const result = await processCaptureQueue(store, { signal }); if (result.observationError) throw new Error(result.observationError); return result; },
      refresh: async signal => {
        const result = await runWorkerOnce(store, { signal, skipCapture: true });
        if (result.status === 'blocked' || result.status === 'failed') throw new Error(result.message ?? `Refresh job ${result.status}.`);
      },
      publishHealth: async health => {
        const healthPath = path.join(store.runtimeDir, 'daemon-health.json');
        await fs.mkdir(store.runtimeDir, { recursive: true, mode: 0o700 });
        const tmp = `${healthPath}.${randomUUID()}.tmp`;
        try {
          await fs.writeFile(tmp, JSON.stringify(health) + '\n', { mode: 0o600 });
          await fs.rename(tmp, healthPath);
        } catch (err) {
          await fs.rm(tmp, { force: true }).catch(() => {});
          throw err;
        }
      },
    });
  } finally { if (srv) await srv.close(); await release(); process.removeListener('SIGTERM', stop); process.removeListener('SIGINT', stop); }
});
const capture = program.command('capture').description('Capture human decisions and inspect pending input');
capture.command('bind-lifecycle <harness> <id> <profileRoot>').requiredOption('--dir <path>').description('Enroll Grok Build session activity only; no decision capture or context injection').action(async (harness, id, profileRoot, opts) => {
  if (harness !== 'grok-build') throw new ValidationError('Only the documented Grok Build lifecycle contract is supported here.');
  const { resolved } = resolveStore(opts.dir);
  if (!resolved.projectRoot) throw new ValidationError('Lifecycle enrollment needs an explicit project root.');
  const prior = readLocalProject(resolved.projectRoot), existing = prior?.profiles.find(p => p.id === id);
  if (existing && !existing.lifecycle) throw new ValidationError('Choose a separate lifecycle profile ID; existing capture enrollment is preserved.');
  console.log(JSON.stringify(await saveLocalProject({ projectRoot: resolved.projectRoot, deckDir: resolved.deckDir, board: resolved.defaultBoard ?? 'main', zeroFootprint: prior?.zeroFootprint ?? false, profiles: [...(prior?.profiles ?? []).filter(p => p.id !== id), { harness: 'grok-build', id, transcriptRoot: await fs.realpath(profileRoot), lifecycle: { contract: 'grok-build-hooks-v1' } }] })));
});
capture.command('setup-grok-mcp <profile>').requiredOption('--dir <path>').description('Install one named user-local Grok MCP registration bound to this enrolled project and board').action(async (profile, opts) => { console.log(JSON.stringify(await setupScopedGrokMcp(opts.dir, profile), null, 2)); });
capture.command('remove-grok-mcp <name>').description('Remove only an unchanged owned named registration, including after enrollment revocation').action(async name => { console.log(JSON.stringify(await removeScopedGrokMcp(name))); });
program.command('scoped-mcp <registration>').description('Launch an enrolled board-scoped MCP server from a private user-local registration').action(async registration => {
  const store = await scopedMcpStore(path.resolve(registration));
  const { startStdioMcpServer } = await import('@contextdeck/server');
  await startStdioMcpServer(store, store.scope.board);
});
const subscription = capture.command('subscription').description('Select app-owned ChatGPT subscription capture; native source logins remain separate');
subscription.command('login <account>').description('Continue with ChatGPT using normal browser authorization').action(async account => {
  const controller = new AbortController(), stop = () => controller.abort();
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  try { console.log(JSON.stringify(await new SubscriptionAccounts().login(account, url => console.log(`Continue with ChatGPT: ${url}\nOpen this link on this computer. The sign-in attempt expires in five minutes.`), controller.signal))); }
  finally { process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop); }
});
const subscriptionScope = async (dir: string) => {
  const { store } = resolveStore(dir);
  const binding = findLocalProject(path.resolve(dir));
  if (!binding || binding.deckDir !== store.deckDir) throw new ValidationError('Enroll this project with user-local setup first.');
  return { projectRoot: binding.projectRoot, deckDir: store.deckDir, board: binding.board, boardId: (await store.getSnapshot(binding.board)).config.id };
};
subscription.command('status').option('--dir <path>').action(async opts => console.log(JSON.stringify({ accounts: await new SubscriptionAccounts().status(), selection: opts.dir ? await subscriptionCaptureStatus(await subscriptionScope(opts.dir)) : null, usage: 'https://chatgpt.com/settings/usage' }, null, 2)));
subscription.command('models <account>').action(async account => console.log(JSON.stringify(await subscriptionModels(new SubscriptionAccounts(), account), null, 2)));
subscription.command('enable <account>').requiredOption('--dir <path>').requiredOption('--model <model>').requiredOption('--reasoning <effort>').description('Authorize semantic processing of this enrolled project using the selected subscription').action(async (account, opts) => {
  await configureSubscriptionCapture(await subscriptionScope(opts.dir), { account, model: opts.model, reasoning: opts.reasoning });
  console.log('Subscription capture enabled for this project. Retained observations use their original source authority. Run capture retry for previously blocked turns.');
});
subscription.command('disable').requiredOption('--dir <path>').action(async opts => { await configureSubscriptionCapture(await subscriptionScope(opts.dir), null); console.log('Subscription capture disabled for this project. Retained evidence is preserved.'); });
subscription.command('resume <account>').description('Explicitly retry after resolving a reported subscription restriction').action(async account => { await new SubscriptionAccounts().resume(account); console.log('Subscription requests resumed. Run capture retry for retained blocked turns.'); });
subscription.command('logout <account>').action(async account => {
  const result = await new SubscriptionAccounts().logout(account); console.log(JSON.stringify(result));
  if (!result.remoteRevocation) console.log('Local tokens cleared. Remote revocation was not confirmed; disconnect ContextDeck in ChatGPT Settings.');
});
capture.command('enroll-codex <id> <profileRoot>').requiredOption('--binary <path>').requiredOption('--model <model>').requiredOption('--reasoning <effort>').requiredOption('--dir <path>').description('Enroll a protected dedicated official Codex profile; owner trust does not exempt sandboxed model tools').action(async (id, profileRoot, opts) => {
  await enrollNativeCodex(path.resolve(opts.dir), id, path.resolve(profileRoot), path.resolve(opts.binary), opts.model, opts.reasoning);
  console.log('Enrolled. Launch with capture launch-codex and review the installed hooks using native /hooks.');
});
capture.command('launch-codex <id>').requiredOption('--dir <path>').description('Launch the enrolled official TUI with protected authority and normal project writes; fresh threads only').action(async (id, opts) => { process.exitCode = await launchNativeCodex(path.resolve(opts.dir), id); });
capture.command('ingest').requiredOption('--text <text>', 'Direct human input').requiredOption('--request-id <id>', 'Stable id for safe retries').option('--dir <path>').option('--board <slug>').action(async opts => {
  const { store } = resolveStore(opts.dir); console.log(JSON.stringify(await store.ingestHumanText(opts.board, opts.requestId, opts.text), null, 2));
});
capture.command('setup <harness> <profile>')
  .description('Install or remove user-scoped ContextDeck hooks for an enrolled profile')
  .option('--dir <path>')
  .option('--context-only', 'Deliver board context without capturing prompts or responses')
  .option('--capture-only', 'Capture turns without delivering board context')
  .option('--uninstall')
  .action(async (harness, profile, opts) => {
    if (opts.contextOnly && opts.captureOnly) {
      throw new ValidationError('Choose either --context-only or --capture-only, not both.');
    }
    const { resolved } = resolveStore(opts.dir);
    if (!resolved.projectRoot) throw new ValidationError('Explicit project root required.');
    const mode = opts.contextOnly ? 'context-only' : opts.captureOnly ? 'capture-only' : 'both';
    console.log(await setupCaptureHooks(resolved.projectRoot, harness, profile, Boolean(opts.uninstall), mode));
  });
capture.command('status').option('--dir <path>').action(async opts => {
  const directory = path.join(resolveContextDeckHome(), 'capture-spool');
  const files = await fs.readdir(directory).catch(() => []);
  console.log(JSON.stringify({ lifecycleSupport: { 'grok-build': { contract: 'grok-build-hooks-v1', registration: 'documented interface; native compatibility unverified', capture: 'unsupported', delivery: 'unsupported', lineage: 'unsupported' } }, lineage: opts.dir ? await sessionLineageStatus(resolveStore(opts.dir).store.deckDir) : [], observations: await observationStatus(opts.dir ? { deckDir: resolveStore(opts.dir).store.deckDir } : {}), observationSupport: 'Opt-in public hooks retain unknown user origin; a verified semantic transport is still required. Optional Codex public history supplies witnessed preceding context; other hooks do not establish cross-turn chronology.', nativeCapture: { 'claude-code': 'unsupported: source-account identity unverified', codex: 'supported only via enrolled protected fresh TUI: pinned Codex 0.164.0 Linux x86_64; unsupported history and steering fail closed', cursor: 'unsupported: native transcript serialization/account contract unverified' }, portableIngest: 'supported', abandoned: (await fs.readdir(path.join(resolveContextDeckHome(), 'capture-abandoned')).catch(() => [])).filter(f => f.endsWith('.json')).length, pending: files.filter(f => f.endsWith('.json')).length, blocked: await Promise.all(files.filter(f => f.endsWith('.status')).map(async f => JSON.parse(await fs.readFile(path.join(directory, f), 'utf8')))) }, null, 2));
});
capture.command('retry').description('Explicitly retry blocked capture ranges').option('--dir <path>').action(async opts => {
  const directory = path.join(resolveContextDeckHome(), 'capture-spool');
  for (const file of await fs.readdir(directory).catch(() => [])) if (/^[a-f0-9]{64}\.json\.status$/.test(file)) await fs.unlink(path.join(directory, file));
  console.log(JSON.stringify({ restored: await retryAbandonedCapture(), observationsRestored: await retryObservedCapture(opts.dir ? { deckDir: resolveStore(opts.dir).store.deckDir } : {}) }));
});
capture.command('archive').description('Retain completed observations outside the active queue; never delete evidence or receipts').requiredOption('--dir <path>').option('--turn <source-hash>', 'Select the source hash shown by capture status').action(async opts => {
  const { store } = resolveStore(opts.dir);
  console.log(JSON.stringify(await archiveObservedCapture(store, { turn: opts.turn })));
});
capture.command('process').option('--dir <path>').action(async opts => {
  const { store } = resolveStore(opts.dir); console.log(JSON.stringify({ ...await processCaptureQueue(store), observations: await observationStatus({ deckDir: store.deckDir }) }));
});
capture.command('bind-profile <harness> <id> <transcriptRoot>').option('--dir <path>').option('--observe', 'Enroll public hook observations without transcript reads or human-origin attestation').option('--history-binary <path>', 'Read ordered Codex public history without generation').option('--codex-home <path>', 'Existing Codex home explicitly selected for history reads').option('--account-hash <sha256>', 'Bind a SHA-256 account identifier without storing the address').action(async (harness, id, transcriptRoot, opts) => {
  const { resolved } = resolveStore(opts.dir);
  if (!resolved.projectRoot) throw new ValidationError('Capture needs an explicit canonical project root.');
  const prior = readLocalProject(resolved.projectRoot);
  if (opts.observe && prior?.profiles.some(p => p.id === id && p.native)) throw new ValidationError('Use a separate observation profile ID. A protected native enrollment cannot be replaced by --observe.');
  const contract = ({ codex: 'codex-hooks-v1', cursor: 'cursor-hooks-v1', 'claude-code': 'claude-hooks-v1' } as const)[harness as 'codex' | 'cursor' | 'claude-code'];
  if (opts.observe && !contract) throw new ValidationError('No verified public observation contract for this harness.');
  if ((opts.historyBinary || opts.codexHome) && (!opts.observe || harness !== 'codex' || !opts.historyBinary || !opts.codexHome)) throw new ValidationError('History inspection requires Codex --observe, --history-binary and --codex-home together.');
  const history = opts.historyBinary ? { contract: 'codex-app-server-v2' as const, binary: await fs.realpath(opts.historyBinary), codexHome: await fs.realpath(opts.codexHome) } : undefined;
  const profile = { harness, id, transcriptRoot: await fs.realpath(transcriptRoot), ...(opts.accountHash !== undefined ? { accountHash: opts.accountHash } : {}), ...(opts.observe ? { observation: { contract, ...(history ? { history } : {}) } } : {}) };
  const existing = prior?.profiles.find(p => p.id === id);
  if (history && prior && existing && existing.harness === harness && existing.transcriptRoot === profile.transcriptRoot && (opts.accountHash === undefined || existing.accountHash === opts.accountHash) && existing.observation?.contract === contract) {
    console.log(JSON.stringify(await configureObservationHistory(resolved.projectRoot, id, history, { expectedRevision: prior.revision })));
    return;
  }
  console.log(JSON.stringify(await saveLocalProject({ projectRoot: resolved.projectRoot, deckDir: resolved.deckDir, board: resolved.defaultBoard ?? 'main', zeroFootprint: prior?.zeroFootprint ?? false, profiles: [...(prior?.profiles ?? []).filter(p => p.id !== id), profile] })));
});

program
  .command('init')
  .description('Initialize a .contextdeck workspace (in-repo or via --global <name> pointer)')
  .option('-d, --dir <path>', 'Project directory')
  .option('-t, --title <title>', 'Default board title', 'Project Context')
  .option('-s, --slug <slug>', 'Default board slug', 'main')
  .option('-g, --global <name>', 'Store workspace under ~/.contextdeck/workspaces/<name> and write .contextdeck.yaml pointer')
  .option('--zero-footprint <name>', 'Store workspace and project binding in the user profile only')
  .option('--demo', 'Also seed the interactive Realtime Sync Engine v2 demo board')
  .action(async (opts) => {
    const targetDir = opts.dir ? path.resolve(opts.dir) : process.cwd();
    const boardSlug = opts.demo ? 'realtime-sync-v2' : validateBoardSlug(opts.slug);

    if (opts.zeroFootprint) {
      if (!/^[a-zA-Z0-9_-]{1,80}$/.test(opts.zeroFootprint)) throw new ValidationError('Invalid workspace name.');
      const deckDir = path.join(resolveContextDeckHome(), 'workspaces', opts.zeroFootprint);
      await fs.mkdir(deckDir, { recursive: true, mode: 0o700 });
      const store = new ContextDeckStore({ deckDir, projectRoot: targetDir });
      if (opts.demo) await seedDemoBoard(store);
      else if (!(await store.listBoards()).some(b => b.slug === boardSlug)) await store.createBoard({ title: opts.title, slug: boardSlug, setAsDefault: true });
      await saveLocalProject({ projectRoot: targetDir, deckDir, board: boardSlug, zeroFootprint: true, profiles: [] });
      await saveBoardBinding({ boardSlug, projectPath: targetDir, deckDir });
      console.log(`Initialized user-local workspace ${opts.zeroFootprint} (${boardSlug}).`);
      return;
    }

    if (findLocalProject(targetDir)?.zeroFootprint) throw new ValidationError('This project already uses zero-footprint setup. Resolve the existing workspace instead of creating repository files.');

    if (opts.global) {
      const resolved = await initGlobalWorkspacePointer({
        projectRoot: targetDir,
        workspaceName: String(opts.global),
        boardSlug,
      });
      const store = new ContextDeckStore({
        deckDir: resolved.deckDir,
        projectRoot: resolved.projectRoot,
        defaultBoard: resolved.defaultBoard,
        pointerPath: resolved.pointerPath,
      });
      if (opts.demo) {
        const demoSlug = await seedDemoBoard(store);
        console.log(
          `Initialized global ContextDeck "${resolved.workspaceName}" with demo board "${demoSlug}" (pointer: ${resolved.pointerPath})`,
        );
        return;
      }
      const board = await store.createBoard({
        title: opts.title,
        slug: boardSlug,
        setAsDefault: true,
      });
      console.log(
        `Initialized global ContextDeck "${resolved.workspaceName}" board "${board.title}" (${board.slug}) (pointer: ${resolved.pointerPath})`,
      );
      return;
    }

    const store = new ContextDeckStore({
      deckDir: path.join(targetDir, '.contextdeck'),
      projectRoot: targetDir,
    });
    if (opts.demo) {
      const demoSlug = await seedDemoBoard(store);
      await ensureContextDeckGitignore(targetDir);
      console.log(`Initialized ContextDeck with demo board "${demoSlug}" in ${store.deckDir}`);
      return;
    }
    const board = await store.createBoard({
      title: opts.title,
      slug: boardSlug,
      setAsDefault: true,
    });
    await ensureContextDeckGitignore(targetDir);
    console.log(`Initialized ContextDeck board "${board.title}" (${board.slug}) in ${store.deckDir}`);
  });

program
  .command('serve')
  .description('Start the local ContextDeck web UI, REST/SSE API, and Streamable HTTP MCP server')
  .option('-d, --dir <path>', 'Workspace directory')
  .option('-p, --port <number>', 'Port to listen on', '4310')
  .option('-H, --host <host>', 'Host to bind', '127.0.0.1')
  .option('--allow-remote', 'Allow binding a non-loopback host or custom --allowed-hosts (plain HTTP)', false)
  .option('--allowed-hosts <csv>', 'Comma-separated additional allowed Host headers (requires --allow-remote)')
  .option('--demo', 'Seed the demo board if the workspace is empty or uninitialized')
  .action(async (opts) => {
    let store: ContextDeckStore;
    let defaultBoard: string | undefined;
    let pointerPath: string | undefined;

    try {
      const { store: resolvedStore, resolved } = resolveStore(opts.dir);
      store = resolvedStore;
      defaultBoard = resolved.defaultBoard;
      pointerPath = resolved.pointerPath;
    } catch (err) {
      if (opts.demo && err instanceof WorkspaceNotFoundError) {
        const targetDir = opts.dir ? path.resolve(opts.dir) : process.cwd();
        store = new ContextDeckStore({
          deckDir: path.join(targetDir, '.contextdeck'),
          projectRoot: targetDir,
        });
        await seedDemoBoard(store);
        await ensureContextDeckGitignore(targetDir);
      } else {
        throw err;
      }
    }

    if (opts.demo && (await store.listBoards()).length === 0) {
      await seedDemoBoard(store);
    }

    const allowedHosts = opts.allowedHosts
      ? String(opts.allowedHosts)
          .split(',')
          .map((h) => h.trim())
          .filter(Boolean)
      : [];

    const { startServer } = await import('@contextdeck/server');
    const release = await acquireSupervisor(store.deckDir);
    const srv = await startServer({
      deckDir: store.deckDir,
      projectRoot: store.projectRoot,
      defaultBoard,
      pointerPath,
      port: Number.parseInt(opts.port, 10),
      host: opts.host,
      allowRemote: Boolean(opts.allowRemote),
      allowedHosts,
    }).catch(async error => { await release(); throw error; });
    console.log(`ContextDeck running:`);
    console.log(`  Launch URL   : ${srv.launchUrl}`);
    console.log(`  Web UI & API : ${srv.url}`);
    console.log(`  MCP (HTTP)   : ${srv.mcpUrl}`);
    console.log(`  Workspace    : ${store.deckDir}`);
    console.log(`  Tip          : Launch URL is single-use (120s). Run \`cdeck open\` anytime for a new one.`);

    let shuttingDown = false;
    const shutdown = async () => {
      if (shuttingDown) return;
      shuttingDown = true;
      try {
        await srv.close();
        await release();
        process.exit(0);
      } catch (err) {
        console.error('Error during ContextDeck shutdown:', err);
        process.exit(1);
      }
    };
    process.once('SIGINT', () => {
      void shutdown();
    });
    process.once('SIGTERM', () => {
      void shutdown();
    });
  });

program
  .command('open')
  .description('Mint and print a fresh single-use browser launch URL for a running ContextDeck server')
  .option('-d, --dir <path>', 'Workspace directory')
  .option('-p, --port <number>', 'Port where ContextDeck server is running', '4310')
  .option('-H, --host <host>', 'Host where ContextDeck server is running', '127.0.0.1')
  .action(async (opts) => {
    const { store } = resolveStore(opts.dir);
    const { formatHostForUrl, readWorkspaceToken } = await import('@contextdeck/server');
    const port = Number.parseInt(opts.port, 10);
    const hostUrl = formatHostForUrl(String(opts.host));
    const baseUrl = `http://${hostUrl}:${port}`;
    const targetDir = store.projectRoot ?? store.rootDir;

    if (!store.isInitialized()) {
      throw new Error(
        `No initialized ContextDeck workspace found at "${store.rootDir}".\n` +
          `Pass \`--dir <project-path>\` (e.g. \`cdeck open --dir ~/contextdeck\`), \`cd\` into your project, or set \`CONTEXTDECK_DIR\`.`,
      );
    }

    let token: string;
    try {
      token = await readWorkspaceToken(store.runtimeDir);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `${detail}\n` +
          `Workspace: ${store.rootDir}\n` +
          `Start a server for this workspace (\`cdeck serve --dir "${targetDir}" --port ${port}\`) or pass \`--dir <project-path>\` for the running workspace.`,
      );
    }

    let res: Response;
    try {
      res = await fetch(`${baseUrl}/api/auth/bootstrap`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Could not connect to ContextDeck at ${baseUrl} (${detail}).\n` +
          `Start it with \`cdeck serve --dir "${targetDir}" --port ${port}\` or \`cdeck daemon start --dir "${targetDir}" --port ${port}\`.`,
      );
    }
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`Failed to mint launch URL from ${baseUrl} (${res.status}): ${body}`);
    }
    const data = (await res.json()) as { path: string };
    console.log(`${baseUrl}${data.path}`);
  });

program
  .command('mcp')
  .description('Run ContextDeck as a stdio MCP server (for Cursor, Claude Code, Codex, etc.)')
  .option('-d, --dir <path>', 'Workspace directory')
  .option('-b, --board <slug>', 'Default board slug')
  .option('--optional', 'Stay quiet in standby mode when the current checkout is not attached to a board', false)
  .action(async (opts) => {
    const { startStdioMcpServer, startStandbyStdioMcpServer } = await import('@contextdeck/server');
    // D4 / D9: Resolve workspace via E4; never auto-initialize
    try {
      const { store } = resolveStore(opts.dir);
      await startStdioMcpServer(store, opts.board);
    } catch (err) {
      if (opts.optional && err instanceof WorkspaceNotFoundError) {
        await startStandbyStdioMcpServer(opts.dir ? path.resolve(opts.dir) : process.cwd());
        return;
      }
      throw err;
    }
  });

program
  .command('status')
  .description('Show current board revision, session drift, and stale artifacts')
  .option('-d, --dir <path>', 'Workspace directory')
  .option('-b, --board <slug>', 'Board slug')
  .option('--brief-hook', 'Print a concise hook-friendly summary (exits 0 even if uninitialized)')
  .action(async (opts) => {
    let store: ContextDeckStore;
    try {
      const { store: resolvedStore } = resolveStore(opts.dir);
      store = resolvedStore;
    } catch (err) {
      if (opts.briefHook) return;
      console.log(err instanceof Error ? err.message : 'No ContextDeck workspace found. Run `cdeck init`.');
      return;
    }
    if (!store.isInitialized()) {
      if (opts.briefHook) return;
      console.log('No .contextdeck workspace found. Run `cdeck init` or `cdeck init --demo`.');
      return;
    }
    const snapshot = await store.getSnapshot(opts.board);
    if (opts.briefHook) {
      const safeTitle = neutralizeUntrustedDelimiters(capSingleLine(snapshot.config.title, 160));
      console.log(
        `[ContextDeck] Board "${safeTitle}" (${snapshot.config.slug}) is at rev ${snapshot.config.revision} | ${snapshot.decisions.filter((d) => d.status === 'accepted').length} active decisions | ${snapshot.drift.staleArtifacts.length} stale artifacts | ${snapshot.drift.driftedSessions.length} drifted sessions. Call board_get_brief to sync.`,
      );
      return;
    }
    console.log(`Board: ${snapshot.config.title} (${snapshot.config.slug}) — rev ${snapshot.config.revision}`);
    console.log(`Sessions: ${snapshot.sessions.length} (${snapshot.drift.driftedSessions.length} behind)`);
    console.log(`Decisions: ${snapshot.decisions.length}`);
    console.log(
      `Tasks: ${snapshot.tasks.length} | Diagrams: ${snapshot.diagrams.length} | Media: ${snapshot.media.length} | Quizzes: ${snapshot.quizzes.length}`,
    );
    if (snapshot.drift.staleArtifacts.length > 0) {
      console.log('\nStale Artifacts:');
      for (const s of snapshot.drift.staleArtifacts) {
        console.log(`  - [${s.artifactType}] ${s.title} (${s.artifactId}): ${s.reasons.join('; ')}`);
      }
    }
    if (snapshot.drift.driftedSessions.length > 0) {
      console.log('\nDrifted Sessions:');
      for (const ds of snapshot.drift.driftedSessions) {
        console.log(`  - ${ds.sessionId} [${ds.harness}] ${ds.title}: behind by ${ds.behindBy}`);
      }
    }
  });

program
  .command('brief')
  .description('Print or update the living brief, or emit a copy-ready Context Pack')
  .option('-d, --dir <path>', 'Workspace directory')
  .option('-b, --board <slug>', 'Board slug')
  .option('--pack', 'Output full Context Pack including active decisions, tasks, and web-chat update protocol')
  .option('--set <markdown>', 'Update the living brief text')
  .option('--file <path>', 'Update the living brief from a Markdown file')
  .option('--base-revision <n>', 'Expected board revision for optimistic concurrency check')
  .option('--session <sessionId>', 'Originating session ID')
  .action(async (opts) => {
    const { store } = resolveStore(opts.dir);
    const board = await resolveTargetBoard(store, opts.board, opts.session);
    if (opts.set !== undefined || opts.file !== undefined) {
      const nextBrief =
        opts.file !== undefined ? await fs.readFile(path.resolve(opts.file), 'utf8') : String(opts.set);
      const baseRevision =
        opts.baseRevision !== undefined
          ? parseStrictIntFlag(opts.baseRevision, '--base-revision', 1)
          : undefined;
      const actor: Actor = opts.session
        ? { type: 'agent', sessionId: String(opts.session), label: 'cli' }
        : { type: 'human', label: 'cli' };
      const res = await store.updateBrief(board, nextBrief, actor, { baseRevision });
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    const snapshot = await store.getSnapshot(board);
    if (opts.pack) {
      console.log(generateContextPack(snapshot, { includeUpdateProtocol: true }));
    } else {
      console.log(snapshot.brief);
    }
  });

// Board subcommands
const boardCmd = program.command('board').description('Manage topic/project boards');
boardCmd
  .command('list')
  .option('-d, --dir <path>', 'Workspace directory')
  .action(async (opts) => {
    const { store } = resolveStore(opts.dir);
    const boards = await store.listBoards();
    const def = await store.getDefaultBoardSlug();
    for (const b of boards) {
      console.log(`${b.slug === def ? '*' : ' '} ${b.slug} — ${b.title} (rev ${b.revision})`);
    }
  });

boardCmd
  .command('create <title>')
  .option('-d, --dir <path>', 'Workspace directory')
  .option('-s, --slug <slug>', 'Custom slug')
  .option('--description <text>', 'Description')
  .option('--parent <slug>', 'Parent board slug')
  .option('--paths <csv>', 'Comma-separated relative path globs for automatic hook routing')
  .action(async (title, opts) => {
    const { store } = resolveStore(opts.dir);
    const paths = opts.paths
      ? String(opts.paths)
          .split(',')
          .map((p) => p.trim())
          .filter(Boolean)
      : undefined;
    const b = await store.createBoard({
      title,
      slug: opts.slug,
      description: opts.description,
      ...(opts.parent ? { parentBoard: String(opts.parent) } : {}),
      ...(paths && paths.length > 0 ? { paths } : {}),
    });
    console.log(`Created board "${b.title}" (${b.slug})`);
  });

boardCmd
  .command('use <slug>')
  .description('Switch the workspace default board, or rebind a specific session to a board (AC6.4)')
  .option('-d, --dir <path>', 'Workspace directory')
  .option('--session <sessionId>', 'Rebind this session ID instead of changing the workspace default')
  .action(async (slug: string, opts) => {
    const { store, resolved } = resolveStore(opts.dir);
    const validSlug = validateBoardSlug(slug);
    await store.readBoardConfig(validSlug);
    if (opts.session) {
      const rebound = await store.rebindSession(String(opts.session), validSlug, {
        type: 'human',
        label: 'cli',
      });
      console.log(JSON.stringify(rebound, null, 2));
      return;
    }
    await store.setDefaultBoard(validSlug);
    if (resolved.mode === 'global' && resolved.pointerPath) {
      await updateGlobalWorkspacePointerBoard(resolved.pointerPath, validSlug);
    }
    console.log(`Switched default board to "${validSlug}".`);
  });

boardCmd
  .command('bind <slug> <projectPath>')
  .description('Bind a board slug to a trusted local project root in ~/.contextdeck/bindings.yaml')
  .option('-d, --dir <path>', 'Workspace directory (required unless --global is passed)')
  .option('--global', 'Bind globally by board slug instead of scoping to the current workspace', false)
  .action(async (slug: string, projectPath: string, opts) => {
    // P1 #2: Never silently fall back to a global binding on a failed workspace lookup.
    const deckDir = opts.global ? undefined : resolveStore(opts.dir).store.deckDir;
    const res = await saveBoardBinding({
      boardSlug: slug,
      projectPath,
      deckDir,
    });
    console.log(`Bound board "${res.boardSlug}" -> ${res.projectRoot}`);
    console.log(`  bindings: ${res.bindingsPath}`);
    if (res.workspaceKey) {
      console.log(`  scope   : ${res.workspaceKey}`);
    }
  });

boardCmd
  .command('unbind <slug>')
  .description('Remove a user-local board-to-project binding from ~/.contextdeck/bindings.yaml')
  .option('-d, --dir <path>', 'Workspace directory (required unless --global is passed)')
  .option('--global', 'Remove a global slug binding instead of a workspace-scoped binding', false)
  .action(async (slug: string, opts) => {
    // Round 3 P2: Never silently convert a failed workspace lookup into a global unbind.
    const deckDir = opts.global ? undefined : resolveStore(opts.dir).store.deckDir;
    const res = await removeBoardBinding({ boardSlug: slug, deckDir });
    console.log(
      res.removed
        ? `Removed ${opts.global ? 'global' : 'workspace'} binding for board "${slug}" from ${res.bindingsPath}`
        : `No ${opts.global ? 'global' : 'workspace'} binding found for board "${slug}".`,
    );
  });

boardCmd
  .command('attach <slug> [projectPath]')
  .description('Connect a single local checkout to an existing board without editing any files in that repo')
  .requiredOption('-d, --dir <path>', 'Workspace directory containing the target board')
  .action(async (slug: string, projectPath: string | undefined, opts) => {
    const validSlug = validateBoardSlug(slug);
    const { store } = resolveStore(opts.dir);
    await store.getSnapshot(validSlug);
    const targetProject = await fs.realpath(path.resolve(projectPath ?? process.cwd()));
    const prior = readLocalProject(targetProject);
    const record = await saveLocalProject({
      projectRoot: targetProject,
      deckDir: store.deckDir,
      board: validSlug,
      zeroFootprint: true,
      profiles: prior?.profiles ?? [],
    });
    console.log(JSON.stringify(record, null, 2));
  });

boardCmd
  .command('detach [projectPath]')
  .description('Disconnect a zero-footprint local checkout from its attached ContextDeck board')
  .action(async (projectPath: string | undefined) => {
    const targetProject = await fs.realpath(path.resolve(projectPath ?? process.cwd()));
    const existing = readLocalProject(targetProject);
    await removeLocalProject(targetProject);
    console.log(
      existing
        ? `Detached "${targetProject}" from board "${existing.board}".`
        : `No zero-footprint attachment found for "${targetProject}".`,
    );
  });

// Context Pack subcommands (print / apply updates from file or stdin)
const packCmd = program
  .command('pack')
  .description('Print a Context Pack or apply a structured JSON/Markdown update from a file or stdin');

packCmd
  .command('print')
  .description('Print the board Context Pack Markdown snapshot')
  .option('-d, --dir <path>', 'Workspace directory')
  .option('-b, --board <slug>', 'Board slug')
  .option('--no-protocol', 'Omit the JSON sync-back protocol instructions')
  .action(async (opts) => {
    const { store } = resolveStore(opts.dir);
    const snap = await store.getSnapshot(opts.board);
    console.log(generateContextPack(snap, { includeUpdateProtocol: opts.protocol !== false }));
  });

packCmd
  .command('apply [file]')
  .description('Apply a Context Pack JSON or fenced-JSON update from a file path (or stdin when omitted / "-")')
  .option('-d, --dir <path>', 'Workspace directory')
  .option('-b, --board <slug>', 'Board slug')
  .option('--harness <name>', 'Actor harness label override')
  .action(async (file: string | undefined, opts) => {
    const { store } = resolveStore(opts.dir);
    const MAX_UPDATE_BYTES = 1024 * 1024;
    let raw: string;
    if (file && file !== '-') {
      const stat = await fs.stat(path.resolve(file));
      if (!stat.isFile()) throw new ValidationError(`Update path is not a file: ${file}`);
      if (stat.size > MAX_UPDATE_BYTES) {
        throw new ValidationError(`Update file exceeds ${MAX_UPDATE_BYTES} bytes limit.`);
      }
      raw = await fs.readFile(path.resolve(file), 'utf8');
    } else {
      if (process.stdin.isTTY) {
        throw new ValidationError('Provide an update file path or pipe JSON/Markdown via stdin.');
      }
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of process.stdin) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.byteLength;
        if (total > MAX_UPDATE_BYTES) {
          throw new ValidationError(`Update payload exceeds ${MAX_UPDATE_BYTES} bytes limit.`);
        }
        chunks.push(buf);
      }
      raw = Buffer.concat(chunks).toString('utf8');
    }
    const parsed = parseContextUpdatePayload(raw);
    const result = await store.applyContextUpdate(opts.board, parsed, {
      type: 'agent',
      harness: opts.harness ?? parsed.harness ?? 'cli',
      label: 'pack-apply',
    });
    console.log(JSON.stringify(result, null, 2));
  });

// Session subcommands
const sessionCmd = program.command('session').description('Register or sync agent sessions');
sessionCmd
  .command('register <title>')
  .option('-d, --dir <path>', 'Workspace directory')
  .option('-b, --board <slug>', 'Board slug')
  .option('--harness <name>', 'Agent harness (cursor, claude-code, codex, grok, skill, etc.)', 'custom')
  .option('--parent <sessionId>', 'Parent session ID')
  .option('--summary <text>', 'Session summary')
  .action(async (title, opts) => {
    const { store } = resolveStore(opts.dir);
    const s = await store.registerSession(opts.board, {
      title,
      harness: opts.harness,
      parentSessionId: opts.parent ?? null,
      summary: opts.summary,
    });
    console.log(JSON.stringify(s, null, 2));
  });

sessionCmd
  .command('sync <sessionId>')
  .option('-d, --dir <path>', 'Workspace directory')
  .option('-b, --board <slug>', 'Board slug')
  .option('--ack-revision <n>', 'Acknowledge a specific board revision')
  .action(async (sessionId, opts) => {
    const { store } = resolveStore(opts.dir);
    const ackRevision =
      opts.ackRevision !== undefined
        ? parseStrictIntFlag(opts.ackRevision, '--ack-revision', 0)
        : undefined;
    const board = await resolveTargetBoard(store, opts.board, sessionId);
    const res = await store.syncSession(board, sessionId, { ackRevision });
    console.log(JSON.stringify(res, null, 2));
  });

// Decision subcommands
const decisionCmd = program.command('decision').description('Record or list decisions');
decisionCmd
  .command('add <title>')
  .option('-d, --dir <path>', 'Workspace directory')
  .option('-b, --board <slug>', 'Board slug')
  .option('--summary <text>', 'One-line summary', '')
  .option('--rationale <text>', 'Detailed rationale', '')
  .option('--status <status>', 'proposed | accepted | rejected | deprecated', 'accepted')
  .option('--supersedes <decisionId>', 'Decision ID superseded by this decision')
  .option('--expected-supersedes-version <n>', 'Observed target version, required for accepted supersession')
  .option('--session <sessionId>', 'Originating session ID')
  .option('--tags <csv>', 'Comma-separated tags')
  .action(async (title, opts) => {
    const { store } = resolveStore(opts.dir);
    const board = await resolveTargetBoard(store, opts.board, opts.session);
    const actor: Actor = opts.session
      ? { type: 'agent', sessionId: String(opts.session), label: 'cli' }
      : { type: 'human', label: 'cli' };
    const dec = await store.recordDecision(
      board,
      {
        title,
        summary: opts.summary,
        rationale: opts.rationale,
        status: opts.status as DecisionStatus,
        supersedes: opts.supersedes ?? null,
        expectedSupersedesVersion: opts.expectedSupersedesVersion === undefined ? undefined : parseStrictIntFlag(opts.expectedSupersedesVersion, '--expected-supersedes-version', 1),
        sessionId: opts.session ?? null,
        tags: opts.tags ? String(opts.tags).split(',').map((t) => t.trim()).filter(Boolean) : [],
      },
      actor,
    );
    console.log(JSON.stringify(dec, null, 2));
  });

// Task subcommands
const taskCmd = program.command('task').description('Create or move Kanban tasks');
taskCmd
  .command('add <title>')
  .option('-d, --dir <path>', 'Workspace directory')
  .option('-b, --board <slug>', 'Board slug')
  .option('--column <col>', 'backlog | in_progress | in_review | done', 'backlog')
  .option('--priority <prio>', 'low | medium | high | urgent', 'medium')
  .option('--assignee <name>', 'Assignee', 'unassigned')
  .option('--based-on <csv>', 'Comma-separated linked decision IDs')
  .option('--session <sessionId>', 'Originating session ID')
  .option('--description <text>', 'Description', '')
  .action(async (title, opts) => {
    const { store } = resolveStore(opts.dir);
    const board = await resolveTargetBoard(store, opts.board, opts.session);
    const actor: Actor = opts.session
      ? { type: 'agent', sessionId: String(opts.session), label: 'cli' }
      : { type: 'human', label: 'cli' };
    const task = await store.upsertTask(
      board,
      {
        title,
        column: opts.column as TaskColumn,
        priority: opts.priority as TaskPriority,
        assignee: opts.assignee,
        linkedDecisionIds: opts.basedOn
          ? String(opts.basedOn).split(',').map((s) => s.trim()).filter(Boolean)
          : [],
        description: opts.description,
      },
      actor,
    );
    console.log(JSON.stringify(task, null, 2));
  });

// Diagram subcommand
const diagramCmd = program.command('diagram').description('Attach Mermaid or Excalidraw diagrams');
diagramCmd
  .command('add <title>')
  .requiredOption('--file <path>', 'Path to .mmd or .excalidraw file')
  .option('-d, --dir <path>', 'Workspace directory')
  .option('-b, --board <slug>', 'Board slug')
  .option('--id <diagramId>', 'Existing diagram ID to update (creates a new version)')
  .option('--kind <kind>', 'mermaid | excalidraw (preserves existing kind on update, defaults to mermaid on create)')
  .option('--based-on <csv>', 'Comma-separated decision IDs')
  .option('--job <jobId>', 'Optional claimed refresh job ID fulfilled by this version')
  .option('--lease <token>', 'Active lease token from job claim (required with --job)')
  .option('--note <text>', 'Optional version note')
  .option('--session <sessionId>', 'Originating session ID')
  .action(async (title, opts) => {
    const { store } = resolveStore(opts.dir);
    const board = await resolveTargetBoard(store, opts.board, opts.session);
    const content = await fs.readFile(path.resolve(opts.file), 'utf8');
    const actor: Actor = opts.session
      ? { type: 'agent', sessionId: String(opts.session), label: 'cli' }
      : { type: 'human', label: 'cli' };
    const diag = await store.upsertDiagram(
      board,
      {
        ...(opts.id ? { id: String(opts.id) } : {}),
        title,
        ...(opts.kind !== undefined ? { kind: opts.kind as DiagramKind } : {}),
        content,
        ...(opts.session !== undefined ? { sessionId: String(opts.session) } : {}),
        ...(opts.basedOn !== undefined
          ? {
              basedOnDecisions: String(opts.basedOn)
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean),
            }
          : {}),
        ...(opts.job ? { jobId: String(opts.job) } : {}),
        ...(opts.lease ? { leaseToken: String(opts.lease) } : {}),
        ...(opts.note ? { note: String(opts.note) } : {}),
      },
      actor,
    );
    console.log(JSON.stringify(diag, null, 2));
  });

// Media subcommand (CLI keeps arbitrary readable paths for human intent per AC2.5)
const mediaCmd = program.command('media').description('Attach, update, or prune media artifacts');
mediaCmd
  .command('add <title>')
  .option('-d, --dir <path>', 'Workspace directory')
  .option('-b, --board <slug>', 'Board slug')
  .option('--type <kind>', 'video | audio | doc | link | html | json | custom', 'video')
  .option('--file <path>', 'Local file to copy into the board')
  .option('--url <url>', 'External URL')
  .option('--transcript <text>', 'Transcript text or path to .txt/.md file')
  .option('--chapters <path>', 'Path to chapters JSON array or /idea-to-video timeline.json')
  .option('--duration <seconds>', 'Media duration in seconds')
  .option('--based-on <csv>', 'Comma-separated decision IDs')
  .option('--tags <csv>', 'Comma-separated tags')
  .option('--session <sessionId>', 'Originating session ID')
  .action(async (title, opts) => {
    const { store } = resolveStore(opts.dir);
    const board = await resolveTargetBoard(store, opts.board, opts.session);
    let transcript = opts.transcript as string | undefined;
    if (transcript && (transcript.endsWith('.txt') || transcript.endsWith('.md'))) {
      try {
        transcript = await fs.readFile(path.resolve(transcript), 'utf8');
      } catch {
        // treat as literal text
      }
    }
    let chapters: Array<{ timeSec: number; title: string }> | undefined;
    const parseDuration = (value: unknown): number => {
      const number = typeof value === 'number' ? value : Number(String(value));
      if (!Number.isFinite(number) || number <= 0) throw new Error('Duration must be a positive finite number.');
      return number;
    };
    let durationSec = opts.duration !== undefined ? parseDuration(opts.duration) : undefined;

    if (opts.chapters) {
      const parsed: unknown = JSON.parse(await fs.readFile(path.resolve(opts.chapters), 'utf8'));
      const sceneDoc = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed as Record<string, unknown> : null;
      const input = Array.isArray(parsed) ? parsed : sceneDoc?.scenes;
      if (!Array.isArray(input)) throw new Error('Chapter file must contain an array or a scenes array.');
      const normalized = input.map((item: unknown) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Invalid chapter entry.');
        const entry = item as Record<string, unknown>;
        const timeSec = Number(entry.timeSec ?? entry.start ?? 0);
        if (!Number.isFinite(timeSec) || timeSec < 0) throw new Error('Chapter time must be a nonnegative finite number.');
        return {
          timeSec: Math.round(timeSec * 10) / 10,
          title: String(entry.title ?? entry.label ?? entry.id ?? 'Chapter'),
          narration: String(entry.narration ?? ''),
        };
      });
      chapters = normalized.map(({ timeSec, title }) => ({ timeSec, title }));
      if (durationSec === undefined && sceneDoc?.total_duration !== undefined) {
        durationSec = parseDuration(sceneDoc.total_duration);
      }
      if (!transcript && sceneDoc) {
        transcript = normalized.map(({ timeSec, title, narration }) => {
          const minutes = Math.floor(timeSec / 60);
          const seconds = String(Math.floor(timeSec % 60)).padStart(2, '0');
          return `[${minutes}:${seconds}] ${title}\n${narration}`.trim();
        }).join('\n\n');
      }
    }

    const actor: Actor = opts.session
      ? { type: 'agent', sessionId: String(opts.session), label: 'cli' }
      : { type: 'human', label: 'cli' };
    const artifact = await store.addMedia(
      board,
      {
        title,
        kind: opts.type as MediaKind,
        sourceFilePath: opts.file ? path.resolve(opts.file) : undefined,
        externalUrl: opts.url,
        transcript,
        chapters,
        durationSec: Number.isFinite(durationSec) ? durationSec : undefined,
        sessionId: opts.session ?? null,
        basedOnDecisions: opts.basedOn
          ? String(opts.basedOn).split(',').map((s) => s.trim()).filter(Boolean)
          : [],
        tags: opts.tags ? String(opts.tags).split(',').map((s) => s.trim()).filter(Boolean) : [],
      },
      actor,
    );
    console.log(JSON.stringify(artifact, null, 2));
  });

mediaCmd
  .command('update <mediaId>')
  .description('Publish a new immutable version (<id>.v<N>.<ext>) of an existing media artifact')
  .option('-d, --dir <path>', 'Workspace directory')
  .option('-b, --board <slug>', 'Board slug')
  .option('--title <title>', 'Updated title')
  .option('--file <path>', 'New local file to copy as next immutable version')
  .option('--url <url>', 'Updated external URL')
  .option('--transcript <text>', 'Updated transcript text or path to .txt/.md file')
  .option('--based-on <csv>', 'Updated comma-separated decision IDs')
  .option('--tags <csv>', 'Updated comma-separated tags')
  .option('--job <jobId>', 'Claimed refresh job ID fulfilled by this version')
  .option('--lease <token>', 'Active lease token from job claim (required with --job)')
  .option('--note <text>', 'Optional version note')
  .option('--session <sessionId>', 'Originating session ID')
  .action(async (mediaId: string, opts) => {
    const { store } = resolveStore(opts.dir);
    const board = await resolveTargetBoard(store, opts.board, opts.session);
    let transcript = opts.transcript as string | undefined;
    if (transcript && (transcript.endsWith('.txt') || transcript.endsWith('.md'))) {
      try {
        transcript = await fs.readFile(path.resolve(transcript), 'utf8');
      } catch {
        // treat as literal text
      }
    }
    const actor: Actor = opts.session
      ? { type: 'agent', sessionId: String(opts.session), label: 'cli' }
      : { type: 'human', label: 'cli' };
    const updated = await store.updateMedia(
      board,
      mediaId,
      {
        ...(opts.title !== undefined ? { title: String(opts.title) } : {}),
        ...(opts.file ? { sourceFilePath: path.resolve(String(opts.file)) } : {}),
        ...(opts.url !== undefined ? { externalUrl: String(opts.url) } : {}),
        ...(transcript !== undefined ? { transcript } : {}),
        ...(opts.basedOn !== undefined
          ? {
              basedOnDecisions: String(opts.basedOn)
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean),
            }
          : {}),
        ...(opts.tags !== undefined
          ? {
              tags: String(opts.tags)
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean),
            }
          : {}),
        ...(opts.job ? { jobId: String(opts.job) } : {}),
        ...(opts.lease ? { leaseToken: String(opts.lease) } : {}),
        ...(opts.note ? { note: String(opts.note) } : {}),
      },
      actor,
    );
    console.log(JSON.stringify(updated, null, 2));
  });

mediaCmd
  .command('prune')
  .description('Remove older versioned media files while keeping current and open-job versions')
  .option('-d, --dir <path>', 'Workspace directory')
  .option('-b, --board <slug>', 'Board slug')
  .option('--keep <n>', 'Number of most recent versions to keep per artifact', '1')
  .option('--dry-run', 'Show files that would be removed without deleting them', false)
  .action(async (opts) => {
    const { store } = resolveStore(opts.dir);
    const keepVersions = parseStrictIntFlag(opts.keep, '--keep', 1);
    const result = await store.pruneMedia(opts.board, {
      keepVersions,
      dryRun: Boolean(opts.dryRun),
    });
    console.log(JSON.stringify(result, null, 2));
  });

// Quiz subcommand
const quizCmd = program.command('quiz').description('Publish or update interactive quizzes on the board');
quizCmd
  .command('add')
  .requiredOption('--file <path>', 'Path to a quiz JSON file')
  .option('-d, --dir <path>', 'Workspace directory')
  .option('-b, --board <slug>', 'Board slug')
  .option('--session <sessionId>', 'Originating session ID')
  .action(async (opts) => {
    const { store } = resolveStore(opts.dir);
    const board = await resolveTargetBoard(store, opts.board, opts.session);
    const raw = JSON.parse(await fs.readFile(path.resolve(opts.file), 'utf8'));
    const actor: Actor = opts.session
      ? { type: 'agent', sessionId: String(opts.session), label: 'cli' }
      : { type: 'human', label: 'cli' };
    const quiz = await store.createQuiz(board, raw, actor);
    console.log(JSON.stringify(quiz, null, 2));
  });

quizCmd
  .command('update <quizId>')
  .description('Update quiz questions/metadata while preserving past human attempts')
  .requiredOption('--file <path>', 'Path to a quiz JSON file')
  .option('-d, --dir <path>', 'Workspace directory')
  .option('-b, --board <slug>', 'Board slug')
  .option('--job <jobId>', 'Claimed refresh job ID fulfilled by this version')
  .option('--lease <token>', 'Active lease token from job claim (required with --job)')
  .option('--note <text>', 'Optional version note')
  .option('--session <sessionId>', 'Originating session ID')
  .action(async (quizId: string, opts) => {
    const { store } = resolveStore(opts.dir);
    const board = await resolveTargetBoard(store, opts.board, opts.session);
    const raw = JSON.parse(await fs.readFile(path.resolve(opts.file), 'utf8'));
    const actor: Actor = opts.session
      ? { type: 'agent', sessionId: String(opts.session), label: 'cli' }
      : { type: 'human', label: 'cli' };
    const quiz = await store.updateQuiz(
      board,
      quizId,
      {
        ...raw,
        ...(opts.job ? { jobId: String(opts.job) } : {}),
        ...(opts.lease ? { leaseToken: String(opts.lease) } : {}),
        ...(opts.note ? { note: String(opts.note) } : {}),
      },
      actor,
    );
    console.log(JSON.stringify(quiz, null, 2));
  });

// Job subcommands (AC7.4, D19)
const jobCmd = program.command('job').description('Manage artifact refresh jobs');

jobCmd
  .command('list')
  .option('-d, --dir <path>', 'Workspace directory')
  .option('-b, --board <slug>', 'Board slug')
  .option('--status <status>', 'Filter by status (queued | claimed | done | failed | blocked)')
  .option('--type <artifactType>', 'Filter by artifactType (diagram | media | quiz)')
  .action(async (opts) => {
    const { store } = resolveStore(opts.dir);
    const jobs = await store.listJobs(opts.board, {
      ...(opts.status ? { status: opts.status as RefreshJobStatus } : {}),
      ...(opts.type ? { artifactType: opts.type as RefreshJobArtifactType } : {}),
    });
    console.log(JSON.stringify(jobs, null, 2));
  });

jobCmd
  .command('create <artifactType> <artifactId>')
  .description('Queue a refresh job for a diagram, media, or quiz artifact')
  .option('-d, --dir <path>', 'Workspace directory')
  .option('-b, --board <slug>', 'Board slug')
  .option('--reason <text>', 'Optional reason for regeneration')
  .option('--session <sessionId>', 'Originating session ID')
  .action(async (artifactType: string, artifactId: string, opts) => {
    const { store } = resolveStore(opts.dir);
    const board = await resolveTargetBoard(store, opts.board, opts.session);
    const actor: Actor = opts.session
      ? { type: 'agent', sessionId: String(opts.session), label: 'cli' }
      : { type: 'human', label: 'cli' };
    const res = await store.createRefreshJob(
      board,
      {
        artifactType: artifactType as RefreshJobArtifactType,
        artifactId,
        ...(opts.reason ? { reason: String(opts.reason) } : {}),
      },
      actor,
    );
    console.log(JSON.stringify(res, null, 2));
  });

jobCmd
  .command('claim [jobId]')
  .description('Atomically claim a queued or lease-expired refresh job')
  .option('-d, --dir <path>', 'Workspace directory')
  .option('-b, --board <slug>', 'Board slug')
  .option('--type <artifactType>', 'Filter by artifactType (diagram | media | quiz)')
  .option('--media-kind <kind>', 'Filter by media kind (video | audio | doc | ...)')
  .option('--by <label>', 'Claimant label', 'cli')
  .action(async (jobId: string | undefined, opts) => {
    const { store } = resolveStore(opts.dir);
    const claimed = await store.claimJob(
      opts.board,
      {
        ...(jobId ? { jobId } : {}),
        ...(opts.type ? { artifactType: opts.type as RefreshJobArtifactType } : {}),
        ...(opts.mediaKind ? { mediaKind: opts.mediaKind as MediaKind } : {}),
        claimedBy: String(opts.by),
      },
      { type: 'agent', label: String(opts.by) },
    );
    console.log(JSON.stringify(claimed, null, 2));
  });

jobCmd
  .command('renew <jobId>')
  .requiredOption('--lease <token>', 'Active lease token from claim')
  .option('-d, --dir <path>', 'Workspace directory')
  .option('-b, --board <slug>', 'Board slug')
  .action(async (jobId: string, opts) => {
    const { store } = resolveStore(opts.dir);
    const renewed = await store.renewJob(opts.board, jobId, { leaseToken: String(opts.lease) });
    console.log(JSON.stringify(renewed, null, 2));
  });

jobCmd
  .command('release <jobId>')
  .requiredOption('--lease <token>', 'Active lease token from claim')
  .option('-d, --dir <path>', 'Workspace directory')
  .option('-b, --board <slug>', 'Board slug')
  .option('--reason <text>', 'Optional reason')
  .action(async (jobId: string, opts) => {
    const { store } = resolveStore(opts.dir);
    const released = await store.releaseJob(opts.board, jobId, {
      leaseToken: String(opts.lease),
      ...(opts.reason ? { reason: String(opts.reason) } : {}),
    });
    console.log(JSON.stringify(released, null, 2));
  });

jobCmd
  .command('complete <jobId>')
  .requiredOption('--lease <token>', 'Active lease token from claim')
  .option('-d, --dir <path>', 'Workspace directory')
  .option('-b, --board <slug>', 'Board slug')
  .option('--artifact-version <n>', 'Artifact version created by this job')
  .option('--summary <text>', 'Completion summary')
  .option('--fail <error>', 'Mark the job failed with an error message')
  .option('--blocked <reason>', 'Mark the job blocked pending dependency setup')
  .action(async (jobId: string, opts) => {
    const { store } = resolveStore(opts.dir);
    const artifactVersion =
      opts.artifactVersion !== undefined
        ? parseStrictIntFlag(opts.artifactVersion, '--artifact-version', 1)
        : undefined;
    const completed = await store.completeJob(opts.board, jobId, {
      leaseToken: String(opts.lease),
      status: opts.blocked ? 'blocked' : opts.fail ? 'failed' : 'done',
      ...(artifactVersion !== undefined ? { artifactVersion } : {}),
      ...(opts.summary ? { summary: String(opts.summary) } : {}),
      ...(opts.blocked || opts.fail ? { error: String(opts.blocked ?? opts.fail) } : {}),
    });
    console.log(JSON.stringify(completed, null, 2));
  });

// Local human-started refresh job worker (AC7.5, D18)
jobCmd.command('retry <id>').option('--dir <path>').option('--board <slug>').action(async (id, opts) => {
  const { store } = resolveStore(opts.dir); console.log(JSON.stringify(await store.retryJob(opts.board, id), null, 2));
});
const coverageCmd = program.command('coverage').description('Review artifact evaluation coverage');
coverageCmd.command('list').option('--dir <path>').option('--board <slug>').action(async opts => {
  const { store } = resolveStore(opts.dir); console.log(JSON.stringify(await store.getCoverageNotices(opts.board), null, 2));
});
coverageCmd.command('confirm <type> <id> <evaluationId>').option('--dir <path>').option('--board <slug>').action(async (type, id, evaluationId, opts) => {
  if (!['diagram', 'media', 'quiz'].includes(type)) throw new ValidationError('Invalid artifact type.');
  const { store } = resolveStore(opts.dir); await store.acknowledgeCoverage(opts.board, type, id, evaluationId); console.log('Coverage confirmed.');
});

const workerCmd = program
  .command('worker')
  .description('Run user-local refresh job handlers from ~/.contextdeck/worker.yaml')
  .option('-d, --dir <path>', 'Workspace directory')
  .option('-b, --board <slug>', 'Limit to a single board slug')
  .option('--once', 'Process at most one available job and exit', false)
  .option('--interval <seconds>', 'Polling interval in seconds (alias of --poll-ms)')
  .option('--poll-ms <ms>', 'Polling interval in milliseconds')
  .option('--name <label>', 'Worker claimant label')
  .action(async (opts) => {
    const { store } = resolveStore(opts.dir);
    if (opts.interval !== undefined && opts.pollMs !== undefined) {
      throw new ValidationError('Cannot specify both --interval and --poll-ms.');
    }
    let pollMs = 3000;
    if (opts.interval !== undefined) {
      const trimmed = String(opts.interval).trim();
      const secs = Number(trimmed);
      if (!trimmed || !Number.isFinite(secs) || secs < 0.1) {
        throw new ValidationError('Invalid --interval value: expected a number >= 0.1 seconds.');
      }
      pollMs = Math.round(secs * 1000);
    } else if (opts.pollMs !== undefined) {
      pollMs = parseStrictIntFlag(opts.pollMs, '--poll-ms', 100);
    }

    if (opts.once) {
      const res = await runWorkerOnce(store, {
        boardSlug: opts.board,
        workerName: opts.name,
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    let stopping = false;
    const stop = () => {
      stopping = true;
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);

    console.log(`ContextDeck worker polling ${store.deckDir} (every ${pollMs}ms)...`);
    await runWorkerLoop(store, {
      boardSlug: opts.board,
      workerName: opts.name,
      pollMs,
      shouldStop: () => stopping,
      onResult: (res) => {
        console.log(
          `[worker] ${res.boardSlug}/${res.jobId} -> ${res.status}${res.message ? `: ${res.message}` : ''}`,
        );
      },
      onTransientError: (err) => {
        console.error(
          `[worker] transient error (continuing): ${err instanceof Error ? err.message : String(err)}`,
        );
      },
    });
  });

workerCmd
  .command('trust')
  .description('Review and trust the current ~/.contextdeck/worker.yaml handler configuration')
  .action(async () => {
    const res = await trustWorkerConfig();
    console.log(`Trusted worker config: ${res.configPath}`);
    console.log(`  sha256  : ${res.sha256}`);
    console.log(`  handlers: ${res.handlers.length > 0 ? res.handlers.join(', ') : '(none)'}`);
  });

workerCmd.command('starter').description('Write packaged starter handler configuration for review').action(async () => {
  const paths = resolveWorkerConfigPaths();
  const existing = await loadWorkerConfig().catch(error => { if (error.code === 'NOT_FOUND') return null; throw error; });
  const config = existing?.config ?? { handlers: {} };
  const entry = await fs.realpath(fileURLToPath(import.meta.url));
  const node = await fs.realpath(process.execPath);
  for (const [key, kind] of [['quiz', 'quiz'], ['media:video', 'video']]) {
    if (!config.handlers[key]) config.handlers[key] = { argv: [node, entry, 'starter-handler', kind], timeoutSec: 600, cwd: process.env.HOME ?? os.homedir() };
  }
  await fs.mkdir(paths.homeDir, { recursive: true, mode: 0o700 });
  await atomicWriteFile(paths.configPath, JSON.stringify(config, null, 2) + '\n', 0o600);
  console.log('Starter handlers configured. Review worker.yaml, then run cdeck worker trust. Video needs ffmpeg; narration uses macOS speech on Mac or a configured loopback speech server.');
});
program.command('starter-handler <kind>').description('Run a packaged handler under an active worker claim').action(async kind => runStarterHandler(kind));
program.command('starter').description('Create a runnable quiz and queue a local narrated video').option('--dir <path>').option('--board <slug>').action(async opts => {
  const { store } = resolveStore(opts.dir); const snapshot = await store.getSnapshot(opts.board);
  const accepted = snapshot.decisions.filter(d => d.status === 'accepted');
  const quiz = await store.createQuiz(opts.board, { title: 'Current decisions', questions: starterQuizQuestions(accepted), basedOnDecisions: accepted.slice(0, 100).map(d => d.id) });
  const video = await store.addMedia(opts.board, { title: 'Current decisions walkthrough', kind: 'video', basedOnDecisions: accepted.slice(0, 100).map(d => d.id), transcript: 'Awaiting local narration and rendering.' });
  const queued = await store.createRefreshJob(opts.board, { artifactType: 'media', artifactId: video.id }, { type: 'human' });
  console.log(JSON.stringify({ quiz: quiz.id, video: video.id, job: queued.job.id }, null, 2));
});

const runnerCmd = program
  .command('runner')
  .description('Manage opt-in user-local CLI runner trust (~/.contextdeck/runners.yaml)');

runnerCmd.command('configure <harness> <mode>').requiredOption('--model <model>').option('--reasoning <level>').option('--enable').action(async (harness, mode, opts) => {
  const settings = RunnerModelSettingsSchema.parse({ model: opts.model, ...(opts.reasoning ? { reasoning: opts.reasoning } : {}) });
  console.log(JSON.stringify(await configureRunnerMode({ harness: RunnerHarnessIdSchema.parse(harness), mode: RunnerModeSchema.parse(mode), ...settings, enable: Boolean(opts.enable) }), null, 2));
});
runnerCmd.command('capabilities').action(() => console.log(JSON.stringify({ codex: { version: '0.164.0', execution: 'disabled', compatibility: 'installed help checked', enforcement: 'native isolation validation required' }, 'claude-code': { execution: 'disabled', compatibility: 'documented flags', native: 'unverified' }, grok: { execution: 'disabled', reason: 'Installed binary and OS sandbox enforcement unverified. MCP and portable transfer remain available.' }, cursor: { discovery: 'bound user-hook evidence', canvas: 'public cursor/canvas source projection; native discovery/reveal requires installed vendor support' } }, null, 2)));

runnerCmd
  .command('trust')
  .description('Review and trust the current ~/.contextdeck/runners.yaml local runner configuration')
  .action(async () => {
    const res = await trustRunnerConfig();
    console.log(`Trusted runner config: ${res.configPath}`);
    console.log(`  sha256 : ${res.sha256}`);
    console.log(`  enabled: ${res.enabled}`);
    console.log(`  runners: ${res.runners.length > 0 ? res.runners.join(', ') : '(none)'}`);
  });

runnerCmd
  .command('status')
  .description('Show whether user-local CLI runners are configured and trusted')
  .action(async () => {
    const res = await resolveTrustedRunnerConfig();
    if (!res.trusted || !res.enabled) {
      console.log(`Local runners: DISABLED (${res.reason})`);
      return;
    }
    const enabledRunners = Object.entries(res.loaded.config.runners)
      .filter(([, cfg]) => cfg?.enabled)
      .map(([name]) => name);
    console.log(`Local runners: TRUSTED & ENABLED (${res.loaded.configPath})`);
    console.log(`  sha256 : ${res.loaded.sha256}`);
    console.log(`  runners: ${enabledRunners.length > 0 ? enabledRunners.join(', ') : '(none)'}`);
  });

// Setup harness adapters
program
  .command('setup <harness>')
  .description(
    'Configure or remove harness integration (claude-code | cursor | codex | grok | antigravity | agents-md)',
  )
  .option('-d, --dir <path>', 'Project root directory')
  .option('--uninstall', 'Remove only ContextDeck-managed entries from target config files', false)
  .option('--apply', 'Execute external CLI registration commands (used by antigravity)', false)
  .action(async (harness: string, opts) => {
    if (!HARNESS_TARGETS.includes(harness as HarnessTarget)) {
      console.error(
        `Unknown harness "${harness}". Choose one of: ${HARNESS_TARGETS.join(', ')}`,
      );
      process.exit(1);
    }
    const rootDir = opts.dir ? path.resolve(opts.dir) : process.cwd();
    const res = await setupHarness(rootDir, harness as HarnessTarget, {
      uninstall: Boolean(opts.uninstall),
      apply: Boolean(opts.apply),
    });
    console.log(`${opts.uninstall ? 'Uninstalled' : 'Configured'} ${harness}:`);
    for (const f of res.filesWritten) console.log(`  wrote ${f}`);
    for (const f of res.filesRemoved) console.log(`  removed ${f}`);
    for (const n of res.notes) console.log(`  note: ${n}`);
  });

program.parseAsync(process.argv).catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
}
