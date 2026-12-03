import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import {
  BoardDossierSchema,
  type Annotation,
  type AnnotationKind,
  type BoardDossier,
  type BoardSummary,
  type Decision,
  type HarnessId,
  type StorageMode,
} from './schema.js';
import { withFileLock } from './lock.js';
import type { PackUpdatePayload } from './pack.js';

export function resolveV2Home(override?: string): string {
  return path.resolve(
    override ?? process.env.CONTEXTDECK_HOME ?? process.env.CONTEXTDECK_V2_HOME ?? path.join(os.homedir(), '.contextdeck'),
  );
}

export function slugify(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64) || 'project';
}

export async function atomicWriteFile(filePath: string, content: string | Buffer, mode = 0o600): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.writeFile(tmp, content, { mode });
    await fs.rename(tmp, filePath);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

export function renderLiveContextMarkdown(dossier: BoardDossier): string {
  const acceptedDecisions = dossier.state.decisions.filter((d) => d.status === 'accepted').slice(0, 8);
  const openQuestions = dossier.state.openQuestions.slice(0, 5);
  const openAnnotations = dossier.annotations.filter((a) => a.status !== 'resolved').slice(0, 5);
  const lines: string[] = [
    `# ContextDeck Live Briefing — ${dossier.title}`,
    `> Board: \`${dossier.slug}\` | Branch: \`${dossier.branch}\` @ \`${dossier.headSha.slice(0, 7)}\` | Rev ${dossier.revision} | Updated ${dossier.updatedAt}`,
    '',
    `## North Star`,
    dossier.state.northStar,
    '',
    `## Current State (${dossier.state.health})`,
    dossier.state.executiveSummary,
    `Momentum: ${dossier.state.momentumNote}`,
    '',
    `## Active Architecture`,
    dossier.architecture.overview,
    ...dossier.architecture.nodes.map(
      (n) => `- **${n.label}** (${n.kind}): ${n.summary}${n.files.length ? ` [${n.files.slice(0, 3).join(', ')}]` : ''}`,
    ),
    '',
    `## Direction`,
    ...dossier.state.now.map((w) => `- [NOW] **${w.title}**: ${w.detail}`),
    ...dossier.state.next.map((w) => `- [NEXT] **${w.title}**: ${w.detail}`),
    ...dossier.state.blocked.map((w) => `- [BLOCKED] **${w.title}**: ${w.detail}`),
    '',
    `## Key Accepted Decisions`,
    ...acceptedDecisions.map((d) => `- **${d.title}**: ${d.choice} (Why: ${d.rationale})`),
  ];

  if (openQuestions.length > 0) {
    lines.push('', `## Open Questions`, ...openQuestions.map((q) => `- **${q.question}** (${q.context})`));
  }

  if (openAnnotations.length > 0) {
    lines.push(
      '',
      `## Open Inline Notes & Requests`,
      ...openAnnotations.map((a) => `- [${a.kind.toUpperCase()}] "${a.selectedText.slice(0, 80)}" -> ${a.comment}`),
    );
  }

  lines.push(
    '',
    `## Cross-Harness Sync`,
    `Read this briefing first. When you make an architectural choice or finish a milestone, record it via MCP (\`decision_record\` / \`session_checkpoint\`) or \`cdeck sync ${dossier.slug}\`.`,
  );

  return lines.join('\n') + '\n';
}

export interface ProjectBinding {
  repoPath: string;
  slug: string;
  storageMode?: StorageMode;
  attachedAt: string;
}

export class V2Store {
  readonly homeDir: string;
  readonly boardsDir: string;
  readonly bindingsPath: string;

  constructor(homeDir?: string) {
    this.homeDir = resolveV2Home(homeDir);
    this.boardsDir = path.join(this.homeDir, 'boards');
    this.bindingsPath = path.join(this.homeDir, 'bindings.json');
  }

  boardDir(slug: string): string {
    return path.join(this.boardsDir, slugify(slug));
  }

