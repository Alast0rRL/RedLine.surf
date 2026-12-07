import type { MatrixClient } from 'matrix-js-sdk';

export type MariChannel = 'tg' | 'redline' | 'both';

export interface MariSummary {
  day: string;
  water_ml: number;
  water_goal_ml: number;
  kcal: number;
  kcal_goal: number | null;
  drafts_kcal: number;
  channel: MariChannel;
  text: string;
}

export interface MariItem {
  id: number;
  at: string;
  direction: 'in' | 'out';
  kind: 'text' | 'reply' | 'reminder' | 'vahta' | 'monitor' | 'plan';
  text: string;
}

export interface MariFeed {
  items: MariItem[];
  last_id: number;
}

export class MariAuthError extends Error {
  constructor() {
    super('Нет доступа');
    this.name = 'MariAuthError';
  }
}

async function request<T>(client: MatrixClient, path: string, init?: RequestInit): Promise<T> {
  const token = client.getAccessToken();
  const res = await fetch(path, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });
  if (res.status === 401) throw new MariAuthError();
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(text || `HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}

export function getSummary(client: MatrixClient): Promise<MariSummary> {
  return request<MariSummary>(client, '/mari/summary');
}

export function getFeed(client: MatrixClient, afterId: number, limit = 50): Promise<MariFeed> {
  const q = new URLSearchParams({ after_id: String(afterId), limit: String(limit) });
  return request<MariFeed>(client, `/mari/feed?${q.toString()}`);
}

export function waitFeed(client: MatrixClient, since: number, timeout = 25): Promise<{ last_id: number }> {
  const q = new URLSearchParams({ since: String(since), timeout: String(timeout) });
  return request<{ last_id: number }>(client, `/mari/wait?${q.toString()}`);
}

export function sendMessage(client: MatrixClient, text: string): Promise<{ items: MariItem[] }> {
  return request<{ items: MariItem[] }>(client, '/mari/message', {
    method: 'POST',
    body: JSON.stringify({ text }),
  });
}

export function setChannel(client: MatrixClient, value: MariChannel): Promise<{ channel: MariChannel }> {
  return request<{ channel: MariChannel }>(client, '/mari/channel', {
    method: 'POST',
    body: JSON.stringify({ value }),
  });
}

export function registerDevice(
  client: MatrixClient,
  device: { app_id: string; pushkey: string; data: Record<string, string> },
): Promise<void> {
  return request<void>(client, '/mari/devices', { method: 'POST', body: JSON.stringify(device) });
}
