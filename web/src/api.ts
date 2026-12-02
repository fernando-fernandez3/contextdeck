import type { BoardDossier, BoardSummary } from '../../src/schema';

export interface Capabilities {
  synthesizerCli: string;
  videoPlugin: { available: boolean; reason?: string };
}

export interface FileSnippet {
  path: string;
  content: string;
  totalLines: number;
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error((data as { error?: string }).error ?? `Request failed (${res.status})`);
  }
  return data as T;
}

export const api = {
  capabilities: () => fetchJson<Capabilities>('/api/capabilities'),
  listBoards: () => fetchJson<{ boards: BoardSummary[] }>('/api/boards'),
  getBoard: (slug: string) => fetchJson<{ dossier: BoardDossier; syncing: boolean }>(`/api/boards/${encodeURIComponent(slug)}`),
  triggerSync: (slug: string, fast = false) =>
    fetchJson<{ ok: boolean; syncing: boolean }>(`/api/boards/${encodeURIComponent(slug)}/sync`, {
      method: 'POST',
      body: JSON.stringify({ fast }),
    }),
  markVisited: (slug: string) =>
    fetchJson<{ dossier: BoardDossier }>(`/api/boards/${encodeURIComponent(slug)}/visited`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  recordDecision: (
    slug: string,
    payload: {
      title: string;
      choice: string;
      rationale: string;
      tradeoff?: string;
      linkedNodeIds?: string[];
      resolvesQuestionId?: string;
    },
  ) =>
    fetchJson<{ dossier: BoardDossier }>(`/api/boards/${encodeURIComponent(slug)}/decisions`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  recordQuestion: (slug: string, payload: { question: string; context?: string }) =>
    fetchJson<{ dossier: BoardDossier }>(`/api/boards/${encodeURIComponent(slug)}/questions`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  markMastery: (slug: string, checkId: string, selectedIndex: number) =>
    fetchJson<{ dossier: BoardDossier }>(`/api/boards/${encodeURIComponent(slug)}/mastery`, {
      method: 'POST',
      body: JSON.stringify({ checkId, selectedIndex }),
    }),
  renderVideo: (slug: string) =>
    fetchJson<{ ok: boolean; status: string }>(`/api/boards/${encodeURIComponent(slug)}/video`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  addAnnotation: (
    slug: string,
    payload: {
      kind: 'note' | 'question' | 'change';
      page: 'state' | 'learn';
      targetLabel: string;
      selectedText: string;
      comment: string;
      autoAnswer?: boolean;
    },
  ) =>
    fetchJson<{ dossier: BoardDossier }>(`/api/boards/${encodeURIComponent(slug)}/annotations`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  resolveAnnotation: (slug: string, annotationId: string) =>
    fetchJson<{ dossier: BoardDossier }>(
      `/api/boards/${encodeURIComponent(slug)}/annotations/${encodeURIComponent(annotationId)}/resolve`,
      { method: 'POST', body: JSON.stringify({}) },
    ),
  askAnnotation: (slug: string, annotationId: string) =>
    fetchJson<{ dossier: BoardDossier }>(
      `/api/boards/${encodeURIComponent(slug)}/annotations/${encodeURIComponent(annotationId)}/ask`,
      { method: 'POST', body: JSON.stringify({}) },
    ),
  readFile: (slug: string, relPath: string) =>
    fetchJson<FileSnippet>(`/api/boards/${encodeURIComponent(slug)}/file?path=${encodeURIComponent(relPath)}`),
};
