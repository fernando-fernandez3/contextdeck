import { AsyncLocalStorage } from 'node:async_hooks';
import { ContextDeckStore, SecurityError, type BoardConfig, type ContextDeckStoreOptions } from '@contextdeck/core';

export interface McpEnrollmentScope {
  board: string;
  boardId: string;
  /** Holds the enrollment lock and revalidates the private registration. */
  run<T>(operation: () => Promise<T>): Promise<T>;
}
type Request = { name: string; input: Record<string, unknown> };
class ScopedMcpAccessError extends SecurityError {}

/** One ordinary canonical store with an adapter access policy, not a second store. */
export class ScopedMcpStore extends ContextDeckStore {
  private readonly request = new AsyncLocalStorage<Request>();
  readonly scope: McpEnrollmentScope;
  constructor(options: ContextDeckStoreOptions, scope: McpEnrollmentScope) {
    super({ ...options, defaultBoard: scope.board });
    this.scope = scope;
  }
  private denied(): never { throw new ScopedMcpAccessError('This MCP registration is restricted to its enrolled project and board.'); }
  private async validateReferences(request: Request) {
    const { name, input } = request;
    if (input.board !== undefined && input.board !== this.scope.board) this.denied();
    // Global mediaRoots must never confer another project's filesystem authority.
    if (input.sourceFilePath !== undefined) throw new ScopedMcpAccessError('Local file import is unavailable through a scoped MCP registration. Attach from the board UI.');
    const required = [input.sessionId, input.parentSessionId, ...(Array.isArray(input.relatedSessionIds) ? input.relatedSessionIds : []), ...(Array.isArray(input.linkedSessionIds) ? input.linkedSessionIds : [])].filter(v => v != null);
    for (const id of required) {
      if (typeof id !== 'string' || (await this.getSession(id))?.board !== this.scope.board) this.denied();
    }
    if (name === 'session_register') {
      if (typeof input.id === 'string') { const session = await this.getSession(input.id); if (session && session.board !== this.scope.board) this.denied(); }
      if (typeof input.externalRef === 'string') {
        const session = await this.findSessionByExternalRef(input.externalRef, typeof input.harness === 'string' ? input.harness : 'mcp');
        if (session && session.board !== this.scope.board) this.denied();
      }
    }
  }
  protected override async validateBoardAccess(slug: string, config: BoardConfig) {
    const request = this.request.getStore();
    if (!request || slug !== this.scope.board || config.id !== this.scope.boardId) this.denied();
    await this.validateReferences(request);
  }
  override async getSnapshot(boardSlug?: string) {
    if (boardSlug !== undefined && boardSlug !== this.scope.board) this.denied();
    const snapshot = await super.getSnapshot(this.scope.board);
    if (snapshot.config.slug !== this.scope.board || snapshot.config.id !== this.scope.boardId) this.denied();
    return snapshot;
  }
  async runRequest<T>(name: string, input: Record<string, unknown>, operation: () => Promise<T>): Promise<T> {
    const request = { name, input: structuredClone(input) };
    try { return await this.scope.run(() => this.request.run(request, async () => {
      await this.validateReferences(request);
      const validate = async () => {
        if ((await this.getSnapshot(this.scope.board)).config.id !== this.scope.boardId) this.denied();
      };
      await validate();
      const result = await operation();
      await this.validateReferences(request);
      await validate();
      return result;
    })); } catch (error) {
      if (error instanceof ScopedMcpAccessError) throw error;
      // Workspace session discovery may encounter corrupt records from another
      // board. Parser excerpts and paths must not cross this scoped boundary.
      throw new SecurityError('Scoped MCP request unavailable. Verify the named registration, project enrollment and board integrity.');
    }
  }
  // Mirrors are optional repository writes and have a separate lock. Scoped MCP
  // keeps its entire output on the enrolled board, including non-zero-footprint projects.
  override async writeLiveContextMirror(): Promise<string[]> { return []; }
}
