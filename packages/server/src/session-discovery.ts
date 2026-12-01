import fs from 'node:fs/promises';
import { existsSync, type Dirent } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  discoverCaptureSessions,
  ValidationError,
  canonicalizePath,
  isPathInside,
  isValidNativeSessionId,
  parseSessionExternalRef,
  resolveTrustedProjectRoot,
  sameSessionExternalRef,
  type ContextDeckStore,
  type Session,
} from '@contextdeck/core';

export interface DiscoveredLocalSession {
  externalRef: string;
  harness: 'antigravity' | 'claude-code' | 'codex' | 'cursor' | 'grok';
  title: string;
  summary: string;
  model?: string;
  workspacePath?: string;
  branchReason?: string;
  isInternalSubrun: boolean;
  messageCount: number;
  lastActiveAt: string;
  createdAt: string;
  linkedSessionId?: string | null;
}

export interface DiscoveryRoots {
  antigravityDir?: string;
  claudeDir?: string;
  codexDir?: string;
}

const MAX_PREFIX_BYTES = 128 * 1024; // 128 KB bounded prefix read (P2 #19)
const MAX_PREFIX_LINES = 120;
const MAX_RESULTS_PER_HARNESS = 30;
const MAX_CANDIDATES_PER_HARNESS = 600; // Bound total files scanned per harness on 0-match projects (Round 7 P2)
const MAX_STAT_CANDIDATES_PER_HARNESS = 1_500; // Bound filesystem stat() calls before sorting (P2 #19)
const MAX_CODEX_FALLBACK_VERIFY = 500; // Bound fallback scan when verifying an absent Codex UUID (Round 7 P2)

// Count every directory entry, including irrelevant files and empty subdirectories.
// readdir() would allocate the entire history before any candidate cap could apply.
const MAX_ENUMERATED_ENTRIES = 6_000;
async function boundedEntries(dir: string, budget: { remaining: number }): Promise<Dirent[]> {
  const entries: Dirent[] = [];
  if (budget.remaining <= 0) return entries;
  const handle = await fs.opendir(dir).catch(() => null);
  if (!handle) return entries;
  try {
    while (budget.remaining > 0) {
      const entry = await handle.read();
      if (!entry) break;
      budget.remaining -= 1;
      entries.push(entry);
    }
  } finally {
    await handle.close();
  }
  return entries;
}

function resolveDiscoveryDirs(options?: {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  roots?: DiscoveryRoots;
}): { antigravityDir: string; claudeDir: string; codexDir: string } {
  const effectiveEnv = options?.env ?? (options?.homeDir ? {} : process.env);
  const baseHome = options?.homeDir ?? effectiveEnv.HOME ?? os.homedir();
  const codexHome = effectiveEnv.CODEX_HOME?.trim() || path.join(baseHome, '.codex');
  const claudeHome = effectiveEnv.CLAUDE_CONFIG_DIR?.trim() || path.join(baseHome, '.claude');
  return {
    antigravityDir:
      options?.roots?.antigravityDir ?? path.join(baseHome, '.gemini', 'antigravity-cli', 'brain'),
    claudeDir: options?.roots?.claudeDir ?? path.join(claudeHome, 'projects'),
    codexDir: options?.roots?.codexDir ?? path.join(codexHome, 'sessions'),
  };
}

/**
 * Read a strictly byte- and line-bounded prefix from a transcript file without loading the entire file (P2 #19).
 */
async function readBoundedLines(
  filePath: string,
  maxBytes = MAX_PREFIX_BYTES,
  maxLines = MAX_PREFIX_LINES,
): Promise<string[]> {
  let fh: fs.FileHandle | null = null;
  try {
    fh = await fs.open(filePath, 'r');
    const stat = await fh.stat();
    const toRead = Math.min(stat.size, maxBytes);
    if (toRead <= 0) return [];
    const buf = Buffer.allocUnsafe(toRead);
    const { bytesRead } = await fh.read(buf, 0, toRead, 0);
    const text = buf.subarray(0, bytesRead).toString('utf8');
    const rawLines = text.split('\n');
    // If truncated mid-line, drop the trailing incomplete line
    if (stat.size > toRead && rawLines.length > 1) {
      rawLines.pop();
    }
    const out: string[] = [];
    for (const line of rawLines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      out.push(trimmed);
      if (out.length >= maxLines) break;
    }
    return out;
  } finally {
    await fh?.close().catch(() => {});
  }
}

