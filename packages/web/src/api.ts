import type {
  Annotation,
  AnnotationKind,
  BackfillJob,
  BoardConfig,
  BoardSnapshot,
  CatchUpReport,
  Decision,
  DepthBriefSection,
  Diagram,
  DiscoveredLocalSession,
  MediaArtifact,
  MediaKind,
  Quiz,
  QuizAttempt,
  RefreshJob,
  RefreshJobArtifactType,
  RunnersResponse,
  Session,
  Task,
} from './types';

export class AuthExpiredError extends Error {
  public readonly status = 401;

  constructor(message = 'Session expired. Run `cdeck open` to obtain a fresh launch URL.') {
    super(message);
    this.name = 'AuthExpiredError';
  }
}

export class ApiError extends Error {
  public readonly status: number;
  public readonly code?: string;
  public readonly data?: Record<string, unknown>;

  constructor(message: string, status: number, code?: string, data?: Record<string, unknown>) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

// Keep CSRF token strictly in memory (never localStorage — AC8.4)
let csrfToken: string | null = null;
let authExpiredListener: (() => void) | null = null;

export function setAuthExpiredHandler(handler: (() => void) | null): void {
  authExpiredListener = handler;
}

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

async function fetchSessionCsrf(): Promise<string> {
  const res = await fetch('/api/session', {
    method: 'GET',
    credentials: 'same-origin',
  });
  if (res.status === 401) {
    csrfToken = null;
    authExpiredListener?.();
    throw new AuthExpiredError();
  }
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    throw new ApiError(
      String(body.error || `Session check failed (${res.status})`),
      res.status,
      typeof body.code === 'string' ? body.code : undefined,
      body,
    );
  }
  const data = (await res.json()) as { authenticated: boolean; csrfToken: string };
  csrfToken = data.csrfToken;
  return data.csrfToken;
}

async function req<T>(url: string, init?: RequestInit): Promise<T> {
  const method = (init?.method ?? 'GET').toUpperCase();
  const headers = new Headers(init?.headers ?? {});

  if (MUTATING_METHODS.has(method)) {
    const token = csrfToken ?? (await fetchSessionCsrf());
    headers.set('X-CSRF-Token', token);
  }

  const res = await fetch(url, {
    ...init,
    credentials: 'same-origin',
    headers,
  });

  if (res.status === 401) {
    csrfToken = null;
    authExpiredListener?.();
    throw new AuthExpiredError();
  }

  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    throw new ApiError(
      String(body.error || `Request failed (${res.status})`),
      res.status,
      typeof body.code === 'string' ? body.code : undefined,
      body,
    );
  }
  return res.json() as Promise<T>;
}

