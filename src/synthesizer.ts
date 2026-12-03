import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  BoardDossierSchema,
  type Annotation,
  type BoardDossier,
  type ExtraRepo,
  type StorageMode,
  type ArchLayer,
  type ArchNode,
  type ArchEdge,
  type ExecutionFlow,
  type MentalModel,
  type MasteryCheck,
  type Decision,
  type WorkItem,
} from './schema.js';
import { scanRepository, type RepoScanResult } from './scanner.js';
import { V2Store, slugify } from './store.js';
import { buildSynthesizerEnv } from './env.js';

const execFileAsync = promisify(execFile);

export type SynthesizerBackend = 'auto' | 'claude' | 'codex' | 'agy' | 'static';

const DEFAULT_SYNTH_TIMEOUT_MS = 300_000; // 5 minutes (overridable via CONTEXTDECK_SYNTH_TIMEOUT_MS or --timeout)
const NOISY_COMMIT_RE = /^(chore(\([^)]+\))?:\s*(bump|release|version)|merge\s+(pull request|branch|remote-tracking)|revert\s+")/i;

export function resolveSynthTimeoutMs(overrideMs?: number): number {
  if (overrideMs && Number.isFinite(overrideMs) && overrideMs >= 5_000) return overrideMs;
  const envMs = Number(process.env.CONTEXTDECK_SYNTH_TIMEOUT_MS);
  if (Number.isFinite(envMs) && envMs >= 5_000) return envMs;
  return DEFAULT_SYNTH_TIMEOUT_MS;
}

export async function detectInstalledClis(
  preferred: SynthesizerBackend = 'auto',
  env: NodeJS.ProcessEnv = process.env,
): Promise<Array<'claude' | 'codex' | 'agy'>> {
  if (preferred === 'static') return [];
  const order: Array<'claude' | 'codex' | 'agy'> =
    preferred === 'auto' ? ['claude', 'codex', 'agy'] : [preferred];
  const found: Array<'claude' | 'codex' | 'agy'> = [];
  for (const bin of order) {
    try {
      await execFileAsync('which', [bin], { timeout: 2500, env });
      found.push(bin);
    } catch {
      // try next
    }
  }
  return found;
}

export async function detectInstalledCli(
  preferred: SynthesizerBackend = 'auto',
  env: NodeJS.ProcessEnv = process.env,
): Promise<'claude' | 'codex' | 'agy' | null> {
  const all = await detectInstalledClis(preferred, env);
  return all[0] ?? null;
}

