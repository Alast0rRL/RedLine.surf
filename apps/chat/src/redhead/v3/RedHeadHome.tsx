import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { MatrixClient } from 'matrix-js-sdk';
import { postToParent } from '../../lib/embed';
import { useRedHeadClient, useRedHeadEmbedded, useRedHeadStandalone } from '../clientContext';
import { navigate } from '../../hooks/useHashRoute';
import { Button, Icon, toast } from '../../components/ui';
import { ExtraIcon } from '../../components/extraIcons';
import {
  RedHeadAuthError,
  addWater,
  apiError,
  getDashboard,
  getLayout,
  putLayout,
  setMode,
  setMute,
  undoWater,
  type RedHeadDashboard,
  type RedHeadLayout,
  type RedHeadMode,
  type RedHeadTask,
  type RedHeadWater,
} from '../api';
import { clearNativeWaterReminder } from '../../lib/native';
import { useRedHeadPush } from '../usePush';
import { NoAccess } from '../NoAccess';
import { TripCards } from '../TripCards';
import { saveTrips } from '../trips';
import { MealPromptModal } from './MealPromptModal';
import { VahtaPromptModal } from './VahtaPromptModal';
import { LoginConfirmModal } from './LoginConfirmModal';
import { HistoryModal, dayMonth } from './HistoryModal';
import { QUEUED_TEXT, cancelWater, sendOrQueue } from '../outbox';
import { OutboxBlock } from '../OutboxBlock';
import { OPEN_SIDE_MENU } from '../../lib/sideMenu';
import './rh3.css';

/*
 * Главный экран помощницы RedHead — бывшая RedHead 3.0 (SPEC RedHead 3.0, раздел 3; имя сменил владелец
 * 08.12.2026). Сверху режим (выпадающий список) и счётчики «до дома / до вахты» и «до сессии»,
 * под ними — модули ровной сеткой в две колонки (фраза RedHead — последней строкой);
 * внизу — кнопка микрофона и кнопка чата. Фон и цвета — общие для мессенджера (линии и волны, светлая/тёмная тема).
 * Модули можно переставлять и прятать (режим правки — кнопка с карандашом); раскладка хранится
 * на сервере RedHead (PUT /mari/layout) и одинакова на телефоне и в браузере.
 */

/** Места на сцене: над головой, по три с каждой стороны от RedHead и две широкие полосы под ней. */
const SLOTS = ['top', 'tl', 'tr', 'ml', 'mr', 'bl', 'br', 'w1', 'w2'] as const;
type Slot = (typeof SLOTS)[number];
/** Широкие места: туда помещается подробный список задач; узкие — у плеч RedHead. */
const WIDE: ReadonlySet<Slot> = new Set(['top', 'w1', 'w2']);

/** Модули первой версии (SPEC 3.3) и сон. Новые (здоровье, умный дом) добавятся сюда же. */
const MODULES = {
  phrase: 'Фраза RedHead',
  food: 'Еда',
  water: 'Вода',
  water250: '+250 мл',
  sleep: 'Сон',
  monitor: 'Мониторинг',
  tasks: 'Задачи',
} as const;
type ModuleId = keyof typeof MODULES;

const DEFAULT_LAYOUT: Record<ModuleId, Slot | null> = {
  phrase: 'top',
  food: 'tl',
  water: 'tr',
  water250: 'mr',
  sleep: 'bl',
  monitor: 'ml', // выше, слева от RedHead — просьба владельца 08.12.2026
  tasks: 'w1',
};

/** Режимы дня — пункты выпадающего списка вверху (владелец: «выпадающий список, а не желейный переключатель»).
 *  «Сессии» тут нет: сервер вручную её не включает, она приходит из календаря. */
const MODE_OPTIONS: { id: RedHeadMode; label: string }[] = [
  { id: 'night', label: 'Ночная вахта' },
  { id: 'vahta', label: 'Вахта' },
  { id: 'home', label: 'Дом' },
];


const DASHBOARD_REFRESH_MS = 60_000; // данные экрана обновляются раз в минуту и при возврате в приложение
const UNDO_MS = 6_000; // сколько висит плашка «Записано · Отменить»

type Placement = Record<ModuleId, Slot | null>;

/** Раскладка с сервера → какой модуль где. Неизвестные модули и места отбрасываются. */
function fromServer(layout: RedHeadLayout | null): Placement {
  if (!layout || !Array.isArray(layout.slots)) return { ...DEFAULT_LAYOUT };
  const out = Object.fromEntries(Object.keys(MODULES).map((k) => [k, null])) as Placement;
  for (const { id, slot } of layout.slots) {
    if (id in MODULES && (SLOTS as readonly string[]).includes(slot)) out[id as ModuleId] = slot as Slot;
  }
  return out;
}

function toServer(p: Placement): RedHeadLayout {
  return {
    slots: (Object.entries(p) as [ModuleId, Slot | null][])
      .filter(([, s]) => s !== null)
      .map(([id, slot]) => ({ id, slot: slot as Slot })),
  };
}