  private lockPath(name: string): string {
    return path.join(this.homeDir, '.locks', `${slugify(name)}.lock`);
  }

  dossierPath(slug: string): string {
    return path.join(this.boardDir(slug), 'dossier.json');
  }

  liveContextPath(slug: string): string {
    return path.join(this.boardDir(slug), 'LIVE_CONTEXT.md');
  }

  mediaDir(slug: string): string {
    return path.join(this.boardDir(slug), 'media');
  }

  async listBindings(): Promise<ProjectBinding[]> {
    try {
      const raw = await fs.readFile(this.bindingsPath, 'utf8');
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  async bindRepo(repoPath: string, slug: string, storageMode: StorageMode = 'zero-footprint'): Promise<ProjectBinding> {
    const canonical = await fs.realpath(path.resolve(repoPath));
    return withFileLock(this.lockPath('bindings'), async () => {
      const bindings = (await this.listBindings()).filter((b) => b.repoPath !== canonical);
      const entry: ProjectBinding = {
        repoPath: canonical,
        slug: slugify(slug),
        storageMode,
        attachedAt: new Date().toISOString(),
      };
      bindings.push(entry);
      await atomicWriteFile(this.bindingsPath, JSON.stringify(bindings, null, 2) + '\n');
      return entry;
    });
  }

  async unbindRepo(repoPath: string): Promise<boolean> {
    const canonical = await fs.realpath(path.resolve(repoPath)).catch(() => path.resolve(repoPath));
    return withFileLock(this.lockPath('bindings'), async () => {
      const bindings = await this.listBindings();
      const next = bindings.filter((b) => b.repoPath !== canonical);
      if (next.length === bindings.length) return false;
      await atomicWriteFile(this.bindingsPath, JSON.stringify(next, null, 2) + '\n');
      return true;
    });
  }

  async findSlugForPath(cwd: string): Promise<string | null> {
    const canonical = await fs.realpath(path.resolve(cwd)).catch(() => path.resolve(cwd));
    const bindings = await this.listBindings();
    const matches = bindings
      .filter((b) => canonical === b.repoPath || canonical.startsWith(b.repoPath + path.sep))
      .sort((a, b) => b.repoPath.length - a.repoPath.length);
    if (matches[0]) return matches[0].slug;

    // Also auto-discover git-committed in-repo `.contextdeck/dossier.json` walking upward
    let cursor = canonical;
    while (true) {
      const inRepoDossier = path.join(cursor, '.contextdeck', 'dossier.json');
      if (fsSync.existsSync(inRepoDossier)) {
        try {
          const parsed = BoardDossierSchema.parse(JSON.parse(fsSync.readFileSync(inRepoDossier, 'utf8')));
          return parsed.slug;
        } catch {
          // ignore invalid file
        }
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
    return null;
  }

  private async resolveInRepoDossierPath(slug: string): Promise<string | null> {
    const bindings = await this.listBindings();
    const binding = bindings.find((b) => b.slug === slugify(slug) && b.storageMode === 'in-repo');
    if (!binding) return null;
    return path.join(binding.repoPath, '.contextdeck', 'dossier.json');
  }

  async getDossier(slug: string): Promise<BoardDossier | null> {
    const inRepo = await this.resolveInRepoDossierPath(slug);
    if (inRepo && fsSync.existsSync(inRepo)) {
      try {
        return BoardDossierSchema.parse(JSON.parse(await fs.readFile(inRepo, 'utf8')));
      } catch {
        // fall through to home store
      }
    }
    try {
      const raw = await fs.readFile(this.dossierPath(slug), 'utf8');
      return BoardDossierSchema.parse(JSON.parse(raw));
    } catch {
      return null;
    }
  }

  private async writeDossierUnlocked(dossier: BoardDossier): Promise<BoardDossier> {
    const validated = BoardDossierSchema.parse(dossier);
    const liveMd = renderLiveContextMarkdown(validated);
    await atomicWriteFile(this.dossierPath(validated.slug), JSON.stringify(validated, null, 2) + '\n');
    await atomicWriteFile(this.liveContextPath(validated.slug), liveMd);

    // Dual storage: if team opted into `--in-repo`, mirror durable dossier & LIVE_CONTEXT into `<repo>/.contextdeck/`
    if (validated.storageMode === 'in-repo' && fsSync.existsSync(validated.repoPath)) {
      const repoDeck = path.join(validated.repoPath, '.contextdeck');
      await atomicWriteFile(path.join(repoDeck, 'dossier.json'), JSON.stringify(validated, null, 2) + '\n', 0o644);
      await atomicWriteFile(path.join(repoDeck, 'LIVE_CONTEXT.md'), liveMd, 0o644);
    }

    if (fsSync.existsSync(validated.repoPath)) {
      await this.bindRepo(validated.repoPath, validated.slug, validated.storageMode);
    }
    return validated;
  }

  async saveDossier(dossier: BoardDossier): Promise<BoardDossier> {
    return withFileLock(this.lockPath(`board-${dossier.slug}`), () => this.writeDossierUnlocked(dossier));
  }

  private async mutateDossier(slug: string, fn: (current: BoardDossier) => BoardDossier): Promise<BoardDossier> {
    return withFileLock(this.lockPath(`board-${slug}`), async () => {
      const current = await this.getDossier(slug);
      if (!current) throw new Error(`Board "${slug}" not found.`);
      const next = fn(current);
      return this.writeDossierUnlocked(next);
    });
  }

  async listBoards(): Promise<BoardSummary[]> {
    let entries: string[] = [];
    try {
      entries = await fs.readdir(this.boardsDir);
    } catch {
      return [];
    }
    const summaries: BoardSummary[] = [];
    for (const dir of entries) {
      const dossier = await this.getDossier(dir);
      if (!dossier) continue;
      summaries.push({
        slug: dossier.slug,
        title: dossier.title,
        tagline: dossier.tagline,
        repoPath: dossier.repoPath,
        storageMode: dossier.storageMode,
        branch: dossier.branch,
        headSha: dossier.headSha,
        revision: dossier.revision,
        health: dossier.state.health,
        updatedAt: dossier.updatedAt,
        synthesizedAt: dossier.synthesizedAt,
        hasVideo: dossier.learning.explainerVideo?.status === 'ready',
        unseenChanges: Math.max(0, dossier.revision - (dossier.lastVisitedRevision ?? 0)),
        behindSessions: dossier.sessions.filter((s) => s.status === 'behind' || s.seenRevision < dossier.revision).length,
        openAnnotations: dossier.annotations.filter((a) => a.status !== 'resolved').length,
        ...(dossier.lastSyncError ? { lastSyncError: dossier.lastSyncError } : {}),
      });
    }
    return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async recordDecision(
    slug: string,
    input: {
      title: string;
      choice: string;
      rationale: string;
      tradeoff?: string;
      source?: HarnessId;
      linkedNodeIds?: string[];
      resolvesQuestionId?: string;
    },
  ): Promise<BoardDossier> {
    return this.mutateDossier(slug, (dossier) => {
      const now = new Date().toISOString();
      const id = `dec_${crypto.randomBytes(4).toString('hex')}`;
      const decision: Decision = {
        id,
        title: input.title.trim(),
        status: 'accepted',
        choice: input.choice.trim(),
        rationale: input.rationale.trim(),
        tradeoff: (input.tradeoff ?? 'Accepted trade-off recorded directly from board review.').trim(),
        linkedNodeIds: input.linkedNodeIds ?? [],
        source: input.source ?? 'human',
        recordedAt: now,
        pinned: true,
      };
      const nextRev = dossier.revision + 1;
      const nextQuestions = input.resolvesQuestionId
        ? dossier.state.openQuestions.filter((q) => q.id !== input.resolvesQuestionId)
        : dossier.state.openQuestions;

      return {
        ...dossier,
        revision: nextRev,
        updatedAt: now,
        state: {
          ...dossier.state,
          decisions: [decision, ...dossier.state.decisions],
          openQuestions: nextQuestions,
        },
        history: [
          {
            revision: nextRev,
            timestamp: now,
            trigger: input.source === 'human' ? 'manual' : 'mcp',
            headSha: dossier.headSha,
            summary: `Recorded decision: ${decision.title}`,
            whatShifted: [`Accepted "${decision.title}" (${decision.choice})`],
          },
          ...dossier.history.slice(0, 49),
        ],
      };
    });
  }

  async recordQuestion(
    slug: string,
    input: { question: string; context?: string; options?: string[]; askedBy?: HarnessId },
  ): Promise<BoardDossier> {
    return this.mutateDossier(slug, (dossier) => {
      const now = new Date().toISOString();
      const nextRev = dossier.revision + 1;
      return {
        ...dossier,
        revision: nextRev,
        updatedAt: now,
        state: {
          ...dossier.state,
          openQuestions: [
            {
              id: `q_${crypto.randomBytes(4).toString('hex')}`,
              question: input.question.trim(),
              context: (input.context ?? 'Captured from executive review.').trim(),
              options: input.options ?? [],
              linkedNodeIds: [],
              askedBy: input.askedBy ?? 'human',
              askedAt: now,
            },
            ...dossier.state.openQuestions,
          ],
        },
        history: [
          {
            revision: nextRev,
            timestamp: now,
            trigger: 'manual',
            headSha: dossier.headSha,
            summary: `Captured open question: ${input.question.trim()}`,
            whatShifted: [`Open call added: ${input.question.trim()}`],
          },
          ...dossier.history.slice(0, 49),
        ],
      };
    });
  }

  async applyPackUpdate(slug: string, payload: PackUpdatePayload): Promise<BoardDossier> {
    return this.mutateDossier(slug, (dossier) => {
      const now = new Date().toISOString();
      const nextRev = dossier.revision + 1;
      const source: HarnessId = payload.harness ?? 'git';
      const shifted: string[] = [];
      const replaceLists = payload.listMode === 'replace';

      const mergeWorkList = <T extends { id: string; title: string }>(
        existing: T[],
        incoming: T[] | undefined,
        removeIds: string[] | undefined,
      ): T[] => {
        const removeSet = new Set((removeIds ?? []).map((s) => s.trim().toLowerCase()));
        let base = existing.filter(
          (item) => !removeSet.has(item.id.toLowerCase()) && !removeSet.has(item.title.trim().toLowerCase()),
        );
        if (!incoming) return base;
        if (replaceLists) return incoming;
        const result = [...base];
        for (const item of incoming) {
          const idx = result.findIndex(
            (e) => e.id === item.id || e.title.trim().toLowerCase() === item.title.trim().toLowerCase(),
          );
          if (idx >= 0) result[idx] = { ...result[idx], ...item };
          else result.unshift(item);
        }
        return result;
      };

      const existingDecisionKeys = new Set(dossier.state.decisions.map((d) => d.title.trim().toLowerCase()));
      const addedDecisions: Decision[] = (payload.decisions ?? [])
        .filter((d) => !existingDecisionKeys.has(d.title.trim().toLowerCase()))
        .map((d) => ({
          id: `dec_${crypto.randomBytes(4).toString('hex')}`,
          title: d.title.trim(),
          status: d.status,
          choice: (d.choice ?? d.title).trim(),
          rationale: d.rationale.trim(),
          tradeoff: d.tradeoff.trim(),
          linkedNodeIds: d.linkedNodeIds,
          source,
          recordedAt: now,
          pinned: true,
        }));
      if (addedDecisions.length > 0) {
        shifted.push(`Applied ${addedDecisions.length} decision(s) via Context Pack`);
      }

      const existingQKeys = new Set(dossier.state.openQuestions.map((q) => q.question.trim().toLowerCase()));
      const addedQuestions = (payload.openQuestions ?? [])
        .filter((q) => !existingQKeys.has(q.question.trim().toLowerCase()))
        .map((q) => ({
          id: `q_${crypto.randomBytes(4).toString('hex')}`,
          question: q.question.trim(),
          context: q.context.trim(),
          options: q.options,
          linkedNodeIds: [],
          askedBy: source,
          askedAt: now,
        }));
      if (addedQuestions.length > 0) {
        shifted.push(`Added ${addedQuestions.length} open question(s) via Context Pack`);
      }

      const incomingNow = payload.now?.map((w, i) => ({
        id: w.id ?? `now_pack_${i}_${crypto.randomBytes(2).toString('hex')}`,
        title: w.title,
        detail: w.detail,
        files: w.files,
        branch: w.branch ?? dossier.branch,
        harness: source,
      }));
      const incomingNext = payload.next?.map((w, i) => ({
        id: w.id ?? `next_pack_${i}_${crypto.randomBytes(2).toString('hex')}`,
        title: w.title,
        detail: w.detail,
        files: w.files,
        priority: w.priority,
      }));
      const incomingBlocked = payload.blocked?.map((w, i) => ({
        id: w.id ?? `blk_pack_${i}_${crypto.randomBytes(2).toString('hex')}`,
        title: w.title,
        detail: w.detail,
        files: w.files,
      }));

      const nextSessions = payload.session
        ? [
            {
              id: payload.session.sessionId ?? `${payload.session.harness ?? source}_${crypto.randomBytes(4).toString('hex')}`,
              harness: payload.session.harness ?? source,
              label: payload.session.label,
              branch: dossier.branch,
              summary: payload.session.summary,
              filesTouched: payload.session.filesTouched,
              decisionsAdded: addedDecisions.map((d) => d.id),
              startedAt: now,
              lastActiveAt: now,
              seenRevision: nextRev,
              status: payload.session.status,
            },
            ...dossier.sessions.filter((s) => s.id !== payload.session?.sessionId),
          ].slice(0, 30)
        : dossier.sessions;

      if (payload.executiveSummary) shifted.push('Updated executive summary via Context Pack');
      if (payload.now?.length) shifted.push(`${replaceLists ? 'Replaced' : 'Merged'} ${payload.now.length} active workstream(s)`);
      if (payload.next?.length) shifted.push(`${replaceLists ? 'Replaced' : 'Merged'} ${payload.next.length} milestone(s)`);
      if (payload.blocked?.length) shifted.push(`${replaceLists ? 'Replaced' : 'Merged'} ${payload.blocked.length} blocker(s)`);
      if (shifted.length === 0) shifted.push(payload.summary ?? 'Applied Context Pack update');

      return {
        ...dossier,
        revision: nextRev,
        updatedAt: now,
        state: {
          ...dossier.state,
          northStar: payload.northStar ?? dossier.state.northStar,
          executiveSummary: payload.executiveSummary ?? dossier.state.executiveSummary,
          health: payload.health ?? dossier.state.health,
          momentumNote: payload.momentumNote ?? dossier.state.momentumNote,
          now: mergeWorkList(dossier.state.now, incomingNow, payload.removeNowIds),
          next: mergeWorkList(dossier.state.next, incomingNext, payload.removeNextIds),
          blocked: mergeWorkList(dossier.state.blocked, incomingBlocked, payload.removeBlockedIds),
          decisions: [...addedDecisions, ...dossier.state.decisions],
          openQuestions: [...addedQuestions, ...dossier.state.openQuestions],
        },
        sessions: nextSessions,
        history: [
          {
            revision: nextRev,
            timestamp: now,
            trigger: 'pack',
            headSha: dossier.headSha,
            summary: payload.summary ?? shifted[0]!,
            whatShifted: shifted,
          },
          ...dossier.history.slice(0, 49),
        ],
      };
    });
  }

  async addAnnotation(
    slug: string,
    input: {
      kind: AnnotationKind;
      page?: 'state' | 'learn';
      targetLabel?: string;
      selectedText: string;
      comment: string;
    },
  ): Promise<{ dossier: BoardDossier; annotation: Annotation }> {
    let created!: Annotation;
    const dossier = await this.mutateDossier(slug, (current) => {
      const now = new Date().toISOString();
      created = {
        id: `ann_${crypto.randomBytes(4).toString('hex')}`,
        kind: input.kind,
        page: input.page ?? 'state',
        targetLabel: input.targetLabel ?? 'Dossier',
        selectedText: input.selectedText.trim().slice(0, 400),
        comment: input.comment.trim(),
        status: input.kind === 'note' ? 'open' : 'open',
        createdAt: now,
        updatedAt: now,
      };
      return {
        ...current,
        updatedAt: now,
        annotations: [created, ...current.annotations].slice(0, 100),
      };
    });
    return { dossier, annotation: created };
  }

  async updateAnnotation(
    slug: string,
    annotationId: string,
    patch: Partial<Pick<Annotation, 'status' | 'answer' | 'answeredBy'>>,
  ): Promise<BoardDossier> {
    return this.mutateDossier(slug, (current) => {
      const now = new Date().toISOString();
      return {
        ...current,
        updatedAt: now,
        annotations: current.annotations.map((a) =>
          a.id === annotationId ? { ...a, ...patch, updatedAt: now } : a,
        ),
      };
    });
  }

  async checkpointSession(
    slug: string,
    input: {
      sessionId?: string;
      harness: HarnessId;
      label: string;
      branch?: string;
      summary: string;
      filesTouched?: string[];
      status?: 'active' | 'synced' | 'behind' | 'ended';
    },
  ): Promise<BoardDossier> {
    return this.mutateDossier(slug, (dossier) => {
      const now = new Date().toISOString();
      const id = input.sessionId ?? `${input.harness}_${crypto.randomBytes(4).toString('hex')}`;
      const existing = dossier.sessions.find((s) => s.id === id);
      const nextSession = {
        id,
        harness: input.harness,
        label: input.label,
        branch: input.branch ?? dossier.branch,
        summary: input.summary,
        filesTouched: input.filesTouched ?? existing?.filesTouched ?? [],
        decisionsAdded: existing?.decisionsAdded ?? [],
        startedAt: existing?.startedAt ?? now,
        lastActiveAt: now,
        seenRevision: dossier.revision,
        status: input.status ?? 'synced',
      } as const;
      const otherSessions = dossier.sessions.filter((s) => s.id !== id);
      return {
        ...dossier,
        updatedAt: now,
        sessions: [nextSession, ...otherSessions].slice(0, 30),
      };
    });
  }

  async markMasteryAnswer(slug: string, checkId: string, selectedIndex: number): Promise<BoardDossier> {
    return this.mutateDossier(slug, (dossier) => {
      const check = dossier.learning.masteryChecks.find((c) => c.id === checkId);
      if (!check) throw new Error(`Mastery check "${checkId}" not found.`);
      const prev = dossier.learning.masteryProgress[checkId];
      const isCorrect = selectedIndex === check.correctIndex;
      return {
        ...dossier,
        learning: {
          ...dossier.learning,
          masteryProgress: {
            ...dossier.learning.masteryProgress,
            [checkId]: {
              status: isCorrect ? 'nailed' : 'revisit',
              attempts: (prev?.attempts ?? 0) + 1,
              lastSelectedIndex: selectedIndex,
              lastReviewedAt: new Date().toISOString(),
            },
          },
        },
      };
    });
  }

  async markVisited(slug: string): Promise<BoardDossier> {
    return this.mutateDossier(slug, (dossier) => ({
      ...dossier,
      lastVisitedRevision: dossier.revision,
    }));
  }
}
