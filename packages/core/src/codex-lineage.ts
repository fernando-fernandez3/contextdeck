import { z } from 'zod';
import { ValidationError } from './errors.js';
import { runCodexReadOnlySession } from './codex-history.js';

const Id = z.string().regex(/^[A-Za-z0-9_-]{1,160}$/);
const Thread = z.object({
  id: Id, sessionId: Id, cwd: z.string(), cliVersion: z.string().regex(/^\d+\.\d+\.\d+(?:[-+].*)?$/),
  parentThreadId: Id.nullable(), forkedFromId: Id.nullable(),
  source: z.union([z.enum(['cli', 'vscode', 'exec', 'appServer']), z.object({ subAgent: z.object({
    thread_spawn: z.object({ parent_thread_id: Id, depth: z.number().int().positive() }),
  }) })]),
});
export const CodexLineageSchema = z.object({
  contract: z.literal('codex-app-server-v2'), thread: Thread, parent: Thread.nullable(),
  relationship: z.enum(['root', 'fork', 'subagent']),
}).strict();
export type CodexLineage = z.infer<typeof CodexLineageSchema>;
type Input = { session: string; projectRoot: string; codexHome: string };
const failure = () => new ValidationError('Unsupported or inconsistent Codex lineage metadata. Check the installed app-server schema and enrolled project/profile; no parent was inferred.');

/** Metadata only. No discovery, transcript, resume, generation, or hook parent claims. */
export class CodexLineageSession {
  readonly initial = JSON.stringify({ id: 1, method: 'initialize', params: { clientInfo: { name: 'contextdeck_lineage', version: '1' } } }) + '\n';
  private buffer = '';
  private bytes = 0;
  private notifications = 0;
  private id = 1;
  private first?: CodexLineage;
  private child?: CodexLineage['thread'];
  private answer?: CodexLineage;
  private parentId?: string;
  constructor(private input: Input) { Id.parse(input.session); }
  accept(chunk: string, send: (line: string | null) => void) {
    this.bytes += Buffer.byteLength(chunk);
    if (this.bytes > 256 * 1024) throw failure();
    this.buffer += chunk;
    const read = (threadId: string) => send(JSON.stringify({ id: ++this.id, method: 'thread/read', params: { threadId, includeTurns: false } }) + '\n');
    while (this.buffer.includes('\n')) {
      const end = this.buffer.indexOf('\n'), line = this.buffer.slice(0, end); this.buffer = this.buffer.slice(end + 1);
      let m: any; try { m = JSON.parse(line); } catch { throw failure(); }
      if (!m || typeof m !== 'object' || Array.isArray(m) || m.error || this.answer) throw failure();
      if (m.method !== undefined) {
        if (m.id !== undefined || !['remoteControl/status/changed', 'account/rateLimits/updated'].includes(m.method) || ++this.notifications > 32) throw failure();
        continue;
      }
      if (m.id !== this.id || !m.result) throw failure();
      if (this.id === 1) {
        if (m.result.codexHome !== this.input.codexHome || m.result.platformFamily !== 'unix' || !['linux', 'macos'].includes(m.result.platformOs) || typeof m.result.userAgent !== 'string') throw failure();
        send('{"method":"initialized"}\n'); read(this.input.session); continue;
      }
      const parsed = Thread.safeParse(m.result.thread);
      if (!parsed.success || parsed.data.cwd !== this.input.projectRoot || m.result.thread.attachedToThreadId != null) throw failure();
      const t = parsed.data;
      if (t.parentThreadId && t.forkedFromId) throw failure();
      const spawn = typeof t.source === 'object' ? t.source.subAgent.thread_spawn : null;
      if (spawn ? spawn.parent_thread_id !== t.parentThreadId : t.parentThreadId !== null) throw failure();
      if (t.id !== (this.parentId ?? this.input.session)) throw failure();
      if (!this.parentId) {
        this.child = t;
        this.parentId = t.parentThreadId ?? t.forkedFromId ?? undefined;
        if (this.parentId === t.id || (!t.parentThreadId && t.sessionId !== t.id)) throw failure();
        if (this.parentId) { read(this.parentId); continue; }
      }
      const child = this.child!;
      if (this.parentId && child.parentThreadId && child.sessionId !== t.sessionId) throw failure();
      const result: CodexLineage = { contract: 'codex-app-server-v2', thread: child, parent: this.parentId ? t : null,
        relationship: child.parentThreadId ? 'subagent' : child.forkedFromId ? 'fork' : 'root' };
      if (!this.first) { this.first = result; this.parentId = undefined; read(this.input.session); }
      else {
        if (JSON.stringify(this.first) !== JSON.stringify(result)) throw failure();
        this.answer = result; send(null);
      }
    }
  }
  result(): CodexLineage {
    if (!this.answer || this.buffer) throw failure();
    return structuredClone(this.answer);
  }
}
export function readCodexLineage(input: Input & { binary: string; signal?: AbortSignal; env?: NodeJS.ProcessEnv }) {
  return runCodexReadOnlySession(input, new CodexLineageSession(input));
}
