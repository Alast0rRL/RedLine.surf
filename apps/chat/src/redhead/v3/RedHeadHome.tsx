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
  setPhoneTz,
  setMute,
  undoWater,
  type RedHeadDashboard,
  type RedHeadLayout,
  type RedHeadMode,
  type RedHeadNight,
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
import { HistoryModal, PHASES, clock, dayMonth, phaseValue } from './HistoryModal';
import { QUEUED_TEXT, cancelWater, sendOrQueue } from '../outbox';
import { OutboxBlock } from '../OutboxBlock';
import { OPEN_SIDE_MENU } from '../../lib/sideMenu';
import { useSwipeMenu, type PullUp } from '../../hooks/useSwipeMenu';
import './rh3.css';

/*
 * Главный экран помощницы RedHead — бывшая RedHead 3.0 (SPEC RedHead 3.0, раздел 3; имя сменил владелец
 * 08.12.2026). В шапке режим (выпадающий список) и колокольчик напоминаний, под ней счётчики «до дома / до вахты» и «до сессии»,
 * под ними — модули ровной сеткой в две колонки;
 * внизу — кнопка микрофона и кнопка чата (там и утреннее сообщение). Фон и цвета — общие для мессенджера (линии и волны, светлая/тёмная тема).
 * Раскладка модулей хранится на сервере RedHead и одинакова на телефоне и в браузере; правки на экране нет (31.12.2026).
 */

/** Места на сцене: над головой, по три с каждой стороны от RedHead и две широкие полосы под ней. */
const SLOTS = ['top', 'tl', 'tr', 'ml', 'mr', 'bl', 'br', 'w1', 'w2'] as const;
type Slot = (typeof SLOTS)[number];
/** Широкие места: туда помещается подробный список задач; узкие — у плеч RedHead. */
const WIDE: ReadonlySet<Slot> = new Set(['top', 'w1', 'w2']);

/** Модули первой версии (SPEC 3.3) и сон. Новые (здоровье, умный дом) добавятся сюда же. */
const MODULES = {
  food: 'Еда',
  water: 'Вода',
  sleep: 'Сон',
  tasks: 'Задачи',
} as const;
type ModuleId = keyof typeof MODULES;

const DEFAULT_LAYOUT: Record<ModuleId, Slot | null> = {
  food: 'tl',
  water: 'tr',
  sleep: 'bl',
  tasks: 'w1',
};

/** Режимы дня — пункты выпадающего списка вверху (владелец: «выпадающий список, а не желейный переключатель»).
 *  «Сессии» тут нет: сервер вручную её не включает, она приходит из календаря. */
const MODE_OPTIONS: { id: RedHeadMode; label: string }[] = [
  { id: 'night', label: 'Ночь' },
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
  if (min < 60) return `через ${min}\u00a0мин`;
  return `через ${clock(min)}`; // «через 1:20» — длиннее рядом с кнопкой не помещается
}

const liters = (ml: number): string => `${(ml / 1000).toFixed(ml % 1000 === 0 ? 0 : 1).replace('.', ',')} л`;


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

