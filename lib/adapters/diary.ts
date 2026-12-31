import { apiFetch } from '../api/client';
import { API_PATHS } from '../api/endpoints';

export type DiaryEntry = {
  id: string; sessionId: string; title?: string; createdAt: string; eventAt: string | null;
  text: string; trimmed: boolean; edited: boolean; revision: string;
};
export type DiaryDay = {
  entries: DiaryEntry[];
  total: number;
  maintenance: null | { through: string | null; written: number; pending: number; failed: number };
};

const path = (day: string) => API_PATHS.memoryDiary + '?day=' + encodeURIComponent(day);

export async function readDiary(day: string, offset: number): Promise<DiaryDay> {
  const response = await apiFetch(path(day) + '&offset=' + offset);
  const data = await response.json();
  if (!Array.isArray(data?.entries)) throw new Error('Invalid diary');
  return data;
}

export async function readSource(day: string, entry: DiaryEntry): Promise<string> {
  const response = await apiFetch(path(day) + '&id=' + encodeURIComponent(entry.id) +
    '&sessionId=' + encodeURIComponent(entry.sessionId));
  return (await response.json()).content;
}

export async function editDiary(day: string, { id, sessionId, revision }: DiaryEntry, text: string) {
  const response = await apiFetch(path(day), {
    method: 'POST', allowErrorStatus: true, body: JSON.stringify({ id, sessionId, revision, text }),
  });
  return response.status;
}