function buildDeterministicInitialDossier(
  scan: RepoScanResult,
  slug: string,
  storageMode: StorageMode,
  lastSyncError?: string,
): BoardDossier {
  const now = new Date().toISOString();
  const title = scan.repoName
    .split(/[-_]+/)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');

  const layers: ArchLayer[] = [
    { id: 'interface', label: 'Interfaces & Entrypoints', subtitle: 'User UI, CLI, and external boundaries', order: 0 },
    { id: 'core', label: 'Core Engine & Logic', subtitle: 'Domain pipelines, orchestration, and rules', order: 1 },
    { id: 'foundation', label: 'State, Data & Tooling', subtitle: 'Persistence, config, tests, and assets', order: 2 },
  ];

  const nodes: ArchNode[] = scan.topDirectories.slice(0, 6).map((d, idx) => {
    const lower = d.dir.toLowerCase();
    const layerId =
      lower.includes('web') || lower.includes('ui') || lower.includes('app') || lower.includes('cli') || lower.includes('site')
        ? 'interface'
        : lower.includes('core') || lower.includes('server') || lower.includes('engine') || lower.includes('src') || lower.includes('lib')
          ? 'core'
          : 'foundation';
    const kind: ArchNode['kind'] =
      lower.includes('web') || lower.includes('ui') || lower.includes('app')
        ? 'ui'
        : lower.includes('cli') || lower.includes('mcp')
          ? 'integration'
          : lower.includes('server') || lower.includes('api')
            ? 'runtime'
            : lower.includes('test') || lower.includes('e2e')
              ? 'pipeline'
              : 'engine';
    return {
      id: `node_${slugify(d.dir)}_${idx}`,
      label: d.dir,
      layerId,
      kind,
      summary: `${d.files} source files (${d.loc.toLocaleString()} LOC) handling ${d.dir} responsibilities.`,
      deepDive: `Scanned directly from ${d.dir} on branch ${scan.branch}. Contains ${d.sampleFiles.slice(0, 4).join(', ') || 'project modules'}.`,
      whyThisDesign: `Modular boundary isolating ${d.dir} so changes stay localized and testable.`,
      files: d.sampleFiles.slice(0, 5),
      keySymbols: scan.keyFiles
        .filter((f) => f.relPath.startsWith(d.dir))
        .flatMap((f) => f.exports)
        .slice(0, 6),
      decisionIds: [],
      metrics: `${d.files} files · ${d.loc.toLocaleString()} LOC`,
    };
  });

  const edges: ArchEdge[] = [];
  for (let i = 0; i < nodes.length - 1; i++) {
    edges.push({
      id: `edge_${i}`,
      from: nodes[i]!.id,
      to: nodes[i + 1]!.id,
      label: 'data / calls',
      protocol: 'module import',
      payload: 'typed domain objects',
      isCriticalPath: i < 2,
    });
  }

  const flows: ExecutionFlow[] =
    nodes.length >= 2
      ? [
          {
            id: 'flow_primary',
            title: 'Primary Module Flow',
            trigger: 'User or agent invocation',
            summary: `Traces execution from ${nodes[0]!.label} through ${nodes[nodes.length - 1]!.label}.`,
            steps: nodes.slice(0, 4).map((n, i) => ({
              stepNumber: i + 1,
              nodeId: n.id,
              edgeId: i > 0 ? edges[i - 1]?.id : undefined,
              title: n.label,
              caption: n.summary,
            })),
          },
        ]
      : [];

  const meaningfulCommits = scan.metrics.recentCommits.filter((c) => !NOISY_COMMIT_RE.test(c.subject));
  const nowItems: WorkItem[] = (meaningfulCommits.length ? meaningfulCommits : scan.metrics.recentCommits)
    .slice(0, 3)
    .map((c, i) => ({
      id: `now_${i}`,
      title: c.subject,
      detail: `Commit ${c.sha} on ${scan.branch} (${c.date}).`,
      files: scan.branchChangedFiles.slice(0, 3),
      harness: 'git',
      branch: scan.branch,
    }));

  const nextItems: WorkItem[] = [
    {
      id: 'next_1',
      title: 'Run semantic LLM synthesis to enrich architecture & mastery drills',
      detail: 'Run `cdeck sync` with an authenticated local CLI (`claude`, `codex`, or `agy`), or configure `~/.contextdeck/daemon.env` for background sync.',
      files: [],
      priority: 'high',
    },
  ];

  // Never turn noisy bump/merge commits into fake architectural decisions
  const decisions: Decision[] = [];

  const mentalModels: MentalModel[] = [
    {
      id: 'mm_layout',
      title: `${title} Module Topology`,
      tagline: `How ${scan.metrics.fileCount} files (${scan.metrics.totalLoc.toLocaleString()} LOC) divide responsibility`,
      explanation: `The scanned scope is organized primarily around ${scan.topDirectories.slice(0, 3).map((d) => d.dir).join(', ') || 'the repository root'}.`,
      commonMisconception: 'Assuming all logic lives in a single monolith rather than clean package boundaries.',
      codeTraces: [],
      relatedNodeIds: nodes.slice(0, 2).map((n) => n.id),
    },
  ];

  const masteryChecks: MasteryCheck[] = [
    {
      id: 'mc_branch',
      category: 'recent-change',
      prompt: `Which branch is currently active in ${title}, and what is the primary scoped footprint?`,
      contextHint: 'Check the Hero Brief strip on Page 1.',
      options: [
        `${scan.branch} (${scan.metrics.fileCount} scanned files)`,
        'An archived release branch with no recent commits',
        'A detached HEAD with uncommitted migrations only',
        'An upstream mirror with no local changes',
      ],
      correctIndex: 0,
      deepExplanation: `HEAD is currently on ${scan.branch} at ${scan.headSha.slice(0, 7)}.`,
      relatedNodeIds: nodes[0] ? [nodes[0].id] : [],
      relatedDecisionIds: [],
    },
  ];

  return BoardDossierSchema.parse({
    schemaVersion: 2,
    storageMode,
    slug,
    title,
    tagline: `Live architectural dossier for ${scan.repoName}`,
    repoPath: scan.repoPath,
    scopePaths: scan.scopePaths,
    extraRepos: scan.extraRepos,
    ...(scan.baseBranch ? { baseBranch: scan.baseBranch } : {}),
    branch: scan.branch,
    headSha: scan.headSha,
    revision: 1,
    createdAt: now,
    updatedAt: now,
    synthesizedAt: now,
    synthesizer: 'static-git',
    ...(lastSyncError ? { lastSyncError } : {}),
    lastVisitedRevision: 0,
    metrics: scan.metrics,
    state: {
      northStar: `Deliver a crisp, reliable, well-architected ${title}.`,
      executiveSummary: `${title} is currently on branch "${scan.branch}" (${scan.metrics.fileCount} files, ${scan.metrics.totalLoc.toLocaleString()} LOC). Latest change: ${scan.metrics.recentCommits[0]?.subject ?? 'initial scan'}.`,
      health: 'on-track',
      momentumNote: `${scan.metrics.recentCommits.length} recent commits · ${scan.metrics.dirtyFiles.length} uncommitted file(s) on ${scan.branch}`,
      now: nowItems,
      next: nextItems,
      blocked: [],
      decisions,
      openQuestions: [],
    },
    architecture: {
      overview: `Layered module structure across ${scan.topDirectories.slice(0, 4).map((d) => d.dir).join(', ')}.`,
      layers,
      nodes,
      edges,
      flows,
    },
    learning: {
      mentalModels,
      masteryChecks,
      masteryProgress: {},
    },
    sessions: [],
    annotations: [],
    history: [
      {
        revision: 1,
        timestamp: now,
        trigger: 'init',
        headSha: scan.headSha,
        summary: `Initialized dossier from ${scan.repoPath} (${scan.metrics.fileCount} files)`,
        whatShifted: [`Initialized dossier from ${scan.repoPath} (${scan.metrics.fileCount} files)`],
      },
    ],
  });
}