/** В сохранённых раскладках модуля «Сон» нет: один раз на устройстве ставим его сами, дальше скрытие уважаем. */
const SLEEP_PLACED_KEY = 'rh.sleepPlaced';
function sleepPlaced(): boolean {
  try {
    return localStorage.getItem(SLEEP_PLACED_KEY) === '1';
  } catch {
    return true; // без localStorage «один раз» не запомнить — раскладку не трогаем
  }
}
function markSleepPlaced(): void {
  try {
    localStorage.setItem(SLEEP_PLACED_KEY, '1');
  } catch {
    /* нет места — поставим ещё раз */
  }
}

const plural = (n: number, one: string, few: string, many: string): string => {
  const a = Math.abs(n) % 100;
  const b = a % 10;
  if (a > 10 && a < 20) return many;
  if (b === 1) return one;
  if (b >= 2 && b <= 4) return few;
  return many;
};

/** «через 35 мин» / «через 2 ч 10 мин» / «сейчас» — до следующего напоминания о воде. */
function untilText(iso: string | null, now: number): string | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  const min = Math.round((t - now) / 60_000);
  if (min <= 0) return 'сейчас';
  if (min < 60) return `через ${min} мин`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `через ${h} ч ${m} мин` : `через ${h} ч`;
}

/** «3 ч назад» / «вчера» — давность последней аварии в мониторинге. */
function agoText(iso: string | null, now: number): string {
  if (!iso) return '';
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '';
  const min = Math.max(1, Math.round((now - t) / 60_000));
  if (min < 60) return `${min} мин назад`;
  const h = Math.round(min / 60);
  return h < 24 ? `${h} ч назад` : 'больше суток назад';
}

/** «Чат chat.redline.surf» → «Чат»: в маленьком облачке адреса не нужны (полные — в разделе мониторинга). */
function shortTitle(title: string): string {
  const short = title
    .replace(/\(?\b[\w-]+(\.[\w-]+)+(:\d+)?\)?/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return short || title;
}

/**
 * Фраза над головой. Срочное экран говорит сам, по свежим данным, а не повтором старого напоминания
 * (раньше «😤 Вода! Сейчас.» висело часами рядом с «пить через 8 мин»): лежит сервер → пора воды →
 * ответ RedHead за последние полчаса или приветствие (их даёт сервер в data.phrase).
 */
function phraseText(d: RedHeadDashboard, now: number): string {
  if (d.monitor.level === 'down' && d.monitor.down.length) return `${shortTitle(d.monitor.down[0].title)} лежит — слежу`;
  if (untilText(d.water.next_at, now) === 'сейчас') return 'Пора выпить воды';
  return d.phrase;
}

/** Фраза, уже напечатанная целиком: при возврате на главный экран не печатаем её заново. */
let typedText = '';

/** Фраза «печатается», как будто RedHead её сейчас говорит; при «меньше движения» — сразу целиком. */
function Typed({ text }: { text: string }) {
  const [n, setN] = useState(() => (text === typedText ? text.length : 0));
  useEffect(() => {
    if (text === typedText || (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches)) {
      setN(text.length);
      return;
    }
    setN(0);
    const id = window.setInterval(() => {
      setN((v) => {
        if (v >= text.length) {
          typedText = text;
          window.clearInterval(id);
          return v;
        }
        return v + 1;
      });
    }, 28);
    return () => window.clearInterval(id);
  }, [text]);
  return (
    <span className="rh3-typed" aria-label={text}>
      <span aria-hidden="true">{text.slice(0, n)}</span>
      <span className={`rh3-caret${n >= text.length ? ' is-done' : ''}`} aria-hidden="true" />
    </span>
  );
}

const liters = (ml: number): string => `${(ml / 1000).toFixed(ml % 1000 === 0 ? 0 : 1).replace('.', ',')} л`;

const clock = (min: number): string => `${Math.floor(min / 60)}:${String(min % 60).padStart(2, '0')}`;

/** Кольцо прогресса: доля value/goal, цвет — через CSS-класс модуля. */
function Ring({ value, goal, children }: { value: number; goal: number | null; children?: ReactNode }) {
  const r = 22;
  const len = 2 * Math.PI * r;
  const frac = goal && goal > 0 ? Math.min(1, value / goal) : 0;
  return (
    <span className="rh3-ring">
      <svg viewBox="0 0 52 52" aria-hidden="true">
        <circle className="rh3-ring__bg" cx="26" cy="26" r={r} />
        <circle
          className="rh3-ring__fg"
          cx="26"
          cy="26"
          r={r}
          strokeDasharray={`${(frac * len).toFixed(1)} ${len.toFixed(1)}`}
          transform="rotate(-90 26 26)"
        />
      </svg>
      <span className="rh3-ring__mid">{children}</span>
    </span>
  );
}

function taskDue(t: RedHeadTask): string {
  if (t.overdue) return `просрочено ${t.days_overdue} ${plural(t.days_overdue, 'день', 'дня', 'дней')}`;
  return t.due ? 'сегодня' : 'без срока';
}

/** Длинный список задач свёрнут до пяти; раскрыл — помним. */
const TASKS_SHOWN = 5;
const TASKS_KEY = 'rh.tasksOpen';
function readTasksOpen(): boolean {
  try {
    return localStorage.getItem(TASKS_KEY) === '1';
  } catch {
    return false;
  }
}

/** Закрытое крестиком окно вахты не всплывает снова по той же проверке 15 минут. */
const VAHTA_KEY = 'rh.vahtaDismissed';
const VAHTA_QUIET_MS = 15 * 60_000;
type Dismissed = { id: number; at: number } | null;
function readDismissed(): Dismissed {
  try {
    return JSON.parse(sessionStorage.getItem(VAHTA_KEY) ?? 'null') as Dismissed;
  } catch {
    return null;
  }
}

/** Последний dashboard в localStorage: экран сразу рисует прошлые цифры, свежие приходят следом
 *  (иначе при медленной сети секунды видны пустые блоки «…»). Окна еды и вахты из кэша не открываем. */
const CACHE_KEY = 'rh.dashboard';
function readCache(): RedHeadDashboard | null {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    return raw ? { ...(JSON.parse(raw) as RedHeadDashboard), meal_due: null, vahta_due: null } : null;
  } catch {
    return null;
  }
}

