import fsSync from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { V2Store } from './store.js';
import { synthesizeBoard, type SynthesizerBackend } from './synthesizer.js';

const execFileAsync = promisify(execFile);

export interface SyncEvent {
  type: 'sync-start' | 'sync-complete' | 'sync-error' | 'board-updated';
  slug: string;
  revision?: number;
  message?: string;
  timestamp: string;
}

function resolveGitDir(repoPath: string): string | null {
  const gitDir = path.join(repoPath, '.git');
  try {
    const st = fsSync.statSync(gitDir);
    if (st.isFile()) {
      const content = fsSync.readFileSync(gitDir, 'utf8');
      const m = content.match(/^gitdir:\s*(.+)$/m);
      return m?.[1] ? path.resolve(repoPath, m[1].trim()) : null;
    }
    return st.isDirectory() ? gitDir : null;
  } catch {
    return null;
  }
}

/**
 * Zero-footprint git watcher supporting both primary repos AND multi-repo extraRepos.
 * Watches `.git/logs/HEAD` and `.git/HEAD`, debounces rapid commits, and triggers single-flight synthesis.
 */
export class AutoSyncWatcher {
  private watchers = new Map<string, fsSync.FSWatcher[]>();
  private timers = new Map<string, NodeJS.Timeout>();
  private inFlight = new Set<string>();
  private lastKnownSha = new Map<string, string>();
  private listeners = new Set<(ev: SyncEvent) => void>();

  constructor(
    private readonly store: V2Store,
    private readonly options: { debounceMs?: number; backend?: SynthesizerBackend } = {},
  ) {}

  subscribe(listener: (ev: SyncEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(ev: SyncEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(ev);
      } catch {
        // ignore broken SSE listener
      }
    }
  }

  isSyncing(slug: string): boolean {
    return this.inFlight.has(slug);
  }

  async startAll(): Promise<void> {
    const boards = await this.store.listBoards();
    for (const b of boards) {
      const dossier = await this.store.getDossier(b.slug);
      const allRepos = [b.repoPath, ...(dossier?.extraRepos ?? []).map((e) => e.path)];
      this.watchBoard(b.slug, b.repoPath, b.headSha, allRepos);
    }
  }

  watchBoard(slug: string, primaryRepoPath: string, initialSha?: string, allRepoPaths?: string[]): void {
    if (this.watchers.has(slug)) return;
    if (initialSha) this.lastKnownSha.set(`${slug}:${primaryRepoPath}`, initialSha);

    const active: fsSync.FSWatcher[] = [];
    for (const rp of allRepoPaths ?? [primaryRepoPath]) {
      const resolvedGitDir = resolveGitDir(rp);
      if (!resolvedGitDir) continue;
      const targets = [
        path.join(resolvedGitDir, 'HEAD'),
        path.join(resolvedGitDir, 'logs'),
      ].filter((p) => fsSync.existsSync(p));

      for (const target of targets) {
        try {
          const w = fsSync.watch(target, { persistent: false }, () => {
            this.scheduleCheck(slug, primaryRepoPath, rp);
          });
          w.on('error', () => {});
          active.push(w);
        } catch {
          // skip unwatched path
        }
      }
    }
    this.watchers.set(slug, active);
  }

  private scheduleCheck(slug: string, primaryRepoPath: string, changedRepoPath: string): void {
    const existing = this.timers.get(slug);
    if (existing) clearTimeout(existing);
    const debounceMs = this.options.debounceMs ?? 6000;
    const timer = setTimeout(() => {
      this.timers.delete(slug);
      void this.checkAndSync(slug, primaryRepoPath, changedRepoPath);
    }, debounceMs);
    timer.unref?.();
    this.timers.set(slug, timer);
  }

  private async checkAndSync(slug: string, primaryRepoPath: string, changedRepoPath: string): Promise<void> {
    try {
      const { stdout } = await execFileAsync('git', ['-C', changedRepoPath, 'rev-parse', 'HEAD'], { timeout: 4000 });
      const currentSha = stdout.trim();
      const key = `${slug}:${changedRepoPath}`;
      if (!currentSha || currentSha === this.lastKnownSha.get(key)) return;
      this.lastKnownSha.set(key, currentSha);
      await this.triggerSync(slug, primaryRepoPath, 'git-commit');
    } catch {
      // ignore transient git lock
    }
  }

  async triggerSync(
    slug: string,
    repoPath: string,
    trigger: 'git-commit' | 'session-end' | 'manual' | 'mcp' = 'manual',
    backend?: SynthesizerBackend,
  ): Promise<void> {
    if (this.inFlight.has(slug)) return;
    this.inFlight.add(slug);
    this.emit({
      type: 'sync-start',
      slug,
      message: `Synthesizing ${slug} (${trigger})...`,
      timestamp: new Date().toISOString(),
    });
    try {
      const updated = await synthesizeBoard(this.store, repoPath, {
        slug,
        trigger,
        backend: backend ?? this.options.backend ?? 'auto',
      });
      this.lastKnownSha.set(`${slug}:${repoPath}`, updated.headSha);
      if (updated.lastSyncError) {
        this.emit({
          type: 'sync-error',
          slug,
          revision: updated.revision,
          message: updated.lastSyncError,
          timestamp: new Date().toISOString(),
        });
      } else {
        this.emit({
          type: 'sync-complete',
          slug,
          revision: updated.revision,
          message: `Updated to rev ${updated.revision}`,
          timestamp: new Date().toISOString(),
        });
      }
    } catch (err) {
      this.emit({
        type: 'sync-error',
        slug,
        message: err instanceof Error ? err.message : String(err),
        timestamp: new Date().toISOString(),
      });
    } finally {
      this.inFlight.delete(slug);
    }
  }

  close(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    for (const list of this.watchers.values()) {
      for (const w of list) w.close();
    }
    this.watchers.clear();
  }
}
