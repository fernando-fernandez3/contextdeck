import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { assertCanonicalOwnedDirectory } from './local-projects.js';
import { SecurityError, ValidationError } from './errors.js';
import { executeSupervisedCommand } from './process.js';

const Id = z.string().min(1).max(160);
const Text = z.string().min(1).max(16000);
export const HistoryTurnSchema = z.object({ turn: Id, userItem: Id, assistantItem: Id, prompt: Text, answer: Text }).strict();
export const CodexHistoryPairSchema = z.object({
  contract: z.literal('codex-app-server-v2'), session: Id, projectRoot: z.string(),
  current: HistoryTurnSchema, previous: HistoryTurnSchema.nullable(),
}).strict();
export type CodexHistoryPair = z.infer<typeof CodexHistoryPairSchema>;
export type CodexHistoryRequest = { projectRoot: string; session: string; turn: string };
const failure = () => new ValidationError('Unsupported or inconsistent Codex public history. Retain the turn and check the installed app-server schema; no context was inferred.');
const harmlessItems = new Set(['userMessage', 'agentMessage', 'reasoning', 'commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'webSearch', 'imageView', 'imageGeneration', 'collabAgentToolCall']);
function textTurn(value: any): z.infer<typeof HistoryTurnSchema> {
  if (value.status !== 'completed' || value.error != null || (value.rootTurnId != null && value.rootTurnId !== value.id) || value.parentTurnId != null || value.itemsView !== 'full' || !Array.isArray(value.items) || value.items.length > 1000 || value.items.some((i: any) => !i || !harmlessItems.has(i.type))) throw failure();
  const users = value.items.filter((i: any) => i.type === 'userMessage');
  const finals = value.items.filter((i: any) => i.type === 'agentMessage' && i.phase === 'final_answer');
  if (users.length !== 1 || finals.length !== 1 || value.items[0] !== users[0] || value.items.at(-1) !== finals[0]) throw failure();
  const content = users[0].content;
  // Concatenating multiple parts can hide attachment or steering boundaries.
  if (!Array.isArray(content) || content.length !== 1 || content[0].type !== 'text' || (content[0].text_elements?.length ?? 0) !== 0) throw failure();
  return HistoryTurnSchema.parse({ turn: value.id, userItem: users[0].id, assistantItem: finals[0].id, prompt: content[0].text, answer: finals[0].text });
}

/** Finite read-only RPC client. No transcript paths, discovery, resume or generation.
 * Two agreeing traversals observe adjacency; they do not claim snapshot isolation. */
export class CodexHistorySession {
  readonly initial = JSON.stringify({ id: 1, method: 'initialize', params: { clientInfo: { name: 'contextdeck_history', version: '1' } } }) + '\n';
  private buffer = '';
  private bytes = 0;
  private notifications = 0;
  private requestId = 1;
  private stage: 'initialize' | 'metadata' | 'page' | 'done' = 'initialize';
  private seen = new Set<string>();
  private cursors = new Set<string>();
  private previous: any = null;
  private pages = 0;
  private first?: CodexHistoryPair;
  private answer?: CodexHistoryPair;
  constructor(private readonly input: CodexHistoryRequest & { codexHome: string }) { Id.parse(input.session); Id.parse(input.turn); }
  accept(chunk: string, send: (line: string | null) => void): void {
    this.bytes += Buffer.byteLength(chunk);
    if (this.bytes > 4 * 1024 * 1024) throw new ValidationError('Codex history exceeds the 4 MiB inspection bound. Retained hooks were not consumed.');
    this.buffer += chunk;
    while (this.buffer.includes('\n')) {
      const end = this.buffer.indexOf('\n'), line = this.buffer.slice(0, end); this.buffer = this.buffer.slice(end + 1);
      let message: any;
      try { message = JSON.parse(line); } catch { throw failure(); }
      if (!message || typeof message !== 'object' || Array.isArray(message) || message.error) throw failure();
      if (message.method !== undefined) {
        if (message.id !== undefined || !['remoteControl/status/changed', 'account/rateLimits/updated'].includes(message.method) || ++this.notifications > 32) throw failure();
        continue;
      }
      if (message.id !== this.requestId || !message.result || this.stage === 'done') throw failure();
      const request = (method: string, params: object) => send(JSON.stringify({ id: ++this.requestId, method, params }) + '\n');
      const metadata = () => { this.stage = 'metadata'; request('thread/read', { threadId: this.input.session, includeTurns: false }); };
      const page = (cursor?: string) => { this.stage = 'page'; request('thread/turns/list', { threadId: this.input.session, sortDirection: 'asc', itemsView: 'full', limit: 20, ...(cursor ? { cursor } : {}) }); };
      if (this.stage === 'initialize') {
        if (message.result.codexHome !== this.input.codexHome || message.result.platformFamily !== 'unix' || !['linux', 'macos'].includes(message.result.platformOs) || typeof message.result.userAgent !== 'string') throw failure();
        send('{"method":"initialized"}\n'); metadata(); continue;
      }
      if (this.stage === 'metadata') {
        const t = message.result.thread;
        if (!t || t.id !== this.input.session || t.sessionId !== t.id || t.cwd !== this.input.projectRoot || t.source !== 'cli' || t.parentThreadId != null || t.forkedFromId != null || t.attachedToThreadId != null || !['legacy', 'paginated'].includes(t.historyMode ?? 'legacy')) throw failure();
        this.seen.clear(); this.cursors.clear(); this.previous = null; this.pages = 0; page(); continue;
      }
      const { data, nextCursor } = message.result;
      if (!Array.isArray(data) || data.length > 20 || ++this.pages > 20 || (nextCursor != null && (typeof nextCursor !== 'string' || !nextCursor || nextCursor.length > 2000 || this.cursors.has(nextCursor)))) throw failure();
      let pair: CodexHistoryPair | undefined;
      for (const turn of data) {
        if (!Id.safeParse(turn?.id).success || this.seen.has(turn.id)) throw failure();
        this.seen.add(turn.id);
        if (turn.id === this.input.turn) {
          pair = CodexHistoryPairSchema.parse({ contract: 'codex-app-server-v2', session: this.input.session, projectRoot: this.input.projectRoot, current: textTurn(turn), previous: this.previous ? textTurn(this.previous) : null });
          break;
        }
        this.previous = turn;
      }
      if (pair) {
        if (!this.first) { this.first = pair; metadata(); }
        else {
          if (JSON.stringify(this.first) !== JSON.stringify(pair)) throw failure();
          this.answer = pair; this.stage = 'done'; send(null);
        }
      } else {
        if (!nextCursor || data.length === 0 || this.pages >= 20) throw new ValidationError('Observed Codex turn was not found within 400 public turns. Retain its hooks; history context is unavailable.');
        this.cursors.add(nextCursor); page(nextCursor);
      }
    }
  }
  result(): CodexHistoryPair {
    if (this.stage !== 'done' || this.buffer || !this.answer) throw failure();
    return structuredClone(this.answer);
  }
}

/** Owner-selected native reader; existing login remains in its original Codex home.
 * This observes history only and does not authorize a semantic generation transport. */
export async function readCodexHistory(input: CodexHistoryRequest & { binary: string; codexHome: string; signal?: AbortSignal; env?: NodeJS.ProcessEnv }): Promise<CodexHistoryPair> {
  return runCodexReadOnlySession(input, new CodexHistorySession(input));
}

/** Shared finite read-only RPC process. Callers supply no generation methods. */
export async function runCodexReadOnlySession<T>(input: { projectRoot: string; binary: string; codexHome: string; signal?: AbortSignal; env?: NodeJS.ProcessEnv }, session: { initial: string; accept(chunk: string, send: (line: string | null) => void): void; result(): T }): Promise<T> {
  input.signal?.throwIfAborted();
  if (!path.isAbsolute(input.binary) || !path.isAbsolute(input.codexHome) || process.platform === 'win32') throw new ValidationError('Codex history needs an absolute installed executable and canonical Codex home on macOS or Linux.');
  assertCanonicalOwnedDirectory(input.codexHome); assertCanonicalOwnedDirectory(input.projectRoot);
  const binary = await fs.realpath(input.binary), st = await fs.stat(binary);
  if (!st.isFile() || !(st.mode & 0o111) || st.mode & 0o022 || (process.getuid && st.uid !== process.getuid() && st.uid !== 0)) throw new SecurityError('Select a trusted installed Codex executable.');
  const envSource = input.env ?? process.env;
  const env = { HOME: envSource.HOME, PATH: envSource.PATH, CODEX_HOME: input.codexHome,
    ...(envSource.CONTEXTDECK_TEST_ROOT ? { CONTEXTDECK_TEST_ROOT: envSource.CONTEXTDECK_TEST_ROOT, NODE_OPTIONS: envSource.NODE_OPTIONS } : {}) };
  let problem: Error | undefined;
  const result = await executeSupervisedCommand({ argv: [binary, 'app-server', '--listen', 'stdio://'], cwd: input.codexHome, env,
    timeoutMs: 30000, maxCaptureBytes: 4 * 1024 * 1024, signal: input.signal, parentDeathGuard: true, keepStdinOpen: true, stdin: session.initial,
    onStdout: (chunk, send) => { try { session.accept(chunk, send); } catch (error) { problem = error instanceof ValidationError ? error : failure(); throw problem; } },
  });
  input.signal?.throwIfAborted();
  if (problem) throw problem;
  if (!result.ok || !result.terminated || result.stdoutTruncated || result.stderrTruncated) throw new ValidationError('Codex public history reader failed or timed out. Check the selected executable/profile; retained hooks were not consumed.');
  return session.result();
}