/** Раскладка тоже из кэша — иначе блоки на глазах переезжают с мест по умолчанию на свои. */
const LAYOUT_KEY = 'rh.layout';
function readLayoutCache(): Placement {
  try {
    return fromServer(JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? 'null') as RedHeadLayout | null);
  } catch {
    return { ...DEFAULT_LAYOUT };
  }
}
function writeLayoutCache(layout: RedHeadLayout | null): void {
  try {
    localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout));
  } catch {
    /* нет места — не страшно */
  }
}

/** Фоновая загрузка при старте приложения (владелец, 09.12.2026): экран RedHead открывается
 *  уже с цифрами. Ошибки молча: откроет экран — загрузит сам и покажет, что не так. */
export async function prefetchRedHead(client: MatrixClient): Promise<void> {
  try {
    const d = await getDashboard(client);
    if (Array.isArray(d.trips)) saveTrips(client, d.trips);
    localStorage.setItem(CACHE_KEY, JSON.stringify(d));
  } catch {
    /* сеть или нет доступа — не страшно */
  }
}

/** Вошли по push о воде — окно еды само не всплывает до конца этого посещения (пока страницу не свернули). */
let mealAutoOff = false;
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') mealAutoOff = false;
  });
}

/** route — маршрут экрана: route.open из уведомления сразу открывает историю воды или еды. */
export function RedHeadHome({ route }: { route?: { name: 'redhead'; open?: 'food' | 'water' | 'sleep' } } = {}) {
  const client = useRedHeadClient();
  const standalone = useRedHeadStandalone();
  const embedded = useRedHeadEmbedded();
  useRedHeadPush(client);
  const [data, setData] = useState<RedHeadDashboard | null>(readCache);
  const [authError, setAuthError] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [mode, setModeState] = useState<RedHeadMode | null>(() => readCache()?.mode ?? null);
  const [place, setPlace] = useState<Placement>(readLayoutCache);
  const [editing, setEditing] = useState(false);
  const [tasksOpen, setTasksOpen] = useState(readTasksOpen);
  const toggleTasks = () => {
    try {
      localStorage.setItem(TASKS_KEY, tasksOpen ? '' : '1');
    } catch {
      /* нет места — не страшно */
    }
    setTasksOpen(!tasksOpen);
  };
  const [picked, setPicked] = useState<ModuleId | null>(null);
  const [undo, setUndo] = useState<{ id: number | string; text: string } | null>(null);
  const [waterBusy, setWaterBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const undoTimer = useRef(0);
  // окно «пора внести еду»: после ответа прячем его сразу, не дожидаясь нового dashboard
  const [mealHidden, setMealHidden] = useState<string | null>(null);
  // окно цинка/воды на вахте: после закрытия та же проверка молчит 15 минут
  const [vahtaOff, setVahtaOff] = useState<Dismissed>(readDismissed);
  const dismissVahta = (id: number) => {
    const next = { id, at: Date.now() };
    try {
      sessionStorage.setItem(VAHTA_KEY, JSON.stringify(next));
    } catch {
      /* нет места — запомним до перезагрузки */
    }
    setVahtaOff(next);
  };
  // история еды, воды или сна — по нажатию на модуль
  const [history, setHistory] = useState<'food' | 'water' | 'sleep' | null>(null);
  // Нажали на уведомление (#/redhead/water, food, sleep): открыть нужный раздел. Зависим от объекта
  // маршрута — повторное нажатие на такое же уведомление даёт новый объект и снова открывает окно.
  // Адрес сразу возвращаем на #/redhead, чтобы перезагрузка не открывала окно ещё раз.
  // «Пора внести еду»: если ждёт окно приёма — оно и откроется само, историю поверх не кладём.
  // Открыли историю (приём ещё не загружен) — окно приёма в это посещение само не всплывает.
  useEffect(() => {
    const open = route?.open;
    if (!open) return;
    navigate.replace('#/redhead');
    mealAutoOff = !(open === 'food' && data?.meal_due);
    if (open === 'food') setMealHidden(null);
    setHistory(open === 'food' && data?.meal_due ? null : open);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [route]);

  // ---------- загрузка данных экрана ----------
  // Ответы приходят не по порядку: берём только самый свежий запрос и только если после его отправки
  // мы ничего не меняли сами. Пока изменение в пути, dashboard не применяем — после него перечитаем.
  const loadSeq = useRef(0);
  const mutating = useRef(0);
  const beginMutation = () => {
    mutating.current += 1;
    loadSeq.current += 1;
    return () => {
      mutating.current -= 1;
      loadSeq.current += 1;
    };
  };

  // раскладка: один раз за открытие экрана; не загрузилась — повторим вместе с dashboard
  const layoutAsked = useRef(false);
  const loadLayout = useCallback(() => {
    if (layoutAsked.current) return;
    layoutAsked.current = true;
    getLayout(client).then(
      (r) => {
        let layout = r.layout;
        const placed = fromServer(layout);
        if (!sleepPlaced()) {
          const used = new Set(Object.values(placed));
          const slot = placed.sleep ? undefined : (['bl', ...SLOTS] as Slot[]).find((s) => !WIDE.has(s) && !used.has(s));
          if (slot) {
            placed.sleep = slot;
            layout = toServer(placed);
            // флаг — только после сохранения: иначе при сбое модуль пропал бы со следующим открытием
            putLayout(client, layout).then(markSleepPlaced, () => {});
          } else markSleepPlaced();
        }
        writeLayoutCache(layout);
        setPlace(placed);
      },
      () => {
        layoutAsked.current = false;
      },
    );
  }, [client]);

  // кэш повторяет экран: вода из истории и мут не должны «откатываться» при следующем открытии
  useEffect(() => {
    if (!data) return;
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify(data));
    } catch {
      /* нет места — не страшно */
    }
  }, [data]);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    const stale = () => seq !== loadSeq.current || mutating.current > 0;
    try {
      const d = await getDashboard(client);
      if (stale()) return;
      setData(d);
      if (Array.isArray(d.trips)) saveTrips(client, d.trips);
      if (!d.meal_due) setMealHidden(null);
      setModeState(d.mode);
      setAuthError(false);
      setLoadError(null);
      loadLayout();
    } catch (e) {
      if (stale()) return;
      if (e instanceof RedHeadAuthError) setAuthError(true);
      else setLoadError(apiError(e instanceof Error ? e.message : ''));
    }
    setNow(Date.now());
  }, [client, loadLayout]);

  useEffect(() => {
    void load();
    loadLayout();
    const timer = window.setInterval(() => void load(), DASHBOARD_REFRESH_MS);
    const onVis = () => document.visibilityState === 'visible' && void load();
    document.addEventListener('visibilitychange', onVis);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [load, loadLayout]);

  // сеть вернулась — перечитываем; вернулись в окно после входа — проверяем доступ заново
  const authRef = useRef(authError);
  authRef.current = authError;
  useEffect(() => {
    const onOnline = () => void load();
    const onFocus = () => authRef.current && void load();
    window.addEventListener('online', onOnline);
    window.addEventListener('focus', onFocus);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('focus', onFocus);
    };
  }, [load]);

  useEffect(() => () => window.clearTimeout(undoTimer.current), []);

  /** 401 на любом действии: показываем «Нет доступа» с кнопкой «Войти», окна убираем. */
  const onAuth = () => {
    setAuthError(true);
    setHistory(null);
  };
  const failed = (e: unknown, text: string) => {
    if (e instanceof RedHeadAuthError) onAuth();
    else toast(text, { variant: 'error' });
  };

  // ---------- действия ----------
  const onMode = async (next: RedHeadMode) => {
    const prev = mode;
    setModeState(next); // капля едет сразу, сервер догоняет
    const done = beginMutation();
    try {
      const r = await setMode(client, next);
      setModeState(r.mode);
    } catch (e) {
      setModeState(prev);
      failed(e, apiError(e instanceof Error ? e.message : ''));
    } finally {
      done();
      void load();
    }
  };

  const onMute = async (next: 'on' | 'day' | 'forever') => {
    const prev = data?.mute;
    setData((d) => (d ? { ...d, mute: { state: next, label: next === 'day' ? 'до конца дня' : next === 'on' ? 'Включены' : 'Выключены' } } : d));
    const done = beginMutation();
    try {
      const r = await setMute(client, next === 'on' ? 'off' : next);
      setData((d) => (d ? { ...d, mute: r.mute } : d));
      toast(r.mute.state === 'on' ? 'Напоминания снова включены' : `RedHead молчит ${r.mute.state === 'day' ? r.mute.label : 'до включения'}`);
    } catch (e) {
      setData((d) => (d ? { ...d, mute: prev } : d));
      failed(e, apiError(e instanceof Error ? e.message : ''));
    } finally {
      done();
      void load();
    }
  };

  const setWater = (w: RedHeadWater) => {
    loadSeq.current += 1; // запрошенное раньше уже устарело
    setData((d) => (d ? { ...d, water: w } : d));
  };

  // ref, а не только state: двойное касание успевало отправить два запроса до перерисовки
  // (в базе две записи по 250 мл в одну секунду, баг из бота 14.12.2026)
  const waterLock = useRef(false);
  const onWater250 = async () => {
    if (waterBusy || waterLock.current) return;
    waterLock.current = true;
    setWaterBusy(true);
    const done = beginMutation();
    try {
      const r = await sendOrQueue(client, { kind: 'water', payload: { ml: 250 } }, (id, at) => addWater(client, 250, id, at));
      if (!r.queued) setWater(r.result.water);
      clearNativeWaterReminder();
      setNow(Date.now());
      window.clearTimeout(undoTimer.current);
      setUndo(r.queued ? { id: r.id, text: QUEUED_TEXT } : { id: r.result.undo_id, text: 'Записано +250 мл' });
      undoTimer.current = window.setTimeout(() => setUndo(null), UNDO_MS);
    } catch (e) {
      failed(e, apiError(e instanceof Error ? e.message : '', 0) || 'Не удалось записать воду');
    } finally {
      done();
      // и всё остальное с сервера; при ошибке запрос мог дойти, а ответ — потеряться
      void load();
      waterLock.current = false;
      setWaterBusy(false);
    }
  };

  const onUndo = async () => {
    if (!undo) return;
    const id = undo.id;
    setUndo(null);
    window.clearTimeout(undoTimer.current);
    const done = beginMutation();
    try {
      if (typeof id === 'string') await cancelWater(client, id); // сводку перечитает load() ниже
      else setWater((await undoWater(client, id)).water);
      toast('Отменено');
    } catch (e) {
      failed(e, apiError(e instanceof Error ? e.message : ''));
    } finally {
      done();
      void load();
    }
  };

  // ---------- режим правки раскладки ----------
  // Нажал модуль — он выбран; нажал другое место — модуль переезжает туда (занятое место — обмен).
  const onSlotTap = (slot: Slot) => {
    if (!editing) return;
    const here = (Object.keys(place) as ModuleId[]).find((m) => place[m] === slot) ?? null;
    if (!picked) {
      if (here) setPicked(here);
      return;
    }
    if (picked === here) {
      setPicked(null);
      return;
    }
    if (picked === 'tasks' && !WIDE.has(slot)) {
      toast('Задачи помещаются только в широкие места: над RedHead или под ней');
      return;
    }
    if (here === 'tasks' && !WIDE.has(place[picked] ?? 'top')) {
      toast('Задачи помещаются только в широкие места: над RedHead или под ней');
      return;
    }
    setPlace((p) => {
      const next = { ...p };
      if (here) next[here] = p[picked];
      next[picked] = slot;
      return next;
    });
    setPicked(null);
  };

  const hide = (m: ModuleId) => {
    setPlace((p) => ({ ...p, [m]: null }));
    setPicked(null);
  };

  const show = (m: ModuleId) => {
    const used = new Set(Object.values(place));
    const free = SLOTS.filter((s) => !used.has(s) && (m !== 'tasks' || WIDE.has(s)));
    if (!free.length) {
      toast('Нет свободного места — сначала уберите другой модуль');
      return;
    }
    setPlace((p) => ({ ...p, [m]: free[0] }));
  };

  const startEdit = () => {
    setEditing(true);
  };

  const finishEdit = async () => {
    setEditing(false);
    setPicked(null);
    try {
      await putLayout(client, toServer(place));
      writeLayoutCache(toServer(place));
    } catch (e) {
      toast(`Раскладка не сохранилась: ${apiError(e instanceof Error ? e.message : '')}`, { variant: 'error' });
    }
  };

  const resetLayout = () => {
    setPlace({ ...DEFAULT_LAYOUT });
    setPicked(null);
  };

  // ---------- модули ----------
  const renderModule = (m: ModuleId): ReactNode => {
    if (!data) return <div className="rh3-thought rh3-thought--loading">{loadError ? '—' : '…'}</div>;
    switch (m) {
      case 'phrase':
        return (
          <div className="rh3-thought rh3-thought--phrase">
            <span className="rh3-thought__who">RedHead</span>
            <Typed text={phraseText(data, now)} />
          </div>
        );
      case 'food':
        return (
          <div
            className="rh3-thought rh3-thought--food"
            role={editing ? undefined : 'button'}
            tabIndex={editing ? undefined : 0}
            onClick={() => !editing && setHistory('food')}
            onKeyDown={(e) => !editing && e.key === 'Enter' && setHistory('food')}
          >
            <Ring value={data.food.kcal} goal={data.food.kcal_goal}>{data.food.kcal}</Ring>
            <span className="rh3-thought__text">
              <span className="rh3-thought__label">Еда</span>
              <span className="rh3-thought__sub">из {data.food.kcal_goal ?? '—'} ккал</span>
            </span>
          </div>
        );
      case 'water': {
        const until = untilText(data.water.next_at, now);
        return (
          <div
            className="rh3-thought rh3-thought--water"
            role={editing ? undefined : 'button'}
            tabIndex={editing ? undefined : 0}
            onClick={() => !editing && setHistory('water')}
            onKeyDown={(e) => !editing && e.key === 'Enter' && setHistory('water')}
          >
            <Ring value={data.water.ml} goal={data.water.goal_ml}>{liters(data.water.ml)}</Ring>
            <span className="rh3-thought__text">
              <span className="rh3-thought__label">Вода</span>
              <span className="rh3-thought__sub">{until ? `пить ${until}` : `цель ${liters(data.water.goal_ml)}`}</span>
            </span>
          </div>
        );
      }
      case 'sleep': {
        const sleep = data.sleep;
        const night = sleep?.today;
        const sub = night
          ? `${night.start}–${night.end}`
          : sleep?.last_day && (sleep.days_missing ?? 0) >= 2
            ? `нет данных с ${dayMonth(sleep.last_day)}`
            : 'за сегодня нет';
        return (
          <div
            className="rh3-thought rh3-thought--sleep"
            role={editing ? undefined : 'button'}
            tabIndex={editing ? undefined : 0}
            onClick={() => !editing && setHistory('sleep')}
            onKeyDown={(e) => !editing && e.key === 'Enter' && setHistory('sleep')}
          >
            <Ring value={night?.minutes ?? 0} goal={420}>{night ? clock(night.minutes) : '—'}</Ring>
            <span className="rh3-thought__text">
              <span className="rh3-thought__label">Сон</span>
              <span className="rh3-thought__sub">{sub}</span>
            </span>
          </div>
        );
      }
      case 'water250':
        return (
          <button
            type="button"
            className="rh3-water250"
            disabled={editing || waterBusy}
            onClick={(e) => {
              e.stopPropagation();
              void onWater250();
            }}
            aria-label="Добавить 250 мл воды"
          >
            <span className="rh3-water250__plus">+250</span>
            <span className="rh3-water250__unit">мл воды</span>
          </button>
        );
      case 'monitor': {
        const mon = data.monitor;
        // Пишем только когда есть что сказать: лежит сейчас или падало за сутки. Всё в порядке — один
        // зелёный колокольчик. Перечёркнутый колокольчик — уведомления о падениях выключены.
        const what = mon.last_incident_title ? `${shortTitle(mon.last_incident_title)} ` : '';
        const text =
          mon.level === 'down'
            ? `${mon.down.length > 1 ? `Лежат ${mon.down.length}` : 'Лежит'}: ${mon.down.map((d) => shortTitle(d.title)).join(', ')}`
            : mon.level === 'warn'
              ? `Падал ${what}${agoText(mon.last_incident_at, now)}`
              : null;
        return (
          <div
            className={`rh3-thought rh3-thought--monitor is-${mon.level}`}
            role={editing ? undefined : 'button'}
            tabIndex={editing ? undefined : 0}
            onClick={() => !editing && navigate.redheadMonitor()}
            onKeyDown={(e) => !editing && e.key === 'Enter' && navigate.redheadMonitor()}
          >
            <span className="rh3-bell" aria-label={mon.notify ? 'Уведомления о падениях включены' : 'Уведомления о падениях выключены'}>
              {mon.notify ? <Icon name="bell" /> : <ExtraIcon name="bellOff" size={20} />}
            </span>
            <span className="rh3-thought__text">
              <span className="rh3-thought__label">Мониторинг</span>
              {text && <span className="rh3-thought__sub">{text}</span>}
            </span>
          </div>
        );
      }
      case 'tasks':
        return (
          <div className="rh3-thought rh3-thought--tasks">
            <div className="rh3-tasks__head">
              <span className="rh3-thought__label">Задачи на сегодня</span>
              <span className="rh3-thought__sub">{data.tasks.items.length || ''}</span>
            </div>
            {data.tasks.error ? (
              <div className="rh3-thought__sub">{data.tasks.error}</div>
            ) : data.tasks.items.length === 0 ? (
              <div className="rh3-thought__sub">На сегодня задач нет</div>
            ) : (
              <ul className="rh3-tasks">
                {data.tasks.items.slice(0, tasksOpen ? undefined : TASKS_SHOWN).map((t, i) => (
                  <li key={`${t.title}-${i}`} className={t.overdue ? 'is-overdue' : undefined}>
                    <span className="rh3-tasks__title">{t.title}</span>
                    <span className="rh3-tasks__due">{taskDue(t)}</span>
                  </li>
                ))}
              </ul>
            )}
            {!data.tasks.error && data.tasks.items.length > TASKS_SHOWN && (
              <Button variant="ghost" size="sm" aria-expanded={tasksOpen} onClick={toggleTasks}>
                {tasksOpen ? 'Свернуть' : `Ещё ${data.tasks.items.length - TASKS_SHOWN}`}
              </Button>
            )}
          </div>
        );
    }
  };

  const bySlot = (slot: Slot): ModuleId | null => (Object.keys(place) as ModuleId[]).find((m) => place[m] === slot) ?? null;
  const hidden = (Object.keys(MODULES) as ModuleId[]).filter((m) => place[m] === null);

  /** Порядок мест в сетке сверху вниз: пары по две колонки, потом широкие, фраза её — последней строкой. */
  const GRID_ORDER: Slot[] = ['tl', 'tr', 'ml', 'mr', 'bl', 'br', 'w1', 'w2', 'top'];
  const visibleHalves = GRID_ORDER.filter((sl) => !WIDE.has(sl) && (editing || bySlot(sl)));
  // нечётное число половинок — последняя растягивается на всю строку, без дыры справа
  const soloSlot = visibleHalves.length % 2 === 1 ? visibleHalves[visibleHalves.length - 1] : null;

  const slotEl = (slot: Slot) => {
    const m = bySlot(slot);
    if (!m && !editing) return null;
    return (
      <div
        key={slot}
        className={`rh3-slot rh3-slot--${slot}${WIDE.has(slot) || slot === soloSlot ? ' is-wide' : ''}${m ? '' : ' is-empty'}${editing ? ' is-editing' : ''}${picked && picked === m ? ' is-picked' : ''}`}
        onClick={() => onSlotTap(slot)}
      >
        {m ? renderModule(m) : <span className="rh3-slot__hint">{picked ? 'сюда' : ''}</span>}
        {editing && m && (
          <button
            type="button"
            className="rh3-slot__hide"
            aria-label={`Убрать «${MODULES[m]}»`}
            onClick={(e) => {
              e.stopPropagation();
              hide(m);
            }}
          >
            <Icon name="close" />
          </button>
        )}
      </div>
    );
  };

  // ---------- счётчик под режимом ----------
  const days = (n: number) => `${n} ${plural(n, 'день', 'дня', 'дней')}`;
  // на вахте без вахт в календаре «до вахты: нет данных» ни о чём не говорит — не показываем
  const noCounter = !!data && data.counter.days === null && data.counter.label === 'до вахты' && mode !== 'home';
  const counter = data && !noCounter
    ? data.counter.days === null
      ? `${data.counter.label}: нет данных календаря`
      : `${data.counter.label} ${days(data.counter.days)}`
    : '';
  // «До сессии» — во всех режимах (SPEC 4.1); идёт сессия — «до конца сессии». Нет события — просим создать.
  const session = data?.session;
  const sessionText =
    !session ? '' : session.state === 'none' ? 'сессии нет в календаре'
      : session.state === 'active' ? `до конца сессии ${days(session.days ?? 0)}`
        : `до сессии ${days(session.days ?? 0)}`;

  const muteState = data?.mute?.state ?? 'on';

  return (
    <section className="pane pane--room rh3" aria-label="RedHead">
      <header className="topbar topbar--room rh3-top">
        {(!standalone || embedded) && (
          <Button variant="ghost" icon aria-label="Меню" onClick={() => (embedded ? postToParent({ type: 'rl:open-side-menu' }) : window.dispatchEvent(new Event(OPEN_SIDE_MENU)))}>
            <Icon name="menu" />
          </Button>
        )}
        <span className="topbar__title rh3-title">
          <span className="topbar__name rh3-logo">
            Red<b>Head</b>
          </span>
        </span>
        <Button
          variant="ghost"
          icon
          aria-label={editing ? 'Готово' : 'Настроить экран'}
          aria-pressed={editing}
          onClick={() => (editing ? void finishEdit() : startEdit())}
        >
          <Icon name={editing ? 'check' : 'settings'} />
        </Button>
      </header>

      {!authError && <TripCards client={client} />}
      {!authError && <OutboxBlock client={client} onSent={() => void load()} />}

      {authError ? (
        <NoAccess className="rh3-state" />
      ) : (
        <div className="rh3-body">
          <div className="rh3-pills">
          <label className="rh3-mode">
            <span className="rh3-mode__hint">Режим</span>
            <select value={mode ?? 'home'} onChange={(e) => void onMode(e.target.value as RedHeadMode)} aria-label="Режим дня">
              {MODE_OPTIONS.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.label}
                </option>
              ))}
            </select>
            <Icon name="chevronUp" />
          </label>
          <label className={`rh3-mode${muteState !== 'on' ? ' is-muted' : ''}`}>
            <span className="rh3-mode__hint">Напоминания</span>
            <select value={muteState} onChange={(e) => void onMute(e.target.value as 'on' | 'day' | 'forever')} aria-label="Напоминания">
              <option value="on">Включены</option>
              <option value="day">{muteState === 'day' && data?.mute ? data.mute.label : 'До конца дня'}</option>
              <option value="forever">Выключены</option>
            </select>
            <Icon name="chevronUp" />
          </label>
          </div>
          <div className="rh3-counter">
            {loadError ? (
              <>
                <span>{`Не загрузилось: ${loadError}`}</span>
                <Button variant="ghost" size="sm" onClick={() => void load()}>
                  Повторить
                </Button>
              </>
            ) : (
              <>
                {counter && <span>{counter}</span>}
                {sessionText && <span className={session?.state === 'none' ? 'is-warn' : undefined}>{sessionText}</span>}
              </>
            )}
          </div>

          {editing && (
            <div className="rh3-edit">
              <span>Нажмите модуль, потом место. Крестик — убрать.</span>
              {hidden.length > 0 && (
                <div className="rh3-edit__tray">
                  {hidden.map((m) => (
                    <button key={m} type="button" className="rh3-chip" onClick={() => show(m)}>
                      + {MODULES[m]}
                    </button>
                  ))}
                </div>
              )}
              <button type="button" className="rh3-chip rh3-chip--ghost" onClick={resetLayout}>
                Как было по умолчанию
              </button>
            </div>
          )}

          {/* блоки ровной сеткой в две колонки над RedHead */}
          <div className="rh3-grid">{GRID_ORDER.map((sl) => slotEl(sl))}</div>
        </div>
      )}

      {history && <HistoryModal client={client} kind={history} onClose={() => setHistory(null)} onAuth={onAuth} onWater={(w) => {
        setWater(w);
        void load();
      }} onChanged={() => {
        loadSeq.current += 1;
        void load();
      }} />}

      {!mealAutoOff && !history && !authError && !editing && data?.meal_due && mealHidden !== `${data.meal_due.day}:${data.meal_due.key}` && (
        <MealPromptModal
          key={`${data.meal_due.day}:${data.meal_due.key}`}
          client={client}
          due={data.meal_due}
          onAuth={onAuth}
          onDone={() => {
            setMealHidden(`${data.meal_due!.day}:${data.meal_due!.key}`);
            loadSeq.current += 1;
            void load();
          }}
        />
      )}

      {!history &&
        !authError &&
        !editing &&
        !data?.meal_due &&
        data?.vahta_due &&
        !(vahtaOff?.id === data.vahta_due.check_id && Date.now() - vahtaOff.at < VAHTA_QUIET_MS) && (
          <VahtaPromptModal
            key={`${data.vahta_due.check_id}:${data.vahta_due.text}`}
            client={client}
            due={data.vahta_due}
            onAuth={onAuth}
            onDone={() => {
              loadSeq.current += 1;
              void load();
            }}
            onHide={() => dismissVahta(data.vahta_due!.check_id)}
          />
        )}

      {!authError && !editing && <LoginConfirmModal client={client} />}

      {!authError && (
        <footer className="rh3-dock">
          {undo && (
            <div className="rh3-undo" role="status">
              <span>{undo.text}</span>
              <button type="button" onClick={() => void onUndo()}>
                Отменить
              </button>
            </div>
          )}
          <MicButton />
          <button type="button" className="rh3-chatbtn" aria-label="Чат с RedHead: текст и фото" onClick={() => navigate.redheadChat()}>
            <Icon name="send" />
          </button>
        </footer>
      )}
    </section>
  );
}

/**
 * Большая кнопка микрофона: зажал — RedHead слушает. Само распознавание — этап 3 (Whisper на сервере,
 * SPEC 5.1), поэтому пока кнопка только откликается анимацией и подсказывает про чат.
 */
function MicButton() {
  const [held, setHeld] = useState(false);
  const release = () => {
    if (!held) return;
    setHeld(false);
    // после касания: иначе всплывашка появляется под пальцем и тот же тап её закрывает
    window.setTimeout(() => toast('Голосом — на этапе 3. Пока можно написать в чат справа'), 350);
  };
  return (
    <button
      type="button"
      className={`rh3-mic${held ? ' is-held' : ''}`}
      aria-label="Зажмите и говорите"
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        setHeld(true);
      }}
      onPointerUp={release}
      onPointerCancel={() => setHeld(false)}
      onContextMenu={(e) => e.preventDefault()}
    >
      <span className="rh3-mic__ring" aria-hidden="true" />
      <span className="rh3-mic__ring rh3-mic__ring--2" aria-hidden="true" />
      <span className="rh3-mic__core">
        <Icon name="mic" />
      </span>
    </button>
  );
}
