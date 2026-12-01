import fs from 'node:fs/promises';
import path from 'node:path';
import { constants } from 'node:fs';
import { z } from 'zod';
import { localHash, assertCanonicalOwnedDirectory, withLocalProjectLock } from './local-projects.js';
import type { ResolveWorkspaceOptions } from './workspace.js';
import { ConflictError, SecurityError, ValidationError } from './errors.js';
import type { BoardSnapshot } from './schemas.js';

const PREFIX = '// ContextDeck Canvas v1 ';
const LIMIT = 2 * 1024 * 1024;
const HeaderSchema = z.object({ source: z.string().regex(/^[a-f0-9]{64}$/), revision: z.number().int().min(1), sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict();

/** Public cursor/canvas authoring SDK. No host actions, network, markdown interpretation,
 * arbitrary imports, or content-derived code. The board remains the only authority. */
export function exportCursorCanvas(snapshot: BoardSnapshot): string {
  const data = {
    title: snapshot.config.title, board: snapshot.config.slug, revision: snapshot.config.revision,
    brief: snapshot.brief,
    decisions: snapshot.decisions.map(d => ({ id: d.id, title: d.title, status: d.status, summary: d.summary, supersedes: d.supersedes, harness: d.provenance?.harness ?? '', version: d.version ?? 1 })),
    tasks: snapshot.tasks.map(t => ({ id: t.id, title: t.title, column: t.column, assignee: t.assignee })),
    diagrams: snapshot.diagrams.map(d => ({ id: d.id, title: d.title, kind: d.kind, content: d.content, version: d.version })),
    media: snapshot.media.map(m => ({ id: m.id, title: m.title, kind: m.kind, version: m.version })),
    quizzes: snapshot.quizzes.map(q => ({ id: q.id, title: q.title, version: q.version, attempts: q.attempts.length })),
    jobs: snapshot.jobs.map(j => ({ id: j.id, status: j.status, artifactId: j.artifactId })),
  };
  // JSON.parse also preserves keys such as __proto__ as data, rather than object syntax.
  const literal = JSON.stringify(JSON.stringify(data)).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  const body = `import { H1, H2, Stack, Table, useHostTheme } from "cursor/canvas";
const board = JSON.parse(${literal});
export default function ContextDeckCanvas() {
  const theme = useHostTheme();
  const plain = (value: unknown) => <span style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{String(value ?? "")}</span>;
  const rows = (items: Record<string, unknown>[], keys: string[]) => items.map(item => keys.map(key => plain(item[key])));
  return <Stack gap={16} style={{ color: theme.text.primary, background: theme.bg.editor, padding: 24, minWidth: 0 }}>
    <H1>{plain(board.title)}</H1>
    <p>{plain(board.board)} · Canonical revision {board.revision}</p>
    <p>Read-only projection. Changes belong on the ContextDeck board. Regenerate to read a newer revision.</p>
    <H2>Current context</H2><pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{board.brief}</pre>
    <H2>Decisions</H2><Table headers={["Decision", "Status", "Summary", "Replaces", "Source"]} rows={rows(board.decisions, ["title", "status", "summary", "supersedes", "harness"])} />
    <H2>Tasks</H2><Table headers={["Task", "Column", "Assignee"]} rows={rows(board.tasks, ["title", "column", "assignee"])} />
    <H2>Diagrams</H2>{board.diagrams.map((d: { id: string; title: string; content: string; version: number }) => <section key={d.id}><h3>{plain(d.title)} · v{d.version}</h3><pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{d.content}</pre></section>)}
    <H2>Reference media</H2><Table headers={["Title", "Kind", "Version"]} rows={rows(board.media, ["title", "kind", "version"])} />
    <H2>Quizzes</H2><Table headers={["Title", "Version", "Attempts retained"]} rows={rows(board.quizzes, ["title", "version", "attempts"])} />
    <H2>Refresh work</H2><Table headers={["Artifact", "Status"]} rows={rows(board.jobs, ["artifactId", "status"])} />
    <p>Open ContextDeck for live sessions and their hierarchy.</p>
  </Stack>;
}
`;
  if (Buffer.byteLength(body) > LIMIT) throw new ValidationError('Canvas exceeds 2 MiB. Narrow the board first.');
  return body;
}

/** An explicitly selected destination, never an assumed private Cursor database path.
 * Managed header checks prevent stale publishers, cross-board replacement and loss of edits. */
export async function writeCursorCanvas(snapshot: BoardSnapshot, output: string, sourceIdentity: string, options: ResolveWorkspaceOptions = {}): Promise<'created' | 'updated' | 'unchanged'> {
  if (!path.isAbsolute(output) || !output.endsWith('.canvas.tsx')) throw new ValidationError('Choose an absolute .canvas.tsx destination.');
  assertCanonicalOwnedDirectory(path.dirname(output));
  const body = exportCursorCanvas(snapshot);
  const source = localHash(JSON.stringify([sourceIdentity, snapshot.config.id, snapshot.config.slug]));
  const header = { source, revision: snapshot.config.revision, sha256: localHash(body) };
  const next = PREFIX + JSON.stringify(header) + '\n' + body;
  return withLocalProjectLock(output, options, async () => {
    const stat = await fs.lstat(output).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return null; throw e; });
    if (!stat) {
      const temporaryDir = await fs.mkdtemp(path.join(path.dirname(output), '.contextdeck-canvas-'));
      try {
        const temporary = path.join(temporaryDir, 'next.canvas.tsx');
        await fs.writeFile(temporary, next, { flag: 'wx', mode: 0o600 });
        await fs.link(temporary, output); // Readers see the complete source; never clobber.
        return 'created';
      } finally { await fs.rm(temporaryDir, { recursive: true, force: true }); }
    }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > LIMIT + 1024 || (process.getuid && stat.uid !== process.getuid())) throw new SecurityError('Unsafe Canvas destination.');
    const file = await fs.open(output, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let previous: string;
    try {
      const opened = await file.stat();
      if (opened.ino !== stat.ino || opened.dev !== stat.dev) throw new ConflictError('Canvas destination changed.');
      const bytes = Buffer.alloc(LIMIT + 1025);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
      if (bytesRead > LIMIT + 1024) throw new SecurityError('Canvas destination exceeds size limit.');
      previous = bytes.subarray(0, bytesRead).toString('utf8');
    } finally { await file.close(); }
    const line = previous.indexOf('\n');
    let current: typeof header;
    try { current = HeaderSchema.parse(JSON.parse(previous.slice(PREFIX.length, line))); }
    catch { throw new ConflictError('Canvas is not a managed projection. Choose a new destination.'); }
    if (!previous.startsWith(PREFIX) || current.source !== source || current.sha256 !== localHash(previous.slice(line + 1))) throw new ConflictError('Canvas was edited or belongs to another board. Choose a new destination to preserve it.');
    if (current.revision > header.revision) throw new ConflictError('Canvas already contains a newer board revision. Reload the board.');
    if (previous === next) return 'unchanged';
    if (current.revision === header.revision) throw new ConflictError('Canvas content changed without a new board revision. Choose a new destination.');
    // Ordinary editors do not take our lock. A check followed by rename could lose an
    // editor save. Move the actual prior inode to recovery, then install EXCLUSIVELY.
    // Edits through an already-open file descriptor survive in recovery as well.
    const history = output + '.history';
    await fs.mkdir(history, { mode: 0o700, recursive: true });
    assertCanonicalOwnedDirectory(history);
    if ((await fs.stat(history)).mode & 0o077) throw new SecurityError('Canvas recovery directory must be private (mode 0700).');
    const entries = await fs.opendir(history); let count = 0;
    for await (const entry of entries) {
      if (entry.name.startsWith('revision-') && ++count >= 100) throw new ConflictError('Canvas recovery history is full. Review and remove old revision directories before resuming.');
    }
    const recovery = await fs.mkdtemp(path.join(history, 'revision-'));
    const saved = path.join(recovery, 'previous.canvas.tsx');
    const temporary = path.join(recovery, 'next.canvas.tsx');
    await fs.writeFile(temporary, next, { flag: 'wx', mode: 0o600 });
    let moved = false;
    try {
      await fs.rename(output, saved); moved = true;
      const actual = await fs.lstat(saved);
      if (actual.ino !== stat.ino || actual.dev !== stat.dev || actual.mtimeMs !== stat.mtimeMs || actual.size !== stat.size) throw new ConflictError('Canvas was edited during publication.');
      await fs.link(temporary, output); // EEXIST never replaces an intervening editor save.
      return 'updated';
    } catch (error) {
      if (moved) {
        await fs.link(saved, output).catch(() => {}); // Restore only if still absent.
        throw new ConflictError(`Canvas publication stopped; prior file preserved at ${saved}. ${error instanceof Error ? error.message : 'Review destination before retrying.'}`);
      }
      throw error;
    } finally { await fs.unlink(temporary).catch(() => {}); }
  });
}
