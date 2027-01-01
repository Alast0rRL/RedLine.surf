import type { MatrixClient } from 'matrix-js-sdk';

export type RedHeadChannel = 'tg' | 'redline' | 'both';

export interface RedHeadSummary {
  day: string;
  water_ml: number;
  water_goal_ml: number;
  kcal: number;
  kcal_goal: number | null;
  drafts_kcal: number;
  channel: RedHeadChannel;
  text: string;
  /** уведомлять о мониторинге (иначе записи копятся молча); нет в старом сервере RedHead */
  monitor_notify?: boolean;
}

export interface RedHeadItem {
  id: number;
  at: string;
  direction: 'in' | 'out';
  kind: 'text' | 'reply' | 'reminder' | 'vahta' | 'monitor' | 'plan' | 'photo' | 'food' | 'login';
  text: string;
  /** кнопки под сообщением (как inline-кнопки Telegram); null — нет или уже нажали */
  actions?: RedHeadAction[] | null;
  /** картинка к сообщению (например /hex): адрес /mari/media/<имя>, грузится с токеном */
  image?: string | null;
}

export type RedHeadAction = { label: string; action: string };

export interface RedHeadFeed {
  items: RedHeadItem[];
  last_id: number;
}

export class RedHeadAuthError extends Error {
  constructor() {
    super('Нет доступа');
    this.name = 'RedHeadAuthError';
  }
}

export class RedHeadOfflineError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RedHeadOfflineError';
  }
}

/** Ответ сервера 500: живая отправка показывает ошибку, очередь пробует ещё несколько раз. */
export class RedHeadServerError extends Error {}

/** fetch к /mari/*: протухшая сессия Redline ID отвечает 302 на home.redline.surf — это не «нет сети», а нет доступа. */
async function mariFetch(path: string, init: RequestInit): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(path, { ...init, redirect: 'manual' });
  } catch (e) {
    throw netError(e);
  }
  if (res.type === 'opaqueredirect' || res.status === 401) throw new RedHeadAuthError();
  return res;
}

/** Ошибка fetch → короткий текст для человека (не «Failed to fetch»). */
function netError(e: unknown): Error {
  if (e instanceof DOMException && e.name === 'AbortError') return new RedHeadOfflineError('Сервер не ответил, попробуйте ещё раз');
  return new RedHeadOfflineError('Нет связи с RedHead');
}

/** Ответ не 2xx: текст из {"error": "..."} сервера, иначе только код — тело (HTML страницы 502) не показываем. */
async function httpError(res: Response): Promise<Error> {
  const offline = res.status === 502 || res.status === 503 || res.status === 504;
  const Plain = res.status === 500 ? RedHeadServerError : Error;
  try {
    const j = (await res.json()) as { error?: unknown };
    if (typeof j.error === 'string' && j.error) return offline ? new RedHeadOfflineError(j.error) : new Plain(j.error);
  } catch {
    /* не JSON */
  }
  const message = offline ? `Сервер недоступен (${res.status})` : `Ошибка сервера (${res.status})`;
  return offline ? new RedHeadOfflineError(message) : new Plain(message);
}

async function readJson<T>(res: Response): Promise<T> {
  try {
    return (await res.json()) as T;
  } catch {
    throw new Error('Сервер прислал непонятный ответ');
  }
}

