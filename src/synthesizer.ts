import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  BoardDossierSchema,
  type Annotation,
  type BoardDossier,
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

const execFileAsync = promisify(execFile);

export type SynthesizerBackend = 'auto' | 'claude' | 'codex' | 'agy' | 'static';

export async function detectInstalledClis(preferred: SynthesizerBackend = 'auto'): Promise<Array<'claude' | 'codex' | 'agy'>> {
  if (preferred === 'static') return [];
  const order: Array<'claude' | 'codex' | 'agy'> =
    preferred === 'auto' ? ['claude', 'codex', 'agy'] : [preferred];
  const found: Array<'claude' | 'codex' | 'agy'> = [];
  for (const bin of order) {
    try {
      await execFileAsync('which', [bin], { timeout: 2500 });
      found.push(bin);
    } catch {
      // try next
    }
  }
  return found;
}

export async function detectInstalledCli(preferred: SynthesizerBackend = 'auto'): Promise<'claude' | 'codex' | 'agy' | null> {
  const all = await detectInstalledClis(preferred);
  return all[0] ?? null;
}

function buildDeterministicDossier(
  scan: RepoScanResult,
  slug: string,
  prev: BoardDossier | null,
  trigger: 'git-commit' | 'session-end' | 'manual' | 'mcp' | 'init',
  storageMode?: StorageMode,
): BoardDossier {
  const now = new Date().toISOString();
  const title = prev?.title ?? scan.repoName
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

  const nowItems: WorkItem[] = scan.metrics.recentCommits.slice(0, 3).map((c, i) => ({
    id: `now_${i}`,
    title: c.subject,
    detail: `Commit ${c.sha} on ${scan.branch} (${c.date}).`,
    files: scan.metrics.dirtyFiles.slice(0, 3),
    harness: 'git',
    branch: scan.branch,
  }));

  const nextItems: WorkItem[] = [
    {
      id: 'next_1',
      title: 'Run semantic LLM synthesis to enrich architecture & mastery drills',
      detail: 'Run `cdeck2 sync` with Claude Code, Codex, or Antigravity CLI to generate deep mental models and Socratic checks.',
      files: [],
      priority: 'high',
    },
  ];

  const existingPinnedDecisions = prev?.state.decisions.filter((d) => d.pinned) ?? [];
  const decisions: Decision[] =
    existingPinnedDecisions.length > 0
      ? existingPinnedDecisions
      : scan.metrics.recentCommits.slice(0, 3).map((c, i) => ({
          id: `dec_git_${i}`,
          title: c.subject.slice(0, 80),
          status: 'accepted',
          choice: c.subject,
          rationale: `Landed in commit ${c.sha} on ${c.date}.`,
          tradeoff: 'Captured automatically from git history; run full synthesis for deeper trade-off analysis.',
          linkedNodeIds: nodes[0] ? [nodes[0].id] : [],
          source: 'git',
          recordedAt: c.date || now,
        }));

  const mentalModels: MentalModel[] = prev?.learning.mentalModels ?? [
    {
      id: 'mm_layout',
      title: `${title} Module Topology`,
      tagline: `How ${scan.metrics.fileCount} files (${scan.metrics.totalLoc.toLocaleString()} LOC) divide responsibility`,
      explanation: `The repository is organized primarily around ${scan.topDirectories.slice(0, 3).map((d) => d.dir).join(', ')}.`,
      commonMisconception: 'Assuming all logic lives in a single monolith rather than clean package boundaries.',
      codeTraces: [],
      relatedNodeIds: nodes.slice(0, 2).map((n) => n.id),
    },
  ];

  const masteryChecks: MasteryCheck[] = prev?.learning.masteryChecks ?? [
    {
      id: 'mc_branch',
      category: 'recent-change',
      prompt: `Which branch is currently active in ${title}, and what was the most recent commit?`,
      contextHint: 'Check the Hero Brief strip on Page 1.',
      options: [
        `${scan.branch} — ${scan.metrics.recentCommits[0]?.subject ?? 'initial state'}`,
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

  const nextRevision = (prev?.revision ?? 0) + 1;
  const shifted = prev
    ? prev.headSha !== scan.headSha
      ? [`HEAD moved ${prev.headSha.slice(0, 7)} -> ${scan.headSha.slice(0, 7)} on ${scan.branch}`]
      : ['Refreshed deterministic repository scan']
    : [`Initialized v2 dossier from ${scan.repoPath} (${scan.metrics.fileCount} files)`];

  return BoardDossierSchema.parse({
    schemaVersion: 2,
    storageMode: storageMode ?? prev?.storageMode ?? 'zero-footprint',
    slug,
    title,
    tagline: prev?.tagline ?? `Live architectural dossier for ${scan.repoName}`,
    repoPath: scan.repoPath,
    branch: scan.branch,
    headSha: scan.headSha,
    revision: nextRevision,
    createdAt: prev?.createdAt ?? now,
    updatedAt: now,
    synthesizedAt: now,
    synthesizer: 'static-git',
    lastVisitedRevision: prev?.lastVisitedRevision ?? 0,
    metrics: scan.metrics,
    state: {
      northStar: prev?.state.northStar ?? `Deliver a crisp, reliable, well-architected ${title}.`,
      executiveSummary:
        prev?.state.executiveSummary ??
        `${title} is currently on branch "${scan.branch}" (${scan.metrics.fileCount} files, ${scan.metrics.totalLoc.toLocaleString()} LOC). Latest change: ${scan.metrics.recentCommits[0]?.subject ?? 'initial scan'}.`,
      health: prev?.state.health ?? 'on-track',
      momentumNote: `${scan.metrics.recentCommits.length} recent commits · ${scan.metrics.dirtyFiles.length} uncommitted file(s) on ${scan.branch}`,
      now: nowItems,
      next: prev?.state.next ?? nextItems,
      blocked: prev?.state.blocked ?? [],
      decisions,
      openQuestions: prev?.state.openQuestions ?? [],
    },
    architecture: prev?.architecture ?? {
      overview: `Layered module structure across ${scan.topDirectories.slice(0, 4).map((d) => d.dir).join(', ')}.`,
      layers,
      nodes,
      edges,
      flows,
    },
    learning: {
      mentalModels,
      masteryChecks,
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
        summary: shifted[0] ?? 'Synced dossier',
        whatShifted: shifted,
      },
      ...(prev?.history ?? []).slice(0, 49),
    ],
  });
}

function buildSynthesisPrompt(scan: RepoScanResult, prev: BoardDossier | null): string {
  const existingContext = prev
    ? JSON.stringify({
        title: prev.title,
        northStar: prev.state.northStar,
        pinnedDecisions: prev.state.decisions.filter((d) => d.pinned),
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
    'EXISTING BOARD CONTEXT (preserve pinned decisions & open questions unless resolved):',
    existingContext,
    '',
    'GROUND-TRUTH REPOSITORY SCAN:',
    JSON.stringify(
      {
        repoName: scan.repoName,
        branch: scan.branch,
        headSha: scan.headSha,
        metrics: scan.metrics,
        topDirectories: scan.topDirectories,
        keyFiles: scan.keyFiles.slice(0, 24),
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
  timeoutMs = 180_000,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`${cmd} synthesis timed out after ${timeoutMs}ms`));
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
        reject(new Error(`${cmd} exited ${code}: ${stderr.slice(0, 400) || stdout.slice(0, 400)}`));
      }
    });
    child.stdin.end(stdinText, 'utf8');
  });
}

