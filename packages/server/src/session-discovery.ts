import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ContextDeckStore, Session } from '@contextdeck/core';

export interface DiscoveredLocalSession {
  externalRef: string;
  harness: 'antigravity' | 'claude-code' | 'codex';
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

async function discoverAntigravitySessions(): Promise<DiscoveredLocalSession[]> {
  const brainDir = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain');
  if (!existsSync(brainDir)) return [];

  const entries = await fs.readdir(brainDir, { withFileTypes: true }).catch(() => []);
  const results: DiscoveredLocalSession[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const convId = entry.name;
    const transcriptPath = path.join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
    if (!existsSync(transcriptPath)) continue;

    try {
      const stat = await fs.stat(transcriptPath);
      const raw = await fs.readFile(transcriptPath, 'utf8');
      const lines = raw.split('\n').filter((l) => l.trim());
      if (lines.length === 0) continue;

      let firstPrompt = '';
      let createdAt = stat.birthtime.toISOString();
      let model: string | undefined;
      let userTurns = 0;
      let hasBtw = false;
      let isInternalSubrun = false;

      for (const line of lines.slice(0, 120)) {
        try {
          const obj = JSON.parse(line) as Record<string, unknown>;
          if (obj.type === 'USER_INPUT' && typeof obj.content === 'string') {
            userTurns += 1;
            const cleaned = cleanUserPrompt(obj.content);
            if (!firstPrompt) {
              firstPrompt = cleaned;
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

      const branchReason = isInternalSubrun
        ? 'ContextDeck auto-run'
        : hasBtw
          ? '/btw branch'
          : undefined;

      let title = summarizeTitle(firstPrompt, `Antigravity (${convId.slice(0, 8)})`);
      if (isInternalSubrun) {
        const qMatch = firstPrompt.match(/##\s*(?:User Question|Requested Change|Backfill Task)\s+([^\n]+)/i);
        if (qMatch?.[1]) {
          title = `Q&A: ${summarizeTitle(qMatch[1], title)}`;
        }
      }

      results.push({
        externalRef: convId,
        harness: 'antigravity',
        title,
        summary: firstPrompt.slice(0, 220),
        model,
        branchReason,
        isInternalSubrun,
        messageCount: userTurns,
        lastActiveAt: stat.mtime.toISOString(),
        createdAt,
      });
    } catch {
      // skip unreadable transcript
    }
  }

  return results;
}

async function discoverClaudeSessions(): Promise<DiscoveredLocalSession[]> {
  const projectsDir = path.join(os.homedir(), '.claude', 'projects');
  if (!existsSync(projectsDir)) return [];

  const dirs = await fs.readdir(projectsDir, { withFileTypes: true }).catch(() => []);
  const results: DiscoveredLocalSession[] = [];

  for (const dir of dirs) {
    if (!dir.isDirectory()) continue;
    const fullDir = path.join(projectsDir, dir.name);
    const decodedWorkspace = dir.name.startsWith('-') ? dir.name.replace(/-/g, '/') : dir.name;
    const files = await fs.readdir(fullDir, { withFileTypes: true }).catch(() => []);

    for (const f of files) {
      if (!f.isFile() || !f.name.endsWith('.jsonl')) continue;
      const filePath = path.join(fullDir, f.name);
      const sessionId = f.name.replace(/\.jsonl$/, '');
      try {
        const stat = await fs.stat(filePath);
        const raw = await fs.readFile(filePath, 'utf8');
        const lines = raw.split('\n').filter((l) => l.trim());
        let firstPrompt = '';
        let createdAt = stat.birthtime.toISOString();
        let cwd: string | undefined = decodedWorkspace;
        let userTurns = 0;

        for (const line of lines.slice(0, 120)) {
          try {
            const obj = JSON.parse(line) as Record<string, unknown>;
            if (typeof obj.cwd === 'string') cwd = obj.cwd;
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
                if (typeof obj.timestamp === 'string') createdAt = obj.timestamp;
              }
            }
          } catch {
            // ignore line
          }
        }

        if (!firstPrompt) continue;

        results.push({
          externalRef: sessionId,
          harness: 'claude-code',
          title: summarizeTitle(firstPrompt, `Claude Code (${sessionId.slice(0, 8)})`),
          summary: firstPrompt.slice(0, 220),
          workspacePath: cwd,
          isInternalSubrun: firstPrompt.startsWith('You are answering a quick inline Q&A'),
          messageCount: userTurns,
          lastActiveAt: stat.mtime.toISOString(),
          createdAt,
        });
      } catch {
        // skip
      }
    }
  }

  return results;
}

async function discoverCodexSessions(): Promise<DiscoveredLocalSession[]> {
  const sessionsDir = path.join(os.homedir(), '.codex', 'sessions');
  if (!existsSync(sessionsDir)) return [];

  const results: DiscoveredLocalSession[] = [];

  async function walk(dir: string, depth = 0): Promise<void> {
    if (depth > 4) return;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        try {
          const stat = await fs.stat(full);
          const raw = await fs.readFile(full, 'utf8');
          const lines = raw.split('\n').filter((l) => l.trim()).slice(0, 60);
          let externalRef = entry.name.replace(/\.jsonl$/, '');
          let cwd: string | undefined;
          let firstPrompt = '';
          let createdAt = stat.birthtime.toISOString();

          for (const line of lines) {
            try {
              const obj = JSON.parse(line) as Record<string, unknown>;
              if (obj.type === 'session_meta' && obj.payload && typeof obj.payload === 'object') {
                const p = obj.payload as Record<string, unknown>;
                if (typeof p.id === 'string') externalRef = p.id;
                if (typeof p.cwd === 'string') cwd = p.cwd;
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
          results.push({
            externalRef,
            harness: 'codex',
            title: summarizeTitle(firstPrompt, `Codex (${externalRef.slice(0, 8)})`),
            summary: firstPrompt.slice(0, 220),
            workspacePath: cwd,
            isInternalSubrun: false,
            messageCount: 1,
            lastActiveAt: stat.mtime.toISOString(),
            createdAt,
          });
        } catch {
          // ignore
        }
      }
    }
  }

  await walk(sessionsDir);
  return results;
}

export async function discoverAllLocalSessions(options?: {
  includeInternal?: boolean;
  existingSessions?: Session[];
}): Promise<DiscoveredLocalSession[]> {
  const [agy, claude, codex] = await Promise.all([
    discoverAntigravitySessions(),
    discoverClaudeSessions(),
    discoverCodexSessions(),
  ]);

  const linkedByRef = new Map<string, string>();
  for (const s of options?.existingSessions ?? []) {
    if (s.externalRef) linkedByRef.set(s.externalRef, s.id);
  }

  const all = [...agy, ...claude, ...codex]
    .filter((s) => (options?.includeInternal ? true : !s.isInternalSubrun))
    .map((s) => ({
      ...s,
      linkedSessionId: linkedByRef.get(s.externalRef) ?? null,
    }))
    .sort((a, b) => b.lastActiveAt.localeCompare(a.lastActiveAt));

  return all.slice(0, 30);
}

export async function linkDiscoveredSessions(options: {
  store: ContextDeckStore;
  boardSlug: string;
  externalRefs?: string[];
  parentSessionId?: string | null;
  branchReason?: string;
}): Promise<{ linked: Session[]; totalDiscovered: number }> {
  const { store, boardSlug, externalRefs, parentSessionId, branchReason } = options;
  const snap = await store.getSnapshot(boardSlug);
  const discovered = await discoverAllLocalSessions({
    includeInternal: Boolean(externalRefs?.length),
    existingSessions: snap.sessions,
  });

  const targetList = externalRefs?.length
    ? discovered.filter((d) => externalRefs.includes(d.externalRef))
    : discovered.slice(0, 4);

  const primaryRoot =
    parentSessionId ??
    snap.sessions.find((s) => !s.parentSessionId && s.status === 'active')?.id ??
    snap.sessions[0]?.id ??
    null;

  const linked: Session[] = [];
  for (const item of targetList) {
    const existing = snap.sessions.find((s) => s.externalRef === item.externalRef);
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
      const created = await store.registerSession(
        boardSlug,
        {
          title: item.title,
          harness: item.harness,
          externalRef: item.externalRef,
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