async function request<T>(client: MatrixClient, path: string, init?: RequestInit, timeoutMs = 60_000): Promise<T> {
  const token = client.getAccessToken();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  // если вызывающий передал свой сигнал — уважаем его тоже
  const onAbort = () => ctrl.abort();
  if (init?.signal) {
    if (init.signal.aborted) ctrl.abort();
    else init.signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    const res = await mariFetch(path, {
      ...init,
      signal: ctrl.signal,
      headers: {
        'Content-Type': 'application/json',
        ...(init?.headers ?? {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    });
    if (!res.ok) throw await httpError(res);
    return await readJson<T>(res);
  } finally {
    clearTimeout(timer);
    init?.signal?.removeEventListener('abort', onAbort);
  }
}

export function getSummary(client: MatrixClient): Promise<RedHeadSummary> {
  return request<RedHeadSummary>(client, '/mari/summary');
}

export function getFeed(client: MatrixClient, afterId: number, limit = 50): Promise<RedHeadFeed> {
  const q = new URLSearchParams({ after_id: String(afterId), limit: String(limit) });
  return request<RedHeadFeed>(client, `/mari/feed?${q.toString()}`);
}

export function waitFeed(client: MatrixClient, since: number, timeout = 25): Promise<{ last_id: number }> {
  const q = new URLSearchParams({ since: String(since), timeout: String(timeout) });
  // long-poll: ждём дольше, чем сервер держит соединение
  return request<{ last_id: number }>(client, `/mari/wait?${q.toString()}`, undefined, timeout * 1000 + 15_000);
}

/** requestId — для повторов записи еды: сервер с тем же номером не запишет второй раз.
 *  queued — отправка из очереди: если ничего не записалось, сервер ответит 422, а не текстом «Не получилось». */
export function sendMessage(client: MatrixClient, text: string, requestId?: string, at?: string, queued?: boolean): Promise<{ items: RedHeadItem[] }> {
  return request<{ items: RedHeadItem[] }>(client, '/mari/message', {
    method: 'POST',
    body: JSON.stringify({ text, request_id: requestId, at, queued }),
  });
}

export function setChannel(client: MatrixClient, value: RedHeadChannel): Promise<{ channel: RedHeadChannel }> {
  return request<{ channel: RedHeadChannel }>(client, '/mari/channel', {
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

export interface RedHeadMonitor {
  /** записи мониторинга, новые первыми */
  items: RedHeadItem[];
  notify: boolean;
  status: { down: MonitorDown[]; last_run: number | null };
}

export function getMonitor(client: MatrixClient, beforeId = 0, limit = 50): Promise<RedHeadMonitor> {
  const q = new URLSearchParams({ before_id: String(beforeId), limit: String(limit) });
  return request<RedHeadMonitor>(client, `/mari/monitor?${q.toString()}`);
}

export function setMonitorNotify(client: MatrixClient, notify: boolean): Promise<{ notify: boolean }> {
  return request<{ notify: boolean }>(client, '/mari/monitor', { method: 'POST', body: JSON.stringify({ notify }) });
}

// ---------- RedHead 3.0: главный экран (SPEC RedHead 3.0, раздел 3) ----------

/** Режим дня. «session» сервер пока не принимает — появится на этапе 2. */
export type RedHeadMode = 'night' | 'vahta' | 'session' | 'home';

/** Мут напоминаний: on — напоминает; day — молчит до label («до конца дня», «до 10:00»); forever — молчит, пока не включат. */
export type RedHeadMute = { state: 'on' | 'day' | 'forever'; label: string };

/** Одна задача на сегодня или просроченная (Google Tasks, только чтение). */
export type RedHeadTask = { title: string; due: string | null; overdue: boolean; days_overdue: number };

/** Одна ночь: времена «ЧЧ:ММ», длительность в минутах; kaizen — тоже данные часов. */
export type RedHeadNight = {
  start: string;
  end: string;
  minutes: number;
  source: 'watch' | 'manual' | 'kaizen';
  /** null или нет поля — фаз за эту ночь часы не дали */
  quality?: RedHeadSleepQuality | null;
};
export type RedHeadSleepPhase = 'deep' | 'light' | 'rem' | 'awake';
/** Фазы в минутах; stages — [минута от отбоя, длина, фаза], span — от отбоя до подъёма; score — оценка Mi Fitness из 100. */
export type RedHeadSleepQuality = Record<RedHeadSleepPhase, number> & {
  hr: number | null;
  hr_min: number | null;
  spo2: number | null;
  spo2_min: number | null;
  score: number | null;
  span: number;
  stages: [number, number, RedHeadSleepPhase][];
};
/** today — сон, кончившийся сегодня; days_missing — дней с last_day (null — сна не было ни разу). */
export type RedHeadSleep = { today: RedHeadNight | null; last_day: string | null; days_missing: number | null };

/** Всё для главного экрана одним запросом: GET /mari/dashboard. Любая часть может прийти пустой. */
export type RedHeadDashboard = {
  mode: Exclude<RedHeadMode, 'session'>;
  /** Нет у старого сервера — считаем «включены». */
  mute?: RedHeadMute;
  /** Пояс, который прислал телефон: null — ещё не присылал; поля нет у старого сервера. */
  phone_tz?: string | null;
  counter: { label: string; days: number | null };
  /** Учебная сессия по календарю: null — календарь недоступен; none — события «Сессия» нет. */
  session: { state: 'none' | 'upcoming' | 'active'; days: number | null; first: string | null; last: string | null } | null;
  food: { kcal: number; kcal_goal: number | null; protein: number | null; fat: number | null; carbs: number | null; drafts_kcal: number };
  water: RedHeadWater;
  /** Нет у старого сервера; null — не собралось. */
  sleep?: RedHeadSleep | null;
  monitor: {
    level: 'ok' | 'warn' | 'down';
    down: MonitorDown[];
    last_incident_at: string | null;
    /** Что падало в последний раз («Чат chat.redline.surf»), если известно. */
    last_incident_title?: string | null;
    notify: boolean;
    last_run: number | null;
  };
  tasks: { items: RedHeadTask[]; error: string | null };
  phrase: string;
  /** Окно «пора внести еду»: приём, который ждёт записи (нет поля — старый сервер). */
  meal_due?: RedHeadMealDue | null;
  /** Окно цинка/воды на вахте: проверка, по которой уже пришёл наг (нет поля — старый сервер). */
  vahta_due?: RedHeadVahtaDue | null;
  /** Поездки по билетам (нет поля — старый сервер). */
  trips?: Trip[];
};

/** Поездка по билету; depart_at и arrive_at — ISO со смещением, задержка в них уже учтена. */
export type Trip = {
  id: number;
  kind: 'train' | 'flight';
  number: string;
  carriage: string | null;
  seat: string | null;
  from: string;
  to: string;
  depart_at: string;
  arrive_at: string | null;
  delay_min: number;
  /** «/mari/ticket/<id>» */
  ticket_url: string | null;
};

/** Приём пищи для окна поверх экрана: key и day — для ответов «Позже» / «Не ел». */
export type RedHeadMealDue = { key: string; day: string; name: string; at: string };

/** Проверка вахты (цинк/вода) для окна поверх экрана: действия нажимаются как кнопки ленты. */
export type RedHeadVahtaDue = {
  check_id: number;
  kind: 'zinc' | 'water';
  text: string;
  actions: { label: string; action: string }[];
};

/** Вода за день и когда следующее напоминание (ISO UTC или null). */
export type RedHeadWater = { ml: number; goal_ml: number; next_at: string | null };

/** Раскладка модулей вокруг RedHead: какой модуль в каком месте экрана. */
export type RedHeadLayout = { slots: { id: string; slot: string }[] };

export function getDashboard(client: MatrixClient): Promise<RedHeadDashboard> {
  // зависший сервер не должен минуту выглядеть как загрузка
  return request<RedHeadDashboard>(client, '/mari/dashboard', undefined, 20_000);
}

export function addWater(client: MatrixClient, ml: number, requestId?: string, at?: string, queued?: boolean): Promise<{ water: RedHeadWater; undo_id: number }> {
  return request(client, '/mari/water', { method: 'POST', body: JSON.stringify({ ml, request_id: requestId, at, queued }) });
}

export function undoWater(client: MatrixClient, undoId: number): Promise<{ water: RedHeadWater }> {
  return request(client, '/mari/water/undo', { method: 'POST', body: JSON.stringify({ undo_id: undoId }) });
}

/** Отменить воду по номеру запроса: записанную — удалить, ещё не дошедшую — не записывать. */
export function undoQueuedWater(client: MatrixClient, requestId: string): Promise<{ water: RedHeadWater }> {
  return request(client, '/mari/water/undo', { method: 'POST', body: JSON.stringify({ request_id: requestId }) });
}

/** Сменить режим. Ошибка сервера (например, «Сессия» до этапа 2) приходит как Error с его текстом. */
/** «Позже»: окно вернётся через 15 минут. */
export function mealSnooze(client: MatrixClient, due: RedHeadMealDue): Promise<{ ok: true; until: string }> {
  return request(client, '/mari/meal/snooze', { method: 'POST', body: JSON.stringify({ key: due.key, day: due.day }) });
}

/** «Не ел»: окно до следующего приёма не показывать. */
export function mealSkip(client: MatrixClient, due: RedHeadMealDue): Promise<{ ok: true }> {
  return request(client, '/mari/meal/skip', { method: 'POST', body: JSON.stringify({ key: due.key, day: due.day }) });
}

export function setMode(client: MatrixClient, mode: RedHeadMode): Promise<{ mode: RedHeadDashboard['mode'] }> {
  return request(client, '/mari/mode', { method: 'POST', body: JSON.stringify({ mode }) });
}

/** Часовой пояс телефона: по нему идут напоминания. */
export function setPhoneTz(client: MatrixClient, tz: string): Promise<{ tz: string }> {
  return request(client, '/mari/tz', { method: 'POST', body: JSON.stringify({ tz }) });
}

/** Мут напоминаний: day — до конца дня (на ночной смене — до конца смены), forever — бессрочно, off — снять. */
export function setMute(client: MatrixClient, mute: 'day' | 'forever' | 'off'): Promise<{ mute: RedHeadMute }> {
  return request(client, '/mari/mute', { method: 'POST', body: JSON.stringify({ mute }) });
}

export function getLayout(client: MatrixClient): Promise<{ layout: RedHeadLayout | null }> {
  return request(client, '/mari/layout');
}

export function putLayout(client: MatrixClient, layout: RedHeadLayout): Promise<{ layout: RedHeadLayout }> {
  return request(client, '/mari/layout', { method: 'PUT', body: JSON.stringify({ layout }) });
}

/** Фото еды: multipart, поле image. Content-Type не ставим — его с границей задаёт сам браузер. */
export function sendPhoto(client: MatrixClient, file: Blob, requestId?: string, at?: string, queued?: boolean): Promise<{ items: RedHeadItem[] }> {
  return upload(client, '/mari/photo', 'image', file, 'photo.jpg', requestId, at, queued);
}

/** PDF-билет на поезд или самолёт: multipart, поле file; ответ как у фото. */
export function sendTicket(client: MatrixClient, file: File): Promise<{ items: RedHeadItem[] }> {
  return upload(client, '/mari/ticket', 'file', file, file.name || 'ticket.pdf');
}

async function upload(client: MatrixClient, path: string, field: string, file: Blob, name: string, requestId?: string, at?: string, queued?: boolean): Promise<{ items: RedHeadItem[] }> {
  const token = client.getAccessToken();
  const form = new FormData();
  form.append(field, file, name);
  if (requestId !== undefined) form.append('request_id', requestId);
  if (at !== undefined) form.append('at', at);
  if (queued) form.append('queued', '1');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 120_000 /* фото с телефона — дольше */);
  let res: Response;
  try {
    res = await mariFetch(path, {
      method: 'POST',
      body: form,
      signal: ctrl.signal,
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) throw await httpError(res);
  return readJson<{ items: RedHeadItem[] }>(res);
}

/** Текст ошибки для человека: сервер RedHead отвечает {"error": "..."}; иначе — как есть. */
export function apiError(raw: string, status?: number): string {
  try {
    const j = JSON.parse(raw) as { error?: unknown };
    if (typeof j.error === 'string' && j.error) return j.error;
  } catch {
    /* не JSON — вернём текст */
  }
  return raw || (status ? `HTTP ${status}` : 'Ошибка');
}

// ---------- История еды и воды (нажатие на модуль «Еда» / «Вода») ----------

export type RedHeadHistoryKind = 'food' | 'water' | 'sleep';

/** Итог одного дня для полосок недели: ккал, мл или минуты сна. */
export type RedHeadHistoryDay = { day: string; value: number };

export type RedHeadMealItem = { name: string; grams: number | null; qty: string; kcal: number | null };
export type RedHeadMeal = { id: number; time: string; name: string; draft: boolean; kcal: number; items: RedHeadMealItem[] };

export type RedHeadHistory =
  | {
      kind: 'food';
      day: string;
      today: string;
      days: RedHeadHistoryDay[];
      goal_kcal: number | null;
      total: { kcal: number; protein: number; fat: number; carbs: number; drafts_kcal: number };
      meals: RedHeadMeal[];
    }
  | {
      kind: 'water';
      day: string;
      today: string;
      days: RedHeadHistoryDay[];
      goal_ml: number;
      items: { id: number; time: string; ml: number }[];
    }
  | {
      kind: 'sleep';
      day: string;
      today: string;
      days: RedHeadHistoryDay[];
      goal_min: number;
      goal_max: number;
      night: RedHeadNight | null;
      /** среднее по фазам за 30 дней до этой ночи; null — данных мало */
      usual?: Record<RedHeadSleepPhase, number> | null;
      last_day: string | null;
    };

/** История за день (по умолчанию — сегодня) и итоги 7 дней по этот день включительно. */
export function getHistory(client: MatrixClient, kind: RedHeadHistoryKind, day?: string): Promise<RedHeadHistory> {
  const q = new URLSearchParams({ kind });
  if (day) q.set('day', day);
  return request<RedHeadHistory>(client, `/mari/history?${q.toString()}`);
}

// ---------- Кнопки под сообщениями, заметки, картинки ----------

/** Нажать кнопку под сообщением: сервер выполняет действие и снимает кнопки с item_id.
 *  409 — действие уже не актуально (кнопку нажали раньше или событие закрыто). */
export function doAction(client: MatrixClient, itemId: number, action: string): Promise<{ items: RedHeadItem[]; cleared: number }> {
  return request(client, '/mari/action', { method: 'POST', body: JSON.stringify({ item_id: itemId, action }) });
}

/** Заметка в Obsidian с файлами: multipart, поля text и file (до 10 файлов по 20 МБ). */
export async function sendNote(client: MatrixClient, text: string, files: File[], requestId?: string, at?: string, queued?: boolean): Promise<{ ok: true; note: string; items?: RedHeadItem[] }> {
  const token = client.getAccessToken();
  const form = new FormData();
  if (text) form.append('text', text);
  for (const f of files) form.append('file', f, f.name);
  if (requestId !== undefined) form.append('request_id', requestId);
  if (at !== undefined) form.append('at', at);
  if (queued) form.append('queued', '1');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 300_000 /* до 10 файлов по 20 МБ */);
  let res: Response;
  try {
    res = await mariFetch('/mari/note', { method: 'POST', body: form, signal: ctrl.signal, headers: token ? { Authorization: `Bearer ${token}` } : {} });
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) throw await httpError(res);
  return readJson<{ ok: true; note: string; items?: RedHeadItem[] }>(res);
}

/** Картинка ленты: <img> не умеет слать токен, поэтому берём файл fetch'ем и отдаём blob-адрес. */
export async function fetchMedia(client: MatrixClient, url: string): Promise<string> {
  const token = client.getAccessToken();
  const res = await mariFetch(url, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  if (!res.ok) throw await httpError(res);
  return URL.createObjectURL(await res.blob());
}

/** Задержать поездку или удалить её; в ответе — все поездки. */
export function tripAction(client: MatrixClient, body: { id: number; action: 'delay'; minutes: number } | { id: number; action: 'delete' }): Promise<{ trips: Trip[] }> {
  return request(client, '/mari/trip', { method: 'POST', body: JSON.stringify(body) });
}

/** PDF билета (с токеном, как картинки ленты). */
export async function fetchTicket(client: MatrixClient, url: string): Promise<Response> {
  const token = client.getAccessToken();
  const res = await mariFetch(url, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  if (!res.ok) throw await httpError(res);
  return res;
}