/** Сон во всю ширину: кольцо из фаз ночи и подписи к ним — всё видно без перехода внутрь. */
function SleepTile({ night, sub }: { night: RedHeadNight | null | undefined; sub: string }) {
  const q = night?.quality;
  const total = q ? PHASES.reduce((n, p) => n + q[p.id], 0) : 0;
  const len = 2 * Math.PI * 22;
  let at = 0;
  return (
    <>
      <span className="rh3-ring rh3-ring--big">
        <svg viewBox="0 0 52 52" aria-hidden="true">
          <circle className="rh3-ring__bg" cx="26" cy="26" r="22" />
          {q && total > 0
            ? PHASES.map(({ id }) => {
                const part = (q[id] / total) * len;
                const from = at;
                at += part;
                return part > 0 ? (
                  <circle key={id} className={`rh3-ring__phase is-${id}`} cx="26" cy="26" r="22" transform="rotate(-90 26 26)"
                    strokeDasharray={`${Math.max(part - 0.8, 0.4).toFixed(2)} ${len.toFixed(2)}`} strokeDashoffset={(-from).toFixed(2)} />
                ) : null;
              })
            : night && <circle className="rh3-ring__fg" cx="26" cy="26" r="22" transform="rotate(-90 26 26)"
                strokeDasharray={`${(Math.min(1, night.minutes / 420) * len).toFixed(2)} ${len.toFixed(2)}`} />}
        </svg>
        <span className="rh3-ring__mid">{night ? clock(night.minutes) : '—'}</span>
      </span>
      <span className="rh3-thought__text rh3-night">
        <span className="rh3-night__head">
          <span className="rh3-thought__label">Сон</span>
          <span className="rh3-thought__sub">{sub}</span>
        </span>
        {night && q && total > 0 && (
          <>
            {PHASES.map(({ id, label }) => (
              <span key={id} className="rh3-night__row">
                <i className={`is-${id}`} aria-hidden="true" />
                <span>{label}</span>
                {phaseValue(id, q[id], q.deep + q.light + q.rem)}
              </span>
            ))}
            <span className="rh3-night__norm">сколько было / норма</span>
          </>
        )}
      </span>
    </>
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
/** Когда сервер отдал эти цифры, мс. Старше OLD_MS — экран говорит, что данные прошлые. */
const CACHE_AT_KEY = 'rh.dashboard.at';
const OLD_MS = 150_000;
function readCacheAt(): number | null {
  try {
    return Number(localStorage.getItem(CACHE_AT_KEY)) || null;
  } catch {
    return null;
  }
}
/** «данные за 14:20», не сегодня — «данные за 31 декабря, 23:50». */
function dataAge(at: number | null): string {
  if (!at) return 'данные с прошлого раза';
  const d = new Date(at);
  const time = d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  const today = d.toDateString() === new Date().toDateString();
  return `данные за ${today ? '' : `${d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' })}, `}${time}`;
}
function readCache(): RedHeadDashboard | null {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    return raw ? { ...(JSON.parse(raw) as RedHeadDashboard), meal_due: null, vahta_due: null } : null;
  } catch {
    return null;
  }
}

/** Почему не загрузилось — словами: таймаут и страница прокси с ошибкой значат одно, сервер молчит. */
function loadFailure(e: unknown): string {
  if (!navigator.onLine) return 'Нет интернета';
  try {
    const j = JSON.parse(e instanceof Error ? e.message : '') as { error?: unknown };
    if (typeof j.error === 'string' && j.error) return `Не загрузилось: ${j.error}`;
  } catch {
    /* не ответ RedHead */
  }
  return 'Сервер не отвечает';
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

/** Напоминания идут по часам телефона: пояс сменился (дорога, вахта) — говорим серверу. Только телефон: ноутбук
 *  может стоять в другом поясе. undefined — старый сервер. */
function syncPhoneTz(client: MatrixClient, known: string | null | undefined): void {
  if (known === undefined || !/Android/.test(navigator.userAgent)) return;
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (tz && tz !== known) setPhoneTz(client, tz).catch(() => {}); // не вышло — повторим со следующей загрузкой
}

/** route — маршрут экрана: route.open из уведомления сразу открывает историю воды или еды. */
export function RedHeadHome({ route, chatPull = null }: { route?: { name: 'redhead'; open?: 'food' | 'water' | 'sleep' }; chatPull?: PullUp | null } = {}) {
  const client = useRedHeadClient();
  const standalone = useRedHeadStandalone();
  const embedded = useRedHeadEmbedded();
  useRedHeadPush(client);
  const paneRef = useRef<HTMLElement>(null);
  const openMenu = useCallback(() => {
    if (embedded) postToParent({ type: 'rl:open-side-menu' });
    else window.dispatchEvent(new Event(OPEN_SIDE_MENU));
  }, [embedded]);
  const [data, setData] = useState<RedHeadDashboard | null>(readCache);
  const [authError, setAuthError] = useState(false);
  // вправо — меню, вверх — чат с RedHead выезжает за пальцем (то же окно, что у кнопки справа внизу)
  useSwipeMenu(paneRef, !standalone || embedded ? openMenu : null, authError ? null : chatPull);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [dataAt, setDataAt] = useState<number | null>(readCacheAt);
  const [mode, setModeState] = useState<RedHeadMode | null>(() => readCache()?.mode ?? null);
  const [place, setPlace] = useState<Placement>(readLayoutCache);
  const [tasksOpen, setTasksOpen] = useState(readTasksOpen);
  const toggleTasks = () => {
    try {
      localStorage.setItem(TASKS_KEY, tasksOpen ? '' : '1');
    } catch {
      /* нет места — не страшно */
    }
    setTasksOpen(!tasksOpen);
  };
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
    setLoading(true);
    try {
      const d = await getDashboard(client);
      if (stale()) return;
      setData(d);
      const at = Date.now();
      setDataAt(at);
      try {
        localStorage.setItem(CACHE_AT_KEY, String(at));
      } catch {
        /* нет места — не страшно */
      }
      syncPhoneTz(client, d.phone_tz);
      if (Array.isArray(d.trips)) saveTrips(client, d.trips);
      if (!d.meal_due) setMealHidden(null);
      setModeState(d.mode);
      setAuthError(false);
      setLoadError(null);
      loadLayout();
    } catch (e) {
      if (stale()) return;
      if (e instanceof RedHeadAuthError) setAuthError(true);
      else setLoadError(loadFailure(e));
    } finally {
      if (seq === loadSeq.current) setLoading(false);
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

  // ---------- модули ----------
  const renderModule = (m: ModuleId): ReactNode => {
    if (!data) return <div className={`rh3-thought rh3-thought--loading${loading ? ' rl-skeleton' : ''}`}>{loading ? '' : '—'}</div>;
    switch (m) {
      case 'food':
        return (
          <div
            className="rh3-thought rh3-thought--food"
            role="button"
            tabIndex={0}
            onClick={() => setHistory('food')}
            onKeyDown={(e) => e.key === 'Enter' && setHistory('food')}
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
            role="button"
            tabIndex={0}
            onClick={() => setHistory('water')}
            onKeyDown={(e) => e.key === 'Enter' && setHistory('water')}
          >
            <Ring value={data.water.ml} goal={data.water.goal_ml}>{liters(data.water.ml)}</Ring>
            <span className="rh3-thought__text">
              <span className="rh3-thought__label">Вода</span>
              <span className="rh3-thought__sub">{until ? (until === 'сейчас' ? 'пить сейчас' : until) : `цель ${liters(data.water.goal_ml)}`}</span>
            </span>
            <button
              type="button"
              className="rh3-addwater"
              disabled={waterBusy}
              onClick={(e) => {
                e.stopPropagation();
                void onWater250();
              }}
              onKeyDown={(e) => e.stopPropagation()}
              aria-label="Добавить 250 мл воды"
            >
              +
            </button>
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
            role="button"
            tabIndex={0}
            onClick={() => setHistory('sleep')}
            onKeyDown={(e) => e.key === 'Enter' && setHistory('sleep')}
          >
            <SleepTile night={night} sub={sub} />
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

  /** Порядок мест в сетке сверху вниз: пары по две колонки, потом широкие. */
  const GRID_ORDER: Slot[] = ['tl', 'tr', 'ml', 'mr', 'bl', 'br', 'w1', 'w2', 'top'];
  const isWide = (sl: Slot) => WIDE.has(sl) || bySlot(sl) === 'sleep';
  const visibleHalves = GRID_ORDER.filter((sl) => !isWide(sl) && bySlot(sl));
  // сон широкий — после половинок, чтобы не разрывать пары
  const shownSlots = [...visibleHalves, ...GRID_ORDER.filter(isWide)];
  // нечётное число половинок — последняя растягивается на всю строку, без дыры справа
  const soloSlot = visibleHalves.length % 2 === 1 ? visibleHalves[visibleHalves.length - 1] : null;

  const slotEl = (slot: Slot) => {
    const m = bySlot(slot);
    if (!m) return null;
    return (
      <div
        key={slot}
        className={`rh3-slot rh3-slot--${slot}${isWide(slot) || slot === soloSlot ? ' is-wide' : ''}`}
      >
        {renderModule(m)}
      </div>
    );
  };

  // ---------- счётчик под режимом ----------
  const days = (n: number) => `${n} ${plural(n, 'день', 'дня', 'дней')}`;
  // Даты нет: пишем почему. session === null — календарь не ответил. На вахте «до вахты» смысла не имеет
  // (в календаре ещё «ДОМ», а режим уже включён) — молчим.
  const counter = !data ? ''
    : data.counter.days !== null ? `${data.counter.label} ${days(data.counter.days)}`
      : data.session === null ? 'календарь недоступен'
        : data.counter.label !== 'до вахты' ? 'даты возвращения домой нет в календаре'
          : mode === 'home' ? 'вахты нет в календаре' : '';
  // «До сессии» — во всех режимах (SPEC 4.1); идёт сессия — «до конца сессии». Нет события — просим создать.
  const session = data?.session;
  const sessionText =
    !session ? '' : session.state === 'none' ? 'сессии нет в календаре'
      : session.state === 'active' ? `до конца сессии ${days(session.days ?? 0)}`
        : `до сессии ${days(session.days ?? 0)}`;

  const muteState = data?.mute?.state ?? 'on';

  // цифры не этой минуты: только открыли приложение, вернулись в него или сервер молчит
  const old = !dataAt || Date.now() - dataAt > OLD_MS;

  return (
    <section ref={paneRef} className="pane pane--room rh3" aria-label="RedHead">
      <header className="topbar topbar--room rh3-top">
        {(!standalone || embedded) && (
          <Button variant="ghost" icon aria-label="Меню" onClick={openMenu}>
            <Icon name="menu" />
          </Button>
        )}
        <span className="topbar__title rh3-title">
          <span className="topbar__name rh3-logo">
            Red<b>Head</b>
          </span>
        </span>
        {!authError && (
          <>
            <label className="rh3-mode">
              <select value={mode ?? 'home'} onChange={(e) => void onMode(e.target.value as RedHeadMode)} aria-label="Режим дня">
                {MODE_OPTIONS.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.label}
                  </option>
                ))}
              </select>
              <Icon name="chevronUp" />
            </label>
            {/* колокольчик — тот же системный список: поверх иконки лежит прозрачный select */}
            <label className={`rh3-remind${muteState !== 'on' ? ' is-muted' : ''}`}>
              {muteState === 'on' ? <Icon name="bell" /> : <ExtraIcon name="bellOff" size={20} />}
              <select value={muteState} onChange={(e) => void onMute(e.target.value as 'on' | 'day' | 'forever')} aria-label="Напоминания">
                <option value="on">Напоминания включены</option>
                <option value="day">{muteState === 'day' && data?.mute ? `Выключены ${data.mute.label}` : 'Выключить до конца дня'}</option>
                <option value="forever">{muteState === 'forever' ? 'Напоминания выключены' : 'Выключить совсем'}</option>
              </select>
            </label>
          </>
        )}
      </header>

      {!authError && <TripCards client={client} />}
      {!authError && <OutboxBlock client={client} onSent={() => void load()} />}

      {authError ? (
        <NoAccess className="rh3-state" />
      ) : (
        <div className="rh3-body">
          <div className="rh3-counter" role="status">
            {loading && old ? (
              <span className="rh3-loading">
                <i className="rl-spinner" aria-hidden="true" />
                {data ? `Обновляю, ${dataAge(dataAt)}` : 'Загружаю'}
              </span>
            ) : loadError ? (
              <>
                <span>{data ? `${loadError}, ${dataAge(dataAt)}` : loadError}</span>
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

          {/* блоки ровной сеткой в две колонки над RedHead */}
          <div className={`rh3-grid${data && old ? ' is-old' : ''}`}>{shownSlots.map((sl) => slotEl(sl))}</div>
        </div>
      )}

      {history && <HistoryModal client={client} kind={history} onClose={() => setHistory(null)} onAuth={onAuth} onWater={(w) => {
        setWater(w);
        void load();
      }} onChanged={() => {
        loadSeq.current += 1;
        void load();
      }} />}

      {!mealAutoOff && !history && !authError && data?.meal_due && mealHidden !== `${data.meal_due.day}:${data.meal_due.key}` && (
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

      {!authError && <LoginConfirmModal client={client} />}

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
            <Icon name="chat" />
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