async function runCliSynthesis(bin: 'claude' | 'codex' | 'agy', prompt: string, cwd: string): Promise<string> {
  if (bin === 'claude') {
    return spawnWithStdin('claude', ['-p', '--output-format', 'text'], prompt, cwd);
  }
  if (bin === 'codex') {
    return spawnWithStdin('codex', ['exec', '--sandbox', 'read-only', '-'], prompt, cwd);
  }
  return spawnWithStdin('agy', ['-p'], prompt, cwd);
}

async function verifyRepoFiles(repoPath: string, files: string[]): Promise<string[]> {
  const valid: string[] = [];
  for (const rel of files) {
    const full = path.resolve(repoPath, rel);
    if (!full.startsWith(repoPath + path.sep)) continue;
    const exists = await fs.stat(full).then(() => true).catch(() => false);
    if (exists && !valid.includes(rel)) valid.push(rel);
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
  } = {},
): Promise<BoardDossier> {
  const scan = await scanRepository(repoPath);
  const slug = slugify(options.slug ?? scan.repoName);
  const prev = await store.getDossier(slug);
  const trigger = options.trigger ?? (prev ? 'manual' : 'init');
  const storageMode = options.storageMode ?? prev?.storageMode ?? 'zero-footprint';

  const clis = await detectInstalledClis(options.backend ?? 'auto');
  if (clis.length === 0) {
    const deterministic = buildDeterministicDossier(scan, slug, prev, trigger, storageMode);
    return store.saveDossier(deterministic);
  }

  const prompt = buildSynthesisPrompt(scan, prev);
  for (const cli of clis) {
    try {
      const raw = await runCliSynthesis(cli, prompt, scan.repoPath);
      const parsed = extractJsonObject(raw) as any;
      const now = new Date().toISOString();
      const nextRevision = (prev?.revision ?? 0) + 1;

      // Ground every node's files against actual disk paths
      const rawNodes: ArchNode[] = Array.isArray(parsed.architecture?.nodes) ? parsed.architecture.nodes : [];
      const groundedNodes: ArchNode[] = [];
      for (const n of rawNodes) {
        groundedNodes.push({
          ...n,
          files: await verifyRepoFiles(scan.repoPath, Array.isArray(n.files) ? n.files : []),
          keySymbols: Array.isArray(n.keySymbols) ? n.keySymbols.slice(0, 8) : [],
          decisionIds: Array.isArray(n.decisionIds) ? n.decisionIds : [],
        });
      }

      // Preserve human-pinned decisions
      const pinnedDecisions = (prev?.state.decisions ?? []).filter((d) => d.pinned);
      const llmDecisions: Decision[] = Array.isArray(parsed.decisions) ? parsed.decisions : [];
      const mergedDecisions = [
        ...pinnedDecisions,
        ...llmDecisions.filter((d) => !pinnedDecisions.some((p) => p.id === d.id || p.title.toLowerCase() === String(d.title).toLowerCase())),
      ];

      const whatShifted: string[] = Array.isArray(parsed.whatShifted) && parsed.whatShifted.length > 0
        ? parsed.whatShifted.map(String).slice(0, 6)
        : [`Synthesized revision ${nextRevision} via ${cli} (${scan.branch} @ ${scan.headSha.slice(0, 7)})`];

      const dossier = BoardDossierSchema.parse({
        schemaVersion: 2,
        storageMode,
        slug,
        title: String(parsed.title || prev?.title || scan.repoName),
        tagline: String(parsed.tagline || prev?.tagline || `Live project dossier for ${scan.repoName}`),
        repoPath: scan.repoPath,
        branch: scan.branch,
        headSha: scan.headSha,
        revision: nextRevision,
        createdAt: prev?.createdAt ?? now,
        updatedAt: now,
        synthesizedAt: now,
        synthesizer: cli,
        lastVisitedRevision: prev?.lastVisitedRevision ?? 0,
        metrics: scan.metrics,
        state: {
          northStar: String(parsed.northStar || ''),
          executiveSummary: String(parsed.executiveSummary || ''),
          health: parsed.health ?? 'on-track',
          momentumNote: String(parsed.momentumNote || `${scan.metrics.recentCommits.length} recent commits on ${scan.branch}`),
          now: Array.isArray(parsed.now) ? parsed.now : [],
          next: Array.isArray(parsed.next) ? parsed.next : [],
          blocked: Array.isArray(parsed.blocked) ? parsed.blocked : [],
          decisions: mergedDecisions,
          openQuestions: Array.isArray(parsed.openQuestions) ? parsed.openQuestions : (prev?.state.openQuestions ?? []),
        },
        architecture: {
          overview: String(parsed.architecture?.overview || ''),
          layers: Array.isArray(parsed.architecture?.layers) ? parsed.architecture.layers : [],
          nodes: groundedNodes,
          edges: Array.isArray(parsed.architecture?.edges) ? parsed.architecture.edges : [],
          flows: Array.isArray(parsed.architecture?.flows) ? parsed.architecture.flows : [],
        },
        learning: {
          mentalModels: Array.isArray(parsed.learning?.mentalModels) ? parsed.learning.mentalModels : [],
          masteryChecks: Array.isArray(parsed.learning?.masteryChecks) ? parsed.learning.masteryChecks : [],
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
      console.warn(`[v2 synthesizer] ${cli} failed, trying next backend:`, err instanceof Error ? err.message : String(err));
    }
  }

  const deterministic = buildDeterministicDossier(scan, slug, prev, trigger, storageMode);
  return store.saveDossier(deterministic);
}

/**
 * Answers a 2-way inline Q&A or Request Change annotation using local subscription CLI failover
 * (`claude` -> `codex` -> `agy`), grounded in the live dossier and repository.
 */
export async function answerAnnotationWithCli(
  dossier: BoardDossier,
  annotation: Annotation,
  backend: SynthesizerBackend = 'auto',
): Promise<{ answer: string; answeredBy: string }> {
  const clis = await detectInstalledClis(backend);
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
      const answer = (await runCliSynthesis(cli, prompt, dossier.repoPath)).trim();
      if (answer) return { answer: answer.slice(0, 3000), answeredBy: cli };
    } catch {
      // try next installed CLI
    }
  }

  return {
    answer:
      'No local CLI backend was available right now (quota or offline). This thread stays open in LIVE_CONTEXT.md so the next connected agent session can resolve it.',
    answeredBy: 'offline-fallback',
  };
}