export const api = {
  initSession: fetchSessionCsrf,

  listBoards: () => req<{ defaultBoard: string | null; boards: BoardConfig[] }>('/api/boards'),

  createBoard: (input: {
    title: string;
    slug?: string;
    description?: string;
    parentBoard?: string | null;
    paths?: string[];
  }) =>
    req<BoardConfig>('/api/boards', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    }),

  seedDemo: () =>
    req<BoardSnapshot>('/api/boards/demo', {
      method: 'POST',
    }),

  getBoard: (slug: string, options?: { allEvents?: boolean }) =>
    req<BoardSnapshot>(
      `/api/boards/${encodeURIComponent(slug)}${options?.allEvents ? '?events=all' : ''}`,
    ),

  getCatchUp: (slug: string) =>
    req<CatchUpReport>(`/api/boards/${encodeURIComponent(slug)}/catchup`),

  ackCatchUp: (slug: string, revision: number, reviewedAt?: string) =>
    req<{ cursor: { lastReviewedRevision: number; lastReviewedAt: string }; catchUp: CatchUpReport }>(
      `/api/boards/${encodeURIComponent(slug)}/reader/ack`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          revision,
          ...(reviewedAt ? { reviewedAt } : {}),
        }),
      },
    ),

  getContextPack: (slug: string, includeProtocol = true) =>
    req<{ slug: string; revision: number; markdown: string }>(
      `/api/boards/${encodeURIComponent(slug)}/context-pack?protocol=${includeProtocol}`,
    ),

  applyContextUpdate: (slug: string, raw: string) =>
    req<{ appliedCount: number; sessionId?: string; snapshot: BoardSnapshot }>(
      `/api/boards/${encodeURIComponent(slug)}/apply-update`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ raw }),
      },
    ),

  updateBrief: (slug: string, brief: string, baseRevision?: number) =>
    req<{ revision: number; brief: string }>(`/api/boards/${encodeURIComponent(slug)}/brief`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        brief,
        ...(baseRevision !== undefined ? { baseRevision } : {}),
      }),
    }),

  registerSession: (slug: string, input: Partial<Session> & { title: string }) =>
    req<Session>(`/api/boards/${encodeURIComponent(slug)}/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    }),

  updateSession: (slug: string, id: string, patch: Partial<Session>) =>
    req<Session>(`/api/boards/${encodeURIComponent(slug)}/sessions/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    }),

  syncSession: (slug: string, id: string, ackRevision?: number) =>
    req<{ session: Session; currentRevision: number }>(
      `/api/boards/${encodeURIComponent(slug)}/sessions/${encodeURIComponent(id)}/sync`,
      {
        method: 'POST',
        ...(ackRevision !== undefined
          ? {
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ ackRevision }),
            }
          : {}),
      },
    ),

  deleteSession: (slug: string, id: string) =>
    req<{ deleted: boolean }>(
      `/api/boards/${encodeURIComponent(slug)}/sessions/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    ),

  recordDecision: (slug: string, input: Partial<Decision> & { title: string }) =>
    req<Decision>(`/api/boards/${encodeURIComponent(slug)}/decisions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    }),

  updateDecision: (slug: string, id: string, patch: Partial<Decision>) =>
    req<Decision>(`/api/boards/${encodeURIComponent(slug)}/decisions/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    }),

  createTask: (slug: string, input: Partial<Task> & { title: string }) =>
    req<Task>(`/api/boards/${encodeURIComponent(slug)}/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    }),

  updateTask: (slug: string, id: string, patch: Partial<Task>) =>
    req<Task>(`/api/boards/${encodeURIComponent(slug)}/tasks/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    }),

  deleteTask: (slug: string, id: string) =>
    req<{ deleted: boolean }>(
      `/api/boards/${encodeURIComponent(slug)}/tasks/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    ),

  upsertDiagram: (
    slug: string,
    input: Partial<Diagram> & { title: string; content: string; expectedVersion?: number },
  ) => {
    const { id, ...rest } = input;
    return req<Diagram>(
      id
        ? `/api/boards/${encodeURIComponent(slug)}/diagrams/${encodeURIComponent(id)}`
        : `/api/boards/${encodeURIComponent(slug)}/diagrams`,
      {
        method: id ? 'PUT' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(id ? rest : input),
      },
    );
  },

  deleteDiagram: (slug: string, id: string) =>
    req<{ deleted: boolean }>(
      `/api/boards/${encodeURIComponent(slug)}/diagrams/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    ),

  addMediaJson: (slug: string, input: Partial<MediaArtifact> & { title: string; kind: MediaKind }) =>
    req<MediaArtifact>(`/api/boards/${encodeURIComponent(slug)}/media`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    }),

  uploadMediaFile: (slug: string, formData: FormData) =>
    req<MediaArtifact>(`/api/boards/${encodeURIComponent(slug)}/media`, {
      method: 'POST',
      body: formData,
    }),

  deleteMedia: (slug: string, id: string) =>
    req<{ deleted: boolean }>(
      `/api/boards/${encodeURIComponent(slug)}/media/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    ),

  createQuiz: (slug: string, input: Partial<Quiz> & { title: string; questions: Quiz['questions'] }) =>
    req<Quiz>(`/api/boards/${encodeURIComponent(slug)}/quizzes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    }),

  submitQuizAttempt: (
    slug: string,
    quizId: string,
    answers: Record<string, number | string | boolean>,
    confidence?: number,
    quizVersion?: number,
  ) =>
    req<{ quiz: Quiz; attempt: QuizAttempt }>(
      `/api/boards/${encodeURIComponent(slug)}/quizzes/${encodeURIComponent(quizId)}/attempts`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          answers,
          confidence,
          ...(quizVersion !== undefined ? { quizVersion } : {}),
        }),
      },
    ),

  confirmArtifact: (
    slug: string,
    type: RefreshJobArtifactType,
    id: string,
    payload: {
      artifactVersion: number;
      expectedAgainst: Record<string, string>;
      note?: string;
    },
  ) =>
    req<Diagram | MediaArtifact | Quiz>(
      `/api/boards/${encodeURIComponent(slug)}/artifacts/${type}/${encodeURIComponent(id)}/confirm`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          artifactVersion: payload.artifactVersion,
          expectedAgainst: payload.expectedAgainst,
          ...(payload.note ? { note: payload.note } : {}),
        }),
      },
    ),

  createRefreshJob: (
    slug: string,
    artifactType: RefreshJobArtifactType,
    artifactId: string,
    reason?: string,
  ) =>
    req<{ job: RefreshJob; deduplicated: boolean }>(
      `/api/boards/${encodeURIComponent(slug)}/jobs`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          artifactType,
          artifactId,
          ...(reason ? { reason } : {}),
        }),
      },
    ),

  getRunners: (boardSlug?: string) =>
    req<RunnersResponse>(
      boardSlug ? `/api/runners?board=${encodeURIComponent(boardSlug)}` : '/api/runners',
    ),

  createAnnotation: (
    slug: string,
    input: {
      kind: AnnotationKind;
      lens: string;
      selectedText?: string;
      regionLabel?: string;
      regionRect?: { x: number; y: number; width: number; height: number } | null;
      prompt: string;
      runnerHarness?: string;
      targetSessionId?: string | null;
      dispatch?: boolean;
    },
  ) =>
    req<Annotation>(`/api/boards/${encodeURIComponent(slug)}/annotations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    }),

  updateAnnotation: (slug: string, id: string, patch: Partial<Annotation>) =>
    req<Annotation>(`/api/boards/${encodeURIComponent(slug)}/annotations/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    }),

  dispatchAnnotation: (
    slug: string,
    id: string,
    runnerHarness?: string,
    options?: { attemptKey?: string; force?: boolean },
  ) => {
    const storageKey = `cdeck-dispatch:${slug}:${id}`;
    const attemptKey = options?.attemptKey ?? sessionStorage.getItem(storageKey) ?? crypto.randomUUID();
    sessionStorage.setItem(storageKey, attemptKey);
    return req<{
      dispatched: boolean;
      alreadyRunning?: boolean;
      alreadyCompleted?: boolean;
      id: string;
    }>(`/api/boards/${encodeURIComponent(slug)}/annotations/${encodeURIComponent(id)}/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...(runnerHarness ? { runnerHarness } : {}),
        attemptKey,
        ...(options?.force !== undefined ? { force: options.force } : {}),
      }),
    }).then((result) => {
      sessionStorage.removeItem(storageKey);
      return result;
    });
  },

  deleteAnnotation: (slug: string, id: string) =>
    req<{ deleted: boolean }>(
      `/api/boards/${encodeURIComponent(slug)}/annotations/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    ),

  updateBoardConfig: (
    slug: string,
    patch: Partial<Pick<BoardConfig, 'title' | 'description' | 'projectPath' | 'autoBackfill'>>,
  ) =>
    req<BoardConfig>(`/api/boards/${encodeURIComponent(slug)}/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    }),

  updateBriefDepth: (slug: string, sections: DepthBriefSection[]) =>
    req<{ sections: DepthBriefSection[] }>(`/api/boards/${encodeURIComponent(slug)}/brief-depth`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sections }),
    }),

  discoverLocalSessions: (boardSlug?: string, includeInternal = false) =>
    req<{ discovered: DiscoveredLocalSession[] }>(
      `/api/sessions/discover?${new URLSearchParams({
        ...(boardSlug ? { board: boardSlug } : {}),
        ...(includeInternal ? { includeInternal: 'true' } : {}),
      }).toString()}`,
    ),

  linkDiscoveredSessions: (
    slug: string,
    input: { externalRefs?: string[]; parentSessionId?: string | null; branchReason?: string },
  ) =>
    req<{ linked: Session[]; totalDiscovered: number }>(
      `/api/boards/${encodeURIComponent(slug)}/sessions/discover-link`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      },
    ),

  cliSyncSession: (slug: string, id: string) =>
    req<{ job: BackfillJob }>(
      `/api/boards/${encodeURIComponent(slug)}/sessions/${encodeURIComponent(id)}/cli-sync`,
      { method: 'POST' },
    ),

  runBackfill: (slug: string, options?: { reason?: string; pushToCliSessions?: boolean }) =>
    req<{ jobs: BackfillJob[]; writtenMirrors: string[] }>(
      `/api/boards/${encodeURIComponent(slug)}/backfill/run`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(options ?? {}),
      },
    ),

  installAutoSyncHooks: (slug: string) =>
    req<{ projectPath: string; updatedFiles: string[] }>(
      `/api/boards/${encodeURIComponent(slug)}/hooks/install`,
      { method: 'POST' },
    ),
};