/**
 * Non-destructive metadata refresh when an existing board's LLM synthesis fails (auth/quota/timeout).
 * NEVER overwrites existing state, decisions, architecture, mental models, or mastery checks.
 */
function preserveExistingBoardOnFailure(
  prev: BoardDossier,
  scan: RepoScanResult,
  errorSummary: string,
): BoardDossier {
  const now = new Date().toISOString();
  return BoardDossierSchema.parse({
    ...prev,
    scopePaths: scan.scopePaths.length > 0 ? scan.scopePaths : prev.scopePaths,
    extraRepos: scan.extraRepos.length > 0 ? scan.extraRepos : prev.extraRepos,
    ...(scan.baseBranch ? { baseBranch: scan.baseBranch } : {}),
    branch: scan.branch,
    headSha: scan.headSha,
    updatedAt: now,
    metrics: scan.metrics,
    lastSyncError: errorSummary,
  });
}

function buildSynthesisPrompt(scan: RepoScanResult, prev: BoardDossier | null): string {
  const existingContext = prev
    ? JSON.stringify({
        title: prev.title,
        northStar: prev.state.northStar,
        existingDecisions: prev.state.decisions.slice(0, 12),
        openQuestions: prev.state.openQuestions,
        sessions: prev.sessions.slice(0, 6),
        previousHeadSha: prev.headSha,
      })
    : 'null (first synthesis)';

  return [
    'You are a Principal Systems Architect creating a crystal-clear, 2-page Living Project Dossier.',
    'Analyze the REAL scanned repository snapshot below and output ONLY valid JSON (no markdown fences, no commentary outside JSON).',
    'Every single file path, symbol, branch, and fact MUST come strictly from the scanned repository data below. Never invent files or features.',
    'Write in crisp, punchy, senior-engineer prose. Zero fluff, zero corporate jargon, zero em dashes.',
    'Never turn routine release/bump commits (like "chore: bump version") into architectural decisions.',
    '',
    'REQUIRED JSON SHAPE:',
    '{',
    '  "title": "Human-friendly project title",',
    '  "tagline": "Sharp 6-10 word subtitle",',
    '  "northStar": "1 crisp sentence stating what this project exists to achieve",',
    '  "executiveSummary": "2-3 direct sentences explaining current state & trajectory for someone returning after 3 days",',
    '  "health": "on-track" | "shipping" | "pivoting" | "at-risk",',
    '  "momentumNote": "1 concise metric-backed pulse line",',
    '  "whatShifted": ["2-4 crisp bullets describing what changed recently in commits/architecture"],',
    '  "now": [{ "id": "now_1", "title": "...", "detail": "...", "files": ["real/path"], "branch": "..." }],',
    '  "next": [{ "id": "next_1", "title": "...", "detail": "...", "files": [], "priority": "high" | "medium" }],',
    '  "blocked": [{ "id": "blk_1", "title": "...", "detail": "...", "files": [] }],',
    '  "decisions": [{ "id": "dec_1", "title": "...", "status": "accepted" | "open" | "superseded", "choice": "...", "rationale": "...", "tradeoff": "...", "linkedNodeIds": ["node_id"], "source": "git" | "claude-code" | "codex" | "antigravity" | "human", "recordedAt": "YYYY-MM-DD" }],',
    '  "openQuestions": [{ "id": "q_1", "question": "...", "context": "...", "options": ["Option A", "Option B"], "linkedNodeIds": ["node_id"], "askedBy": "git", "askedAt": "YYYY-MM-DD" }],',
    '  "architecture": {',
    '    "overview": "1-2 sentences capturing the true system mental model",',
    '    "layers": [{ "id": "layer_1", "label": "...", "subtitle": "...", "order": 0 }], // 3 ordered tiers (0=top/input, 1=core/engine, 2=storage/runtime/output)',
    '    "nodes": [{ "id": "node_1", "label": "...", "layerId": "layer_1", "kind": "ui" | "engine" | "storage" | "integration" | "pipeline" | "runtime", "summary": "1 tight sentence", "deepDive": "2-3 rich sentences explaining how it actually works under the hood", "whyThisDesign": "1-2 sentences on the non-obvious architectural tradeoff", "files": ["real/file.ts"], "keySymbols": ["RealSymbol"], "decisionIds": ["dec_1"], "metrics": "e.g. 6 files · 1.2k LOC" }], // 5 to 8 nodes total across the 3 layers',
    '    "edges": [{ "id": "e1", "from": "node_1", "to": "node_2", "label": "short verb phrase", "protocol": "e.g. HTTP/SSE | IPC | FS atomic rename | Function call", "payload": "exact data moving across edge", "isCriticalPath": true }], // 6 to 10 edges',
    '    "flows": [{ "id": "flow_1", "title": "...", "trigger": "...", "summary": "...", "steps": [{ "stepNumber": 1, "nodeId": "node_1", "edgeId": "optional edge entering this node", "title": "...", "caption": "What happens at this exact hop", "dataSample": "compact payload/command example" }] }] // 2 to 3 killer step-by-step execution flows',
    '  },',
    '  "learning": {',
    '    "mentalModels": [{ "id": "mm_1", "title": "...", "tagline": "...", "explanation": "Clear deep insight that unlocks understanding", "analogy": "Short crisp mental hook", "commonMisconception": "What engineers get wrong at first", "codeTraces": [{ "file": "real/file.ts", "lines": "approx area", "snippet": "3-6 lines illustrating the real pattern", "annotation": "Why this exact pattern matters" }], "relatedNodeIds": ["node_1"] }], // 3 foundational mental models',
    '    "masteryChecks": [{ "id": "mc_1", "category": "failure-mode" | "tradeoff" | "data-flow" | "recent-change", "prompt": "Tough staff-engineer scenario question (NOT trivial recall!)", "contextHint": "Socratic hint pointing to the right subsystem", "options": ["A", "B", "C", "D"], "correctIndex": 0, "deepExplanation": "Why this is right and why the traps fail", "relatedNodeIds": ["node_1"], "relatedDecisionIds": ["dec_1"] }] // 4 high-signal Socratic questions',
    '  }',
    '}',
    '',
    'EXISTING BOARD CONTEXT (preserve existing decisions & open questions unless explicitly superseded/resolved):',
    existingContext,
    '',
    'GROUND-TRUTH REPOSITORY SCAN:',
    JSON.stringify(
      {
        repoName: scan.repoName,
        scopePaths: scan.scopePaths,
        extraRepos: scan.extraRepos.map((e) => ({ repo: path.basename(e.path), scopePaths: e.scopePaths })),
        branch: scan.branch,
        baseBranch: scan.baseBranch,
        headSha: scan.headSha,
        branchChangedFiles: scan.branchChangedFiles.slice(0, 30),
        metrics: scan.metrics,
        topDirectories: scan.topDirectories,
        keyFiles: scan.keyFiles.slice(0, 26),
        readmeExcerpt: scan.readmeExcerpt,
        packageSummary: scan.packageSummary,
        recentDiffSummary: scan.recentDiffSummary,
      },
      null,
      2,
    ),
  ].join('\n');
}

