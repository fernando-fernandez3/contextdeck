import type {
  Annotation,
  AnnotationKind,
  BackfillJob,
  BoardConfig,
  BoardSnapshot,
  Decision,
  DepthBriefSection,
  Diagram,
  DiscoveredLocalSession,
  MediaArtifact,
  MediaKind,
  Quiz,
  QuizAttempt,
  RunnersResponse,
  Session,
  Task,
} from './types';

async function req<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `Request failed (${res.status})`);
  }
  return res.json() as Promise<T>;
}

export const api = {
  listBoards: () => req<{ defaultBoard: string; boards: BoardConfig[] }>('/api/boards'),

  createBoard: (input: { title: string; slug?: string; description?: string }) =>
    req<BoardConfig>('/api/boards', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    }),

  seedDemo: () =>
    req<BoardSnapshot>('/api/boards/demo', {
      method: 'POST',
    }),

  getBoard: (slug: string) => req<BoardSnapshot>(`/api/boards/${encodeURIComponent(slug)}`),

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

  updateBrief: (slug: string, brief: string) =>
    req<{ revision: number; brief: string }>(`/api/boards/${encodeURIComponent(slug)}/brief`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ brief }),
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

  syncSession: (slug: string, id: string) =>
    req<{ session: Session; currentRevision: number }>(
      `/api/boards/${encodeURIComponent(slug)}/sessions/${encodeURIComponent(id)}/sync`,
      { method: 'POST' },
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

  upsertDiagram: (slug: string, input: Partial<Diagram> & { title: string; content: string }) =>
    req<Diagram>(
      input.id
        ? `/api/boards/${encodeURIComponent(slug)}/diagrams/${encodeURIComponent(input.id)}`
        : `/api/boards/${encodeURIComponent(slug)}/diagrams`,
      {
        method: input.id ? 'PUT' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      },
    ),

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
  ) =>
    req<{ quiz: Quiz; attempt: QuizAttempt }>(
      `/api/boards/${encodeURIComponent(slug)}/quizzes/${encodeURIComponent(quizId)}/attempts`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ answers, confidence }),
      },
    ),

  refreshArtifact: (
    slug: string,
    type: 'diagram' | 'media' | 'quiz' | 'task',
    id: string,
  ) =>
    req<{ refreshed: boolean }>(
      `/api/boards/${encodeURIComponent(slug)}/artifacts/${type}/${encodeURIComponent(id)}/refresh`,
      { method: 'POST' },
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

  dispatchAnnotation: (slug: string, id: string, runnerHarness?: string) =>
    req<{ dispatched: boolean; id: string }>(
      `/api/boards/${encodeURIComponent(slug)}/annotations/${encodeURIComponent(id)}/dispatch`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runnerHarness }),
      },
    ),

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
