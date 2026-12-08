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
  /** уведомлять о мониторинге (иначе записи копятся молча); нет в старом сервере Мари */
  monitor_notify?: boolean;
}

export interface MariItem {
  id: number;
  at: string;
  direction: 'in' | 'out';
  kind: 'text' | 'reply' | 'reminder' | 'vahta' | 'monitor' | 'plan' | 'photo';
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

/** Проверка мониторинга, которая сейчас не работает. */
export interface MonitorDown {
  key: string;
  title: string;
  /** с какого времени (unix, с) */
  since: number | null;
}

export interface MariMonitor {
  /** записи мониторинга, новые первыми */
  items: MariItem[];
  notify: boolean;
  status: { down: MonitorDown[]; last_run: number | null };
}

export function getMonitor(client: MatrixClient, beforeId = 0, limit = 50): Promise<MariMonitor> {
  const q = new URLSearchParams({ before_id: String(beforeId), limit: String(limit) });
  return request<MariMonitor>(client, `/mari/monitor?${q.toString()}`);
}

export function setMonitorNotify(client: MatrixClient, notify: boolean): Promise<{ notify: boolean }> {
  return request<{ notify: boolean }>(client, '/mari/monitor', { method: 'POST', body: JSON.stringify({ notify }) });
}

// ---------- Мари 3.0: главный экран (SPEC Мари 3.0, раздел 3) ----------

/** Режим дня. «session» сервер пока не принимает — появится на этапе 2. */
export type MariMode = 'night' | 'vahta' | 'session' | 'home';

/** Одна задача на сегодня или просроченная (Google Tasks, только чтение). */
export type MariTask = { title: string; due: string | null; overdue: boolean; days_overdue: number };

/** Всё для главного экрана одним запросом: GET /mari/dashboard. Любая часть может прийти пустой. */
export type MariDashboard = {
  mode: Exclude<MariMode, 'session'>;
  counter: { label: string; days: number | null };
  /** Учебная сессия по календарю: null — календарь недоступен; none — события «Сессия» нет. */
  session: { state: 'none' | 'upcoming' | 'active'; days: number | null; first: string | null; last: string | null } | null;
  food: { kcal: number; kcal_goal: number | null; protein: number | null; fat: number | null; carbs: number | null; drafts_kcal: number };
  water: MariWater;
  monitor: {
    level: 'ok' | 'warn' | 'down';
    down: MonitorDown[];
    last_incident_at: string | null;
    /** Что падало в последний раз («Чат chat.redline.surf»), если известно. */
    last_incident_title?: string | null;
    notify: boolean;
    last_run: number | null;
  };
  tasks: { items: MariTask[]; error: string | null };
  phrase: string;
};

/** Вода за день и когда следующее напоминание (ISO UTC или null). */
export type MariWater = { ml: number; goal_ml: number; next_at: string | null };

/** Раскладка модулей вокруг Мари: какой модуль в каком месте экрана. */
export type MariLayout = { slots: { id: string; slot: string }[] };

export function getDashboard(client: MatrixClient): Promise<MariDashboard> {
  return request<MariDashboard>(client, '/mari/dashboard');
}

export function addWater(client: MatrixClient, ml: number): Promise<{ water: MariWater; undo_id: number }> {
  return request(client, '/mari/water', { method: 'POST', body: JSON.stringify({ ml }) });
}

export function undoWater(client: MatrixClient, undoId: number): Promise<{ water: MariWater }> {
  return request(client, '/mari/water/undo', { method: 'POST', body: JSON.stringify({ undo_id: undoId }) });
}

/** Сменить режим. Ошибка сервера (например, «Сессия» до этапа 2) приходит как Error с текстом JSON. */
export function setMode(client: MatrixClient, mode: MariMode): Promise<{ mode: MariDashboard['mode'] }> {
  return request(client, '/mari/mode', { method: 'POST', body: JSON.stringify({ mode }) });
}

export function getLayout(client: MatrixClient): Promise<{ layout: MariLayout | null }> {
  return request(client, '/mari/layout');
}

export function putLayout(client: MatrixClient, layout: MariLayout): Promise<{ layout: MariLayout }> {
  return request(client, '/mari/layout', { method: 'PUT', body: JSON.stringify({ layout }) });
}

/** Фото еды: multipart, поле image. Content-Type не ставим — его с границей задаёт сам браузер. */
export async function sendPhoto(client: MatrixClient, file: Blob): Promise<{ items: MariItem[] }> {
  const token = client.getAccessToken();
  const form = new FormData();
  form.append('image', file, 'photo.jpg');
  const res = await fetch('/mari/photo', {
    method: 'POST',
    body: form,
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (res.status === 401) throw new MariAuthError();
  if (!res.ok) throw new Error(apiError(await res.text().catch(() => ''), res.status));
  return (await res.json()) as { items: MariItem[] };
}

/** Текст ошибки для человека: сервер Мари отвечает {"error": "..."}; иначе — как есть. */
export function apiError(raw: string, status?: number): string {
  try {
    const j = JSON.parse(raw) as { error?: unknown };
    if (typeof j.error === 'string' && j.error) return j.error;
  } catch {
    /* не JSON — вернём текст */
  }
  return raw || (status ? `HTTP ${status}` : 'Ошибка');
}