function cleanUserPrompt(raw: string): string {
  const userReq = raw.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
  const body = (userReq ? userReq[1] : raw)
    .replace(/<[^>]+>[\s\S]*?<\/[^>]+>/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return body;
}

function summarizeTitle(prompt: string, fallback: string): string {
  const clean = prompt.replace(/^\/btw\s*/i, '').trim();
  if (!clean) return fallback;
  const firstSentence = clean.split(/(?<=[.!?])\s+/)[0] || clean;
  if (firstSentence.length <= 72) return firstSentence;
  return `${firstSentence.slice(0, 69).trimEnd()}...`;
}

function isTrivialNoise(prompt: string): boolean {
  const norm = prompt.toLowerCase().replace(/[^a-z0-9\s]/g, '').trim();
  return norm.length < 6 || ['ping', 'testing', 'test', 'hello', 'hi'].includes(norm);
}

function extractWorkspaceFromObject(obj: Record<string, unknown>): string | undefined {
  for (const key of ['cwd', 'workspacePath', 'workspace_path', 'working_directory', 'workspace']) {
    const val = obj[key];
    if (typeof val === 'string' && path.isAbsolute(val)) {
      return val;
    }
  }
  if (obj.payload && typeof obj.payload === 'object' && !Array.isArray(obj.payload)) {
    const nested = extractWorkspaceFromObject(obj.payload as Record<string, unknown>);
    if (nested) return nested;
  }
  if (obj.metadata && typeof obj.metadata === 'object' && !Array.isArray(obj.metadata)) {
    const nested = extractWorkspaceFromObject(obj.metadata as Record<string, unknown>);
    if (nested) return nested;
  }
  return undefined;
}

/**
 * Check whether a session's workspace/cwd belongs to `canonicalProjectRoot`, WITHOUT
 * crossing into an independent nested project (P1 #6).
 * Walks from `canonicalWs` up to (but excluding) `canonicalProjectRoot` and rejects any
 * path containing an inner `.git` or `.contextdeck` boundary.
 */
async function matchesProjectRoot(
  workspacePath: string | undefined,
  canonicalProjectRoot: string,
): Promise<boolean> {
  if (!workspacePath || !path.isAbsolute(workspacePath)) return false;
  try {
    const canonicalWs = await canonicalizePath(workspacePath);
    if (!isPathInside(canonicalProjectRoot, canonicalWs, true)) {
      return false;
    }
    let cur = canonicalWs;
    while (cur !== canonicalProjectRoot) {
      const hasInnerGit = await fs
        .lstat(path.join(cur, '.git'))
        .then(() => true)
        .catch(() => false);
      const hasInnerDeck = await fs
        .lstat(path.join(cur, '.contextdeck'))
        .then(() => true)
        .catch(() => false);
      const hasInnerPointer = await fs.lstat(path.join(cur, '.contextdeck.yaml'))
        .then(() => true).catch(() => false);
      if (hasInnerGit || hasInnerDeck || hasInnerPointer) {
        return false;
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    return true;
  } catch {
    return false;
  }
}

async function discoverAntigravitySessions(
  brainDir: string,
  canonicalProjectRoot: string | null,
): Promise<DiscoveredLocalSession[]> {
  if (!existsSync(brainDir)) return [];

  const entries = await boundedEntries(brainDir, { remaining: MAX_ENUMERATED_ENTRIES });
  const candidates: Array<{ convId: string; transcriptPath: string; mtimeMs: number; birthtimeIso: string; mtimeIso: string }> = [];

  for (const entry of entries) {
    if (candidates.length >= MAX_STAT_CANDIDATES_PER_HARNESS) break;
    if (!entry.isDirectory()) continue;
    const convId = entry.name;
    if (!isValidNativeSessionId('antigravity', convId)) continue;
    const transcriptPath = path.join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
    try {
      const stat = await fs.stat(transcriptPath);
      if (!stat.isFile()) continue;
      candidates.push({
        convId,
        transcriptPath,
        mtimeMs: stat.mtimeMs,
        birthtimeIso: stat.birthtime.toISOString(),
        mtimeIso: stat.mtime.toISOString(),
      });
    } catch {
      // skip
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const results: DiscoveredLocalSession[] = [];

  for (const cand of candidates.slice(0, MAX_CANDIDATES_PER_HARNESS)) {
    if (results.length >= MAX_RESULTS_PER_HARNESS) break;
    try {
      const lines = await readBoundedLines(cand.transcriptPath, MAX_PREFIX_BYTES, MAX_PREFIX_LINES);
      if (lines.length === 0) continue;

      let firstPrompt = '';
      let createdAt = cand.birthtimeIso;
      let model: string | undefined;
      // Round 2 P1 #6: Only capture workspace metadata at or before firstPrompt (never from later turns).
      let latestWorkspaceBeforePrompt: string | undefined;
      let firstPromptWorkspace: string | undefined;
      let userTurns = 0;
      let hasBtw = false;
      let isInternalSubrun = false;

      for (const line of lines) {
        try {
          const obj = JSON.parse(line) as Record<string, unknown>;
          const objWorkspace = !firstPrompt ? extractWorkspaceFromObject(obj) : undefined;
          if (!firstPrompt && objWorkspace) {
            latestWorkspaceBeforePrompt = objWorkspace;
          }
          if (obj.type === 'USER_INPUT' && typeof obj.content === 'string') {
            userTurns += 1;
            const cleaned = cleanUserPrompt(obj.content);
            if (!firstPrompt) {
              firstPrompt = cleaned;
              firstPromptWorkspace = objWorkspace ?? latestWorkspaceBeforePrompt;
              if (typeof obj.created_at === 'string') createdAt = obj.created_at;
              if (
                cleaned.startsWith('You are answering a quick inline Q&A') ||
                cleaned.startsWith('You are handling a 2-way Change Request') ||
                cleaned.startsWith('You are ContextDeck Auto-Backfill')
              ) {
                isInternalSubrun = true;
              }
            }
            if (/^\/btw\b/i.test(cleaned)) hasBtw = true;
          } else if (obj.type === 'PLANNER_RESPONSE' && typeof obj.model === 'string' && !model) {
            model = obj.model;
          }
        } catch {
          // ignore malformed line
        }
      }

      if (!firstPrompt || isTrivialNoise(firstPrompt)) continue;
      if (canonicalProjectRoot && !(await matchesProjectRoot(firstPromptWorkspace, canonicalProjectRoot))) {
        continue;
      }

      const branchReason = isInternalSubrun
        ? 'ContextDeck auto-run'
        : hasBtw
          ? '/btw branch'
          : undefined;

      let title = summarizeTitle(firstPrompt, `Antigravity (${cand.convId.slice(0, 8)})`);
      if (isInternalSubrun) {
        const qMatch = firstPrompt.match(/##\s*(?:User Question|Requested Change|Backfill Task)\s+([^\n]+)/i);
        if (qMatch?.[1]) {
          title = `Q&A: ${summarizeTitle(qMatch[1], title)}`;
        }
      }

      results.push({
        externalRef: cand.convId,
        harness: 'antigravity',
        title,
        summary: firstPrompt.slice(0, 220),
        model,
        workspacePath: firstPromptWorkspace,
        branchReason,
        isInternalSubrun,
        messageCount: userTurns,
        lastActiveAt: cand.mtimeIso,
        createdAt,
      });
    } catch {
      // skip unreadable transcript
    }
  }

  return results;
}

function claudeProjectDirPriority(dirName: string, canonicalProjectRoot: string | null): number {
  if (!canonicalProjectRoot) return 1;
  const normA = canonicalProjectRoot.replace(/[^A-Za-z0-9]/g, '-');
  const normB = canonicalProjectRoot.replace(/[\\/]/g, '-');
  if (dirName === normA || dirName === normB) return 0;
  if (dirName.startsWith(`${normA}-`) || dirName.startsWith(`${normB}-`)) return 0;
  return 1;
}

async function discoverClaudeSessions(
  projectsDir: string,
  canonicalProjectRoot: string | null,
): Promise<DiscoveredLocalSession[]> {
  if (!existsSync(projectsDir)) return [];

  const budget = { remaining: MAX_ENUMERATED_ENTRIES };
  const dirs = (await boundedEntries(projectsDir, budget))
    .filter((d) => d.isDirectory())
    .sort(
      (a, b) =>
        claudeProjectDirPriority(a.name, canonicalProjectRoot) -
        claudeProjectDirPriority(b.name, canonicalProjectRoot),
    );

  // Round 2 P2 #3: Prioritize directories matching the selected project root before global candidates
  // so newer unrelated projects never hide the selected project's sessions.
  const prioritizedCandidates: Array<{
    sessionId: string;
    filePath: string;
    mtimeMs: number;
    birthtimeIso: string;
    mtimeIso: string;
  }> = [];
  const otherCandidates: typeof prioritizedCandidates = [];

  for (const dir of dirs) {
    const isPriority = claudeProjectDirPriority(dir.name, canonicalProjectRoot) === 0;
    if (!isPriority && prioritizedCandidates.length + otherCandidates.length >= MAX_STAT_CANDIDATES_PER_HARNESS) {
      break;
    }
    const bucket = isPriority ? prioritizedCandidates : otherCandidates;
    const fullDir = path.join(projectsDir, dir.name);
    const files = await boundedEntries(fullDir, budget);

    for (const f of files) {
      if (
        (!isPriority && prioritizedCandidates.length + otherCandidates.length >= MAX_STAT_CANDIDATES_PER_HARNESS) ||
        (isPriority && prioritizedCandidates.length >= MAX_STAT_CANDIDATES_PER_HARNESS)
      ) {
        break;
      }
      if (!f.isFile() || !f.name.endsWith('.jsonl')) continue;
      const sessionId = f.name.replace(/\.jsonl$/, '');
      if (!isValidNativeSessionId('claude-code', sessionId)) continue;
      const filePath = path.join(fullDir, f.name);
      try {
        const stat = await fs.stat(filePath);
        bucket.push({
          sessionId,
          filePath,
          mtimeMs: stat.mtimeMs,
          birthtimeIso: stat.birthtime.toISOString(),
          mtimeIso: stat.mtime.toISOString(),
        });
      } catch {
        // skip
      }
    }
  }

  prioritizedCandidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  otherCandidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const orderedCandidates = [...prioritizedCandidates, ...otherCandidates].slice(
    0,
    MAX_CANDIDATES_PER_HARNESS,
  );
  const results: DiscoveredLocalSession[] = [];

  for (const cand of orderedCandidates) {
    if (results.length >= MAX_RESULTS_PER_HARNESS) break;
    try {
      const lines = await readBoundedLines(cand.filePath, MAX_PREFIX_BYTES, MAX_PREFIX_LINES);
      let firstPrompt = '';
      let createdAt = cand.birthtimeIso;
      // P1 #4: Only capture verified JSONL cwd at or before firstPrompt (never overwrite with later cwd changes,
      // and never rely on lossy hyphen-to-slash directory name decoding).
      let firstPromptCwd: string | undefined;
      let latestCwdBeforePrompt: string | undefined;
      let userTurns = 0;

      for (const line of lines) {
        try {
          const obj = JSON.parse(line) as Record<string, unknown>;
          if (!firstPrompt && typeof obj.cwd === 'string' && path.isAbsolute(obj.cwd)) {
            latestCwdBeforePrompt = obj.cwd;
          }
          if (obj.type === 'user' && obj.message && typeof obj.message === 'object') {
            const msg = obj.message as Record<string, unknown>;
            const content =
              typeof msg.content === 'string'
                ? msg.content
                : Array.isArray(msg.content)
                  ? msg.content
                      .map((b) => (typeof b === 'object' && b && 'text' in b ? String((b as { text: unknown }).text) : ''))
                      .join(' ')
                  : '';
            const cleaned = cleanUserPrompt(content);
            if (!cleaned || cleaned.startsWith('/') || isTrivialNoise(cleaned)) continue;
            userTurns += 1;
            if (!firstPrompt) {
              firstPrompt = cleaned;
              firstPromptCwd =
                typeof obj.cwd === 'string' && path.isAbsolute(obj.cwd)
                  ? obj.cwd
                  : latestCwdBeforePrompt;
              if (typeof obj.timestamp === 'string') createdAt = obj.timestamp;
            }
          }
        } catch {
          // ignore line
        }
      }

      if (!firstPrompt) continue;
      if (canonicalProjectRoot && !(await matchesProjectRoot(firstPromptCwd, canonicalProjectRoot))) {
        continue;
      }

      results.push({
        externalRef: cand.sessionId,
        harness: 'claude-code',
        title: summarizeTitle(firstPrompt, `Claude Code (${cand.sessionId.slice(0, 8)})`),
        summary: firstPrompt.slice(0, 220),
        workspacePath: firstPromptCwd,
        isInternalSubrun: firstPrompt.startsWith('You are answering a quick inline Q&A'),
        messageCount: userTurns,
        lastActiveAt: cand.mtimeIso,
        createdAt,
      });
    } catch {
      // skip
    }
  }

  return results;
}

async function discoverCodexSessions(
  sessionsDir: string,
  canonicalProjectRoot: string | null,
): Promise<DiscoveredLocalSession[]> {
  if (!existsSync(sessionsDir)) return [];

  const candidates: Array<{
    filePath: string;
    fallbackRef: string;
    mtimeMs: number;
    birthtimeIso: string;
    mtimeIso: string;
  }> = [];

  const budget = { remaining: MAX_ENUMERATED_ENTRIES };
  async function walk(dir: string, depth = 0): Promise<void> {
    if (budget.remaining <= 0 || depth > 4 || candidates.length >= MAX_STAT_CANDIDATES_PER_HARNESS) return;
    const entries = (await boundedEntries(dir, budget)).sort((a, b) =>
      b.name.localeCompare(a.name),
    );
    for (const entry of entries) {
      if (candidates.length >= MAX_STAT_CANDIDATES_PER_HARNESS) return;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        try {
          const stat = await fs.stat(full);
          candidates.push({
            filePath: full,
            fallbackRef: entry.name.replace(/\.jsonl$/, ''),
            mtimeMs: stat.mtimeMs,
            birthtimeIso: stat.birthtime.toISOString(),
            mtimeIso: stat.mtime.toISOString(),
          });
        } catch {
          // ignore
        }
      }
    }
  }

  await walk(sessionsDir);
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const results: DiscoveredLocalSession[] = [];
  for (const cand of candidates.slice(0, MAX_CANDIDATES_PER_HARNESS)) {
    if (results.length >= MAX_RESULTS_PER_HARNESS) break;
    try {
      const lines = await readBoundedLines(cand.filePath, MAX_PREFIX_BYTES, 60);
      let externalRef = cand.fallbackRef;
      let cwd: string | undefined;
      let firstPrompt = '';
      let createdAt = cand.birthtimeIso;

      for (const line of lines) {
        try {
          const obj = JSON.parse(line) as Record<string, unknown>;
          if (obj.type === 'session_meta' && obj.payload && typeof obj.payload === 'object') {
            const p = obj.payload as Record<string, unknown>;
            if (typeof p.id === 'string') externalRef = p.id;
            if (typeof p.cwd === 'string' && path.isAbsolute(p.cwd) && !cwd) cwd = p.cwd;
            if (typeof p.timestamp === 'string') createdAt = p.timestamp;
          }
          if (obj.type === 'event_msg' && obj.payload && typeof obj.payload === 'object') {
            const p = obj.payload as Record<string, unknown>;
            if (p.type === 'user_message' && typeof p.message === 'string' && !firstPrompt) {
              firstPrompt = cleanUserPrompt(p.message);
            }
          }
        } catch {
          // ignore
        }
      }

      if (!firstPrompt || isTrivialNoise(firstPrompt)) continue;
      if (!isValidNativeSessionId('codex', externalRef)) continue;
      if (canonicalProjectRoot && !(await matchesProjectRoot(cwd, canonicalProjectRoot))) {
        continue;
      }

      results.push({
        externalRef,
        harness: 'codex',
        title: summarizeTitle(firstPrompt, `Codex (${externalRef.slice(0, 8)})`),
        summary: firstPrompt.slice(0, 220),
        workspacePath: cwd,
        isInternalSubrun: false,
        messageCount: 1,
        lastActiveAt: cand.mtimeIso,
        createdAt,
      });
    } catch {
      // ignore
    }
  }

  return results;
}

export async function discoverAllLocalSessions(options?: {
  includeInternal?: boolean;
  existingSessions?: Session[];
  projectRoot?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  roots?: DiscoveryRoots;
}): Promise<DiscoveredLocalSession[]> {
  const { antigravityDir, claudeDir, codexDir } = resolveDiscoveryDirs(options);

  const canonicalProjectRoot = options?.projectRoot
    ? await canonicalizePath(options.projectRoot)
    : null;

  const [agy, claude, codex] = await Promise.all([
    discoverAntigravitySessions(antigravityDir, canonicalProjectRoot),
    discoverClaudeSessions(claudeDir, canonicalProjectRoot),
    discoverCodexSessions(codexDir, canonicalProjectRoot),
  ]);

  const existingSessions = options?.existingSessions ?? [];
  const findLinkedSessionId = (item: DiscoveredLocalSession): string | null => {
    const match = existingSessions.find((s) =>
      sameSessionExternalRef(s.externalRef, s.harness, item.externalRef, item.harness),
    );
    return match ? match.id : null;
  };

  const cursor: DiscoveredLocalSession[] = canonicalProjectRoot ? (await discoverCaptureSessions(canonicalProjectRoot, options)).map(item => ({
    externalRef: `cursor:${item.nativeId}`, harness: 'cursor', title: 'Cursor session', summary: 'Observed through a bound user hook.', workspacePath: canonicalProjectRoot, isInternalSubrun: false, messageCount: 0, createdAt: item.createdAt, lastActiveAt: item.createdAt,
  })) : [];
  const combined = [...agy, ...claude, ...codex, ...cursor]
    .filter((s) => (options?.includeInternal ? true : !s.isInternalSubrun))
    .map((item) => ({
      ...item,
      linkedSessionId: findLinkedSessionId(item),
    }));

  // Deduplicate by normalized (harness, nativeId) (P2 #11)
  const deduped = new Map<string, DiscoveredLocalSession>();
  for (const item of combined.sort((a, b) => b.lastActiveAt.localeCompare(a.lastActiveAt))) {
    const parsed = parseSessionExternalRef(item.externalRef, item.harness);
    const key = parsed?.canonicalKey ?? `${item.harness}:${item.externalRef}`;
    if (!deduped.has(key)) {
      deduped.set(key, item);
    }
  }

  return Array.from(deduped.values()).slice(0, 30);
}

/**
 * Positively verify that a native local CLI thread (`harness`, `nativeId`) exists on disk and
 * belongs to `projectRoot` before allowing `session_sync` or `change_request` resume (Round 2 P1 #7).
 */
export async function verifyLocalSessionBelongsToProject(options: {
  harness: 'antigravity' | 'claude-code' | 'codex' | 'cursor' | 'grok';
  nativeId: string;
  projectRoot: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  roots?: DiscoveryRoots;
}): Promise<boolean> {
  const { harness, nativeId, projectRoot, env, homeDir, roots } = options;
  if (harness === 'cursor' || harness === 'grok') return false;
  if (!isValidNativeSessionId(harness, nativeId)) return false;

  const canonicalProjectRoot = await canonicalizePath(projectRoot);
  const { antigravityDir: brainDir, claudeDir: projectsDir, codexDir: sessionsDir } =
    resolveDiscoveryDirs({ env, homeDir, roots });

  if (harness === 'antigravity') {
    const transcriptPath = path.join(brainDir, nativeId, '.system_generated', 'logs', 'transcript.jsonl');
    if (!existsSync(transcriptPath)) return false;
    const lines = await readBoundedLines(transcriptPath, MAX_PREFIX_BYTES, MAX_PREFIX_LINES).catch(() => []);
    let firstPrompt = '';
    let latestWorkspaceBeforePrompt: string | undefined;
    let firstPromptWorkspace: string | undefined;
    for (const line of lines) {
      try {
        const obj = JSON.parse(line) as Record<string, unknown>;
        const objWs = !firstPrompt ? extractWorkspaceFromObject(obj) : undefined;
        if (!firstPrompt && objWs) latestWorkspaceBeforePrompt = objWs;
        if (obj.type === 'USER_INPUT' && typeof obj.content === 'string') {
          const cleaned = cleanUserPrompt(obj.content);
          if (!firstPrompt && cleaned) {
            firstPrompt = cleaned;
            firstPromptWorkspace = objWs ?? latestWorkspaceBeforePrompt;
            break;
          }
        }
      } catch {
        // ignore
      }
    }
    const effectiveWs = firstPrompt ? firstPromptWorkspace : latestWorkspaceBeforePrompt;
    return matchesProjectRoot(effectiveWs, canonicalProjectRoot);
  }

  if (harness === 'claude-code') {
    if (!existsSync(projectsDir)) return false;
    const budget = { remaining: MAX_ENUMERATED_ENTRIES };
    const dirs = (await boundedEntries(projectsDir, budget))
      .filter((d) => d.isDirectory())
      .sort(
        (a, b) =>
          claudeProjectDirPriority(a.name, canonicalProjectRoot) -
          claudeProjectDirPriority(b.name, canonicalProjectRoot),
      );
    for (const dir of dirs) {
      const candidate = path.join(projectsDir, dir.name, `${nativeId}.jsonl`);
      if (!existsSync(candidate)) continue;
      const lines = await readBoundedLines(candidate, MAX_PREFIX_BYTES, MAX_PREFIX_LINES).catch(() => []);
      let firstPrompt = '';
      let latestCwdBeforePrompt: string | undefined;
      let firstPromptCwd: string | undefined;
      for (const line of lines) {
        try {
          const obj = JSON.parse(line) as Record<string, unknown>;
          if (!firstPrompt && typeof obj.cwd === 'string' && path.isAbsolute(obj.cwd)) {
            latestCwdBeforePrompt = obj.cwd;
          }
          if (obj.type === 'user' && obj.message && typeof obj.message === 'object') {
            const msg = obj.message as Record<string, unknown>;
            const content =
              typeof msg.content === 'string'
                ? msg.content
                : Array.isArray(msg.content)
                  ? msg.content
                      .map((b) =>
                        typeof b === 'object' && b && 'text' in b
                          ? String((b as { text: unknown }).text)
                          : '',
                      )
                      .join(' ')
                  : '';
            const cleaned = cleanUserPrompt(content);
            if (!cleaned || cleaned.startsWith('/') || isTrivialNoise(cleaned)) continue;
            firstPrompt = cleaned;
            firstPromptCwd =
              typeof obj.cwd === 'string' && path.isAbsolute(obj.cwd)
                ? obj.cwd
                : latestCwdBeforePrompt;
            break;
          }
        } catch {
          // ignore
        }
      }
      const effectiveCwd = firstPrompt ? firstPromptCwd : latestCwdBeforePrompt;
      if (await matchesProjectRoot(effectiveCwd, canonicalProjectRoot)) {
        return true;
      }
    }
    return false;
  }

  // codex
  if (!existsSync(sessionsDir)) return false;

  const matchingByName: string[] = [];
  const otherFiles: Array<{ filePath: string; mtimeMs: number }> = [];
  const budget = { remaining: MAX_ENUMERATED_ENTRIES };
  async function walkCodex(dir: string, depth = 0): Promise<void> {
    if (budget.remaining <= 0 || depth > 4) return;
    const entries = (await boundedEntries(dir, budget)).sort((a, b) =>
      b.name.localeCompare(a.name),
    );
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walkCodex(full, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        if (entry.name.includes(nativeId)) {
          matchingByName.push(full);
        } else if (otherFiles.length < MAX_STAT_CANDIDATES_PER_HARNESS) {
          const stat = await fs.stat(full).catch(() => null);
          if (stat) otherFiles.push({ filePath: full, mtimeMs: stat.mtimeMs });
        }
      }
    }
  }
  await walkCodex(sessionsDir);
  otherFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const filesToInspect = [
    ...matchingByName,
    ...otherFiles.slice(0, MAX_CODEX_FALLBACK_VERIFY).map((f) => f.filePath),
  ];

  for (const filePath of filesToInspect) {
    const lines = await readBoundedLines(filePath, MAX_PREFIX_BYTES, 40).catch(() => []);
    let foundId: string | undefined;
    let cwd: string | undefined;
    for (const line of lines) {
      try {
        const obj = JSON.parse(line) as Record<string, unknown>;
        if (obj.type === 'session_meta' && obj.payload && typeof obj.payload === 'object') {
          const p = obj.payload as Record<string, unknown>;
          if (typeof p.id === 'string') foundId = p.id;
          if (typeof p.cwd === 'string' && path.isAbsolute(p.cwd) && !cwd) cwd = p.cwd;
          break;
        }
      } catch {
        // ignore
      }
    }
    if (foundId === nativeId) {
      return matchesProjectRoot(cwd, canonicalProjectRoot);
    }
  }

  return false;
}

export async function linkDiscoveredSessions(options: {
  store: ContextDeckStore;
  boardSlug: string;
  externalRefs?: string[];
  parentSessionId?: string | null;
  branchReason?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  roots?: DiscoveryRoots;
}): Promise<{ linked: Session[]; totalDiscovered: number }> {
  const { store, boardSlug, externalRefs, parentSessionId, branchReason, env, homeDir, roots } =
    options;

  // P1 #4: Require explicit candidates for linking (never auto-link random newest sessions across the machine).
  if (!externalRefs || externalRefs.length === 0) {
    throw new ValidationError('externalRefs must be a non-empty array of discovered session references.');
  }

  const snap = await store.getSnapshot(boardSlug);
  const trustedRoot = await resolveTrustedProjectRoot({
    deckDir: store.deckDir,
    workspaceProjectRoot: store.projectRoot,
    boardSlug,
    boardProjectPath: snap.config.projectPath,
    env,
    homeDir,
  });

  const discovered = await discoverAllLocalSessions({
    includeInternal: true,
    existingSessions: snap.sessions,
    projectRoot: trustedRoot.projectRoot,
    env,
    homeDir,
    roots,
  });

  // Round 2 P2 #2: Resolve each requested ref unambiguously; reject bare IDs that match >1 harness.
  const selectedByKey = new Map<string, DiscoveredLocalSession>();
  for (const reqRef of externalRefs) {
    const parsedReq = parseSessionExternalRef(reqRef);
    if (!parsedReq) continue;
    if (parsedReq.harness) {
      const match = discovered.find((d) =>
        sameSessionExternalRef(d.externalRef, d.harness, reqRef, parsedReq.harness),
      );
      if (match) {
        selectedByKey.set(`${match.harness}:${match.externalRef}`, match);
      }
    } else {
      const bareMatches = discovered.filter((d) => d.externalRef === parsedReq.nativeId);
      if (bareMatches.length > 1) {
        throw new ValidationError(
          `Ambiguous externalRef "${reqRef}" matches multiple harnesses (${bareMatches.map((m) => m.harness).join(', ')}); specify "<harness>:${parsedReq.nativeId}".`,
        );
      }
      if (bareMatches.length === 1) {
        const match = bareMatches[0];
        selectedByKey.set(`${match.harness}:${match.externalRef}`, match);
      }
    }
  }
  const targetList = Array.from(selectedByKey.values());

  const primaryRoot =
    parentSessionId ??
    snap.sessions.find((s) => !s.parentSessionId && s.status === 'active')?.id ??
    snap.sessions[0]?.id ??
    null;

  const linked: Session[] = [];
  for (const item of targetList) {
    const canonicalRef = `${item.harness}:${item.externalRef}`;
    const existing = snap.sessions.find((s) =>
      sameSessionExternalRef(s.externalRef, s.harness, item.externalRef, item.harness),
    );
    const isRecent = Date.now() - new Date(item.lastActiveAt).getTime() < 2 * 60 * 60 * 1000;
    const inferredStatus = isRecent ? 'active' : 'paused';

    if (existing) {
      const updated = await store.updateSession(
        boardSlug,
        existing.id,
        {
          status: inferredStatus,
          model: item.model ?? existing.model,
          source: 'discovered',
          branchReason: branchReason ?? item.branchReason ?? existing.branchReason,
        },
        { type: 'system', label: 'session-discovery' },
      );
      linked.push(updated);
    } else {
      // store.registerSession enforces workspace-wide identity check under lock and throws ConflictError
      // if this externalRef is already bound to a different board (P1 #4).
      const created = await store.registerSession(
        boardSlug,
        {
          title: item.title,
          harness: item.harness,
          externalRef: canonicalRef,
          parentSessionId: primaryRoot,
          status: inferredStatus,
          summary: item.summary,
          source: 'discovered',
          model: item.model,
          branchReason: branchReason ?? item.branchReason,
        },
        { type: 'system', label: 'session-discovery' },
      );
      linked.push(created);
    }
  }

  return { linked, totalDiscovered: discovered.length };
}