function extractJsonObject(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1]!.trim() : trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    throw new Error('Synthesizer output did not contain a valid JSON object.');
  }
  return JSON.parse(candidate.slice(start, end + 1)) as Record<string, unknown>;
}

async function spawnWithStdin(
  cmd: string,
  args: string[],
  stdinText: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`${cmd} synthesis timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    child.stdout.on('data', (c) => outChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    child.stderr.on('data', (c) => errChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(outChunks).toString('utf8');
      const stderr = Buffer.concat(errChunks).toString('utf8');
      if (code === 0 && stdout.trim()) {
        resolve(stdout);
      } else {
        reject(new Error(`${cmd} exited ${code}: ${(stderr || stdout).trim().slice(0, 300)}`));
      }
    });
    child.stdin.end(stdinText, 'utf8');
  });
}

/**
 * Runs local subscription CLIs completely locked down in an isolated empty temp directory:
 * - Claude Code: `--tools ""`, `--strict-mcp-config`, empty MCP config, `--setting-sources ""`,
 *   `--no-session-persistence`, empty cwd (zero CLAUDE.md, zero hooks, zero MCP, zero exploration!).
 * - Codex: `exec --sandbox read-only -` in isolated temp dir.
 * - Antigravity: `-p` in isolated temp dir.
 */
export async function runLockedDownCli(
  bin: 'claude' | 'codex' | 'agy',
  prompt: string,
  options: { env: NodeJS.ProcessEnv; timeoutMs: number },
): Promise<string> {
  const emptyCwd = await fs.mkdtemp(path.join(os.tmpdir(), 'contextdeck-synth-'));
  try {
    if (bin === 'claude') {
      return await spawnWithStdin(
        'claude',
        [
          '-p',
          '--output-format',
          'text',
          '--tools',
          '',
          '--strict-mcp-config',
          '--mcp-config',
          '{"mcpServers":{}}',
          '--setting-sources',
          '',
          '--no-session-persistence',
        ],
        prompt,
        emptyCwd,
        options.env,
        options.timeoutMs,
      );
    }
    if (bin === 'codex') {
      return await spawnWithStdin(
        'codex',
        ['exec', '--sandbox', 'read-only', '--skip-git-repo-check', '-'],
        prompt,
        emptyCwd,
        options.env,
        options.timeoutMs,
      );
    }
    return await spawnWithStdin('agy', ['-p'], prompt, emptyCwd, options.env, options.timeoutMs);
  } finally {
    await fs.rm(emptyCwd, { recursive: true, force: true }).catch(() => {});
  }
}

async function verifyRepoFiles(repoPath: string, files: string[], extraRepos: ExtraRepo[] = []): Promise<string[]> {
  const valid: string[] = [];
  for (const rel of files) {
    let matched = false;
    const full = path.resolve(repoPath, rel);
    if (full.startsWith(repoPath + path.sep)) {
      matched = await fs.stat(full).then(() => true).catch(() => false);
    }
    if (!matched) {
      for (const er of extraRepos) {
        const prefix = path.basename(er.path) + '/';
        if (!rel.startsWith(prefix)) continue;
        const extraFull = path.resolve(er.path, rel.slice(prefix.length));
        if (extraFull.startsWith(er.path + path.sep)) {
          matched = await fs.stat(extraFull).then(() => true).catch(() => false);
          if (matched) break;
        }
      }
    }
    if (matched && !valid.includes(rel)) valid.push(rel);
  }
  return valid;
}

export async function synthesizeBoard(
  store: V2Store,
  repoPath: string,
  options: {
    slug?: string;
    backend?: SynthesizerBackend;
    trigger?: 'git-commit' | 'session-end' | 'manual' | 'mcp' | 'init';
    storageMode?: StorageMode;
    scopePaths?: string[];
    extraRepos?: ExtraRepo[];
    baseBranch?: string;
    timeoutMs?: number;
    forceStatic?: boolean;
  } = {},
): Promise<BoardDossier> {
  const provisionalSlug = slugify(options.slug ?? path.basename(path.resolve(repoPath)));
  const prev = await store.getDossier(provisionalSlug);

  const scopePaths = options.scopePaths && options.scopePaths.length > 0 ? options.scopePaths : prev?.scopePaths ?? [];
  const extraRepos = options.extraRepos && options.extraRepos.length > 0 ? options.extraRepos : prev?.extraRepos ?? [];
  const baseBranch = options.baseBranch ?? prev?.baseBranch;

  const scan = await scanRepository(repoPath, { scopePaths, extraRepos, baseBranch });
  const slug = provisionalSlug;
  const trigger = options.trigger ?? (prev ? 'manual' : 'init');
  const storageMode = options.storageMode ?? prev?.storageMode ?? 'zero-footprint';
  const env = buildSynthesizerEnv(store.homeDir);
  const timeoutMs = resolveSynthTimeoutMs(options.timeoutMs);

  const clis = await detectInstalledClis(options.backend ?? 'auto', env);
  if (clis.length === 0) {
    if (prev && !options.forceStatic) {
      const preserved = preserveExistingBoardOnFailure(
        prev,
        scan,
        options.backend === 'static'
          ? undefined as unknown as string
          : 'No local CLI synthesizer found; preserved existing board content and refreshed git metrics.',
      );
      if (options.backend === 'static') delete preserved.lastSyncError;
      return store.saveDossier(preserved);
    }
    const deterministic = buildDeterministicInitialDossier(scan, slug, storageMode);
    return store.saveDossier(deterministic);
  }

  const prompt = buildSynthesisPrompt(scan, prev);
  const failureReasons: string[] = [];

  for (const cli of clis) {
    try {
      const raw = await runLockedDownCli(cli, prompt, { env, timeoutMs });
      const parsed = extractJsonObject(raw) as any;
      const now = new Date().toISOString();
      const nextRevision = (prev?.revision ?? 0) + 1;

      const rawNodes: ArchNode[] = Array.isArray(parsed.architecture?.nodes) ? parsed.architecture.nodes : [];
      const groundedNodes: ArchNode[] = [];
      for (const n of rawNodes) {
        groundedNodes.push({
          ...n,
          files: await verifyRepoFiles(scan.repoPath, Array.isArray(n.files) ? n.files : [], scan.extraRepos),
          keySymbols: Array.isArray(n.keySymbols) ? n.keySymbols.slice(0, 8) : [],
          decisionIds: Array.isArray(n.decisionIds) ? n.decisionIds : [],
        });
      }

      // Preserve ALL existing decisions by default (not just manually pinned ones!) so re-synthesis never wipes history
      const existingDecisions = prev?.state.decisions ?? [];
      const llmDecisions: Decision[] = (Array.isArray(parsed.decisions) ? parsed.decisions : []).filter(
        (d: Decision) => !NOISY_COMMIT_RE.test(String(d.title ?? '')),
      );
      const seenDecisionKeys = new Set(existingDecisions.map((d) => d.title.trim().toLowerCase()));
      const newDecisions = llmDecisions.filter((d) => {
        const key = String(d.title ?? '').trim().toLowerCase();
        if (!key || seenDecisionKeys.has(key)) return false;
        seenDecisionKeys.add(key);
        return true;
      });
      const mergedDecisions = [...newDecisions, ...existingDecisions];

      const whatShifted: string[] =
        Array.isArray(parsed.whatShifted) && parsed.whatShifted.length > 0
          ? parsed.whatShifted.map(String).slice(0, 6)
          : [`Synthesized revision ${nextRevision} via ${cli} (${scan.branch} @ ${scan.headSha.slice(0, 7)})`];

      const nextMentalModels =
        Array.isArray(parsed.learning?.mentalModels) && parsed.learning.mentalModels.length > 0
          ? parsed.learning.mentalModels
          : prev?.learning.mentalModels ?? [];
      const nextMasteryChecks =
        Array.isArray(parsed.learning?.masteryChecks) && parsed.learning.masteryChecks.length > 0
          ? parsed.learning.masteryChecks
          : prev?.learning.masteryChecks ?? [];

      const dossier = BoardDossierSchema.parse({
        schemaVersion: 2,
        storageMode,
        slug,
        title: String(parsed.title || prev?.title || scan.repoName),
        tagline: String(parsed.tagline || prev?.tagline || `Live project dossier for ${scan.repoName}`),
        repoPath: scan.repoPath,
        scopePaths: scan.scopePaths,
        extraRepos: scan.extraRepos,
        ...(scan.baseBranch ? { baseBranch: scan.baseBranch } : {}),
        branch: scan.branch,
        headSha: scan.headSha,
        revision: nextRevision,
        createdAt: prev?.createdAt ?? now,
        updatedAt: now,
        synthesizedAt: now,
        synthesizer: cli,
        // Clear any prior sync error on success
        lastVisitedRevision: prev?.lastVisitedRevision ?? 0,
        metrics: scan.metrics,
        state: {
          northStar: String(parsed.northStar || prev?.state.northStar || ''),
          executiveSummary: String(parsed.executiveSummary || prev?.state.executiveSummary || ''),
          health: parsed.health ?? prev?.state.health ?? 'on-track',
          momentumNote: String(
            parsed.momentumNote || `${scan.metrics.recentCommits.length} recent commits on ${scan.branch}`,
          ),
          now: Array.isArray(parsed.now) && parsed.now.length > 0 ? parsed.now : prev?.state.now ?? [],
          next: Array.isArray(parsed.next) && parsed.next.length > 0 ? parsed.next : prev?.state.next ?? [],
          blocked: Array.isArray(parsed.blocked) ? parsed.blocked : prev?.state.blocked ?? [],
          decisions: mergedDecisions,
          openQuestions:
            Array.isArray(parsed.openQuestions) && parsed.openQuestions.length > 0
              ? parsed.openQuestions
              : prev?.state.openQuestions ?? [],
        },
        architecture:
          groundedNodes.length > 0
            ? {
                overview: String(parsed.architecture?.overview || prev?.architecture.overview || ''),
                layers: Array.isArray(parsed.architecture?.layers) ? parsed.architecture.layers : prev?.architecture.layers ?? [],
                nodes: groundedNodes,
                edges: Array.isArray(parsed.architecture?.edges) ? parsed.architecture.edges : prev?.architecture.edges ?? [],
                flows: Array.isArray(parsed.architecture?.flows) ? parsed.architecture.flows : prev?.architecture.flows ?? [],
              }
            : prev?.architecture ?? { overview: '', layers: [], nodes: [], edges: [], flows: [] },
        learning: {
          mentalModels: nextMentalModels,
          masteryChecks: nextMasteryChecks,
          masteryProgress: prev?.learning.masteryProgress ?? {},
          explainerVideo: prev?.learning.explainerVideo,
        },
        sessions: prev?.sessions ?? [],
        annotations: prev?.annotations ?? [],
        history: [
          {
            revision: nextRevision,
            timestamp: now,
            trigger,
            headSha: scan.headSha,
            summary: whatShifted[0] ?? `Synced via ${cli}`,
            whatShifted,
          },
          ...(prev?.history ?? []).slice(0, 49),
        ],
      });

      return store.saveDossier(dossier);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      failureReasons.push(`${cli}: ${msg}`);
      console.warn(`[contextdeck synthesizer] ${cli} failed, trying next backend: ${msg}`);
    }
  }

  const errorSummary = `Synthesis failed (${failureReasons.join(' | ')}). Existing board content was preserved. If running via daemon with env-based login, configure ${path.join(store.homeDir, 'daemon.env')}.`;

  // CRITICAL: Never wipe an existing board when synthesis fails!
  if (prev) {
    const preserved = preserveExistingBoardOnFailure(prev, scan, errorSummary);
    return store.saveDossier(preserved);
  }

  const deterministic = buildDeterministicInitialDossier(scan, slug, storageMode, errorSummary);
  return store.saveDossier(deterministic);
}

/**
 * Answers a 2-way inline Q&A or Request Change annotation using locked-down local subscription CLI failover.
 */
export async function answerAnnotationWithCli(
  dossier: BoardDossier,
  annotation: Annotation,
  backend: SynthesizerBackend = 'auto',
  homeDir?: string,
): Promise<{ answer: string; answeredBy: string }> {
  const env = buildSynthesizerEnv(homeDir);
  const timeoutMs = resolveSynthTimeoutMs();
  const clis = await detectInstalledClis(backend, env);
  const prompt = [
    `You are a staff engineer answering an inline ${annotation.kind === 'change' ? 'change request' : 'question'} on the ContextDeck board for "${dossier.title}".`,
    'Be direct, concrete, grounded in the real files/architecture below, and keep it to 3-6 crisp sentences (or a tight bullet list). Zero fluff, zero em dashes.',
    '',
    `Highlighted text (${annotation.targetLabel}): "${annotation.selectedText}"`,
    `User ${annotation.kind}: ${annotation.comment}`,
    '',
    'Current Dossier Context:',
    JSON.stringify({
      branch: dossier.branch,
      northStar: dossier.state.northStar,
      executiveSummary: dossier.state.executiveSummary,
      nodes: dossier.architecture.nodes.map((n) => ({
        label: n.label,
        summary: n.summary,
        whyThisDesign: n.whyThisDesign,
        files: n.files,
      })),
      decisions: dossier.state.decisions.slice(0, 6).map((d) => ({
        title: d.title,
        choice: d.choice,
        rationale: d.rationale,
      })),
    }),
  ].join('\n');

  for (const cli of clis) {
    try {
      const answer = (await runLockedDownCli(cli, prompt, { env, timeoutMs })).trim();
      if (answer) return { answer: answer.slice(0, 3000), answeredBy: cli };
    } catch {
      // try next installed CLI
    }
  }

  return {
    answer:
      'No local CLI backend was available right now (auth, quota, or offline). This thread stays open in LIVE_CONTEXT.md so the next connected agent session can resolve it.',
    answeredBy: 'offline-fallback',
  };
}
