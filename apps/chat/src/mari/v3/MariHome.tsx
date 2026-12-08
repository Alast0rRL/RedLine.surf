import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useClient } from '../../state/MatrixContext';
import { navigate } from '../../hooks/useHashRoute';
import { Button, Icon, toast } from '../../components/ui';
import { ExtraIcon } from '../../components/extraIcons';
import {
  MariAuthError,
  addWater,
  apiError,
  getDashboard,
  getSummary,
  setChannel,
  getLayout,
  putLayout,
  setMode,
  undoWater,
  type MariChannel,
  type MariDashboard,
  type MariLayout,
  type MariMode,
  type MariTask,
  type MariWater,
} from '../api';
import { useMariPush } from '../usePush';
import { MariAvatar } from './MariAvatar';
import { Room3D } from './Room3D';
import './mari3.css';

/*
 * Главный экран помощницы RedHead — бывшая Мари 3.0 (SPEC Мари 3.0, раздел 3; имя сменил владелец
 * 08.12.2026). Сверху режим (выпадающий список) и счётчики «до дома / до вахты» и «до сессии»,
 * в центре — RedHead, вокруг неё модули-«мысли», снизу — большая кнопка микрофона и кнопка чата.
 * Модули можно переставлять и прятать (режим правки — кнопка с карандашом); раскладка хранится
 * на сервере Мари (PUT /mari/layout) и одинакова на телефоне и в браузере.
 */

/** Места на сцене: над головой, по три с каждой стороны от Мари и две широкие полосы под ней. */
const SLOTS = ['top', 'tl', 'tr', 'ml', 'mr', 'bl', 'br', 'w1', 'w2'] as const;
type Slot = (typeof SLOTS)[number];
/** Широкие места: туда помещается подробный список задач; узкие — у плеч Мари. */
const WIDE: ReadonlySet<Slot> = new Set(['top', 'w1', 'w2']);

/** Модули первой версии (SPEC 3.3). Новые (сон, здоровье, умный дом) добавятся сюда же. */
const MODULES = {
  phrase: 'Фраза RedHead',
  food: 'Еда',
  water: 'Вода',
  water250: '+250 мл',
  monitor: 'Мониторинг',
  tasks: 'Задачи',
} as const;
type ModuleId = keyof typeof MODULES;

const DEFAULT_LAYOUT: Record<ModuleId, Slot | null> = {
  phrase: 'top',
  food: 'tl',
  water: 'tr',
  water250: 'mr',
  monitor: 'ml', // выше, слева от RedHead — просьба владельца 08.12.2026
  tasks: 'w1',
};

/** Режимы дня — пункты выпадающего списка вверху (владелец: «выпадающий список, а не желейный переключатель»). */
const MODE_OPTIONS: { id: MariMode; label: string }[] = [
  { id: 'night', label: 'Ночная вахта' },
  { id: 'vahta', label: 'Вахта' },
  { id: 'session', label: 'Сессия' },
  { id: 'home', label: 'Дом' },
];

const CHANNELS: [MariChannel, string][] = [
  ['tg', 'Telegram'],
  ['redline', 'Redline'],
  ['both', 'Оба'],
];

const DASHBOARD_REFRESH_MS = 60_000; // данные экрана обновляются раз в минуту и при возврате в приложение
const UNDO_MS = 6_000; // сколько висит плашка «Записано · Отменить»

type Placement = Record<ModuleId, Slot | null>;

/** Раскладка с сервера → какой модуль где. Неизвестные модули и места отбрасываются. */
function fromServer(layout: MariLayout | null): Placement {
  if (!layout || !Array.isArray(layout.slots)) return { ...DEFAULT_LAYOUT };
  const out = Object.fromEntries(Object.keys(MODULES).map((k) => [k, null])) as Placement;
  for (const { id, slot } of layout.slots) {
    if (id in MODULES && (SLOTS as readonly string[]).includes(slot)) out[id as ModuleId] = slot as Slot;
  }
  return out;
}

function toServer(p: Placement): MariLayout {
  return {
    slots: (Object.entries(p) as [ModuleId, Slot | null][])
      .filter(([, s]) => s !== null)
      .map(([id, slot]) => ({ id, slot: slot as Slot })),
  };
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
function phraseText(d: MariDashboard, now: number): string {
  if (d.monitor.level === 'down' && d.monitor.down.length) return `${shortTitle(d.monitor.down[0].title)} лежит — слежу`;
  if (untilText(d.water.next_at, now) === 'сейчас') return 'Пора выпить воды';
  return d.phrase;
}

const liters = (ml: number): string => `${(ml / 1000).toFixed(ml % 1000 === 0 ? 0 : 1).replace('.', ',')} л`;

/** Кольцо прогресса: доля value/goal, цвет — через CSS-класс модуля. */
function Ring({ value, goal, children }: { value: number; goal: number | null; children?: ReactNode }) {
  const r = 22;
  const len = 2 * Math.PI * r;
  const frac = goal && goal > 0 ? Math.min(1, value / goal) : 0;
  return (
    <span className="mari3-ring">
      <svg viewBox="0 0 52 52" aria-hidden="true">
        <circle className="mari3-ring__bg" cx="26" cy="26" r={r} />
        <circle
          className="mari3-ring__fg"
          cx="26"
          cy="26"
          r={r}
          strokeDasharray={`${(frac * len).toFixed(1)} ${len.toFixed(1)}`}
          transform="rotate(-90 26 26)"
        />
      </svg>
      <span className="mari3-ring__mid">{children}</span>
    </span>
  );
}

function taskDue(t: MariTask): string {
  if (t.overdue) return `просрочено ${t.days_overdue} ${plural(t.days_overdue, 'день', 'дня', 'дней')}`;
  return t.due ? 'сегодня' : 'без срока';
}

export function MariHome() {
  const client = useClient();
  useMariPush(client);
  const [data, setData] = useState<MariDashboard | null>(null);
  const [authError, setAuthError] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [mode, setModeState] = useState<MariMode | null>(null);
  const [place, setPlace] = useState<Placement>({ ...DEFAULT_LAYOUT });
  const [editing, setEditing] = useState(false);
  const [picked, setPicked] = useState<ModuleId | null>(null);
  const [undo, setUndo] = useState<{ id: number; text: string } | null>(null);
  const [waterBusy, setWaterBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const undoTimer = useRef(0);
  // канал напоминаний (Telegram / Redline / оба) — настраивается в режиме правки
  const [channel, setChannelState] = useState<MariChannel | null>(null);

  // ---------- загрузка данных экрана ----------
  const load = useCallback(async () => {
    try {
      const d = await getDashboard(client);
      setData(d);
      setModeState(d.mode);
      setAuthError(false);
      setLoadError(null);
    } catch (e) {
      if (e instanceof MariAuthError) setAuthError(true);
      else setLoadError(apiError(e instanceof Error ? e.message : ''));
    }
    setNow(Date.now());
  }, [client]);

  useEffect(() => {
    void load();
    getLayout(client).then((r) => setPlace(fromServer(r.layout)), () => {});
    const timer = window.setInterval(() => void load(), DASHBOARD_REFRESH_MS);
    const onVis = () => document.visibilityState === 'visible' && void load();
    document.addEventListener('visibilitychange', onVis);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [client, load]);

  useEffect(() => () => window.clearTimeout(undoTimer.current), []);

  // ---------- действия ----------
  const onMode = async (next: MariMode) => {
    const prev = mode;
    setModeState(next); // капля едет сразу, сервер догоняет
    try {
      const r = await setMode(client, next);
      setModeState(r.mode);
      void load();
    } catch (e) {
      setModeState(prev);
      toast(apiError(e instanceof Error ? e.message : ''), { variant: 'error' });
    }
  };

  const setWater = (w: MariWater) => setData((d) => (d ? { ...d, water: w } : d));

  const onWater250 = async () => {
    if (waterBusy) return;
    setWaterBusy(true);
    try {
      const r = await addWater(client, 250);
      setWater(r.water);
      setNow(Date.now());
      window.clearTimeout(undoTimer.current);
      setUndo({ id: r.undo_id, text: 'Записано +250 мл' });
      undoTimer.current = window.setTimeout(() => setUndo(null), UNDO_MS);
    } catch (e) {
      toast(apiError(e instanceof Error ? e.message : '', 0) || 'Не удалось записать воду', { variant: 'error' });
    } finally {
      setWaterBusy(false);
    }
  };

  const onUndo = async () => {
    if (!undo) return;
    const id = undo.id;
    setUndo(null);
    window.clearTimeout(undoTimer.current);
    try {
      const r = await undoWater(client, id);
      setWater(r.water);
      toast('Отменено');
    } catch (e) {
      toast(apiError(e instanceof Error ? e.message : ''), { variant: 'error' });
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
      toast('Задачи помещаются только в широкие места: над Мари или под ней');
      return;
    }
    if (here === 'tasks' && !WIDE.has(place[picked] ?? 'top')) {
      toast('Задачи помещаются только в широкие места: над Мари или под ней');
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
    getSummary(client).then((s) => setChannelState(s.channel), () => {});
  };

  const onChannel = async (value: MariChannel) => {
    const prev = channel;
    setChannelState(value);
    try {
      setChannelState((await setChannel(client, value)).channel);
    } catch (e) {
      setChannelState(prev);
      toast(apiError(e instanceof Error ? e.message : ''), { variant: 'error' });
    }
  };

  const finishEdit = async () => {
    setEditing(false);
    setPicked(null);
    try {
      await putLayout(client, toServer(place));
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
    if (!data) return <div className="mari3-thought mari3-thought--loading">…</div>;
    switch (m) {
      case 'phrase':
        return <div className="mari3-thought mari3-thought--phrase">{phraseText(data, now)}</div>;
      case 'food':
        return (
          <div className="mari3-thought mari3-thought--food">
            <Ring value={data.food.kcal} goal={data.food.kcal_goal}>{data.food.kcal}</Ring>
            <span className="mari3-thought__text">
              <span className="mari3-thought__label">Еда</span>
              <span className="mari3-thought__sub">из {data.food.kcal_goal ?? '—'} ккал</span>
            </span>
          </div>
        );
      case 'water': {
        const until = untilText(data.water.next_at, now);
        return (
          <div className="mari3-thought mari3-thought--water">
            <Ring value={data.water.ml} goal={data.water.goal_ml}>{liters(data.water.ml)}</Ring>
            <span className="mari3-thought__text">
              <span className="mari3-thought__label">Вода</span>
              <span className="mari3-thought__sub">{until ? `пить ${until}` : `цель ${liters(data.water.goal_ml)}`}</span>
            </span>
          </div>
        );
      }
      case 'water250':
        return (
          <button
            type="button"
            className="mari3-water250"
            disabled={editing || waterBusy}
            onClick={(e) => {
              e.stopPropagation();
              void onWater250();
            }}
            aria-label="Добавить 250 мл воды"
          >
            <span className="mari3-water250__plus">+250</span>
            <span className="mari3-water250__unit">мл воды</span>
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
            className={`mari3-thought mari3-thought--monitor is-${mon.level}`}
            role={editing ? undefined : 'button'}
            tabIndex={editing ? undefined : 0}
            onClick={() => !editing && navigate.mariMonitor()}
            onKeyDown={(e) => !editing && e.key === 'Enter' && navigate.mariMonitor()}
          >
            <span className="mari3-bell" aria-label={mon.notify ? 'Уведомления о падениях включены' : 'Уведомления о падениях выключены'}>
              {mon.notify ? <Icon name="bell" /> : <ExtraIcon name="bellOff" size={20} />}
            </span>
            <span className="mari3-thought__text">
              <span className="mari3-thought__label">Мониторинг</span>
              {text && <span className="mari3-thought__sub">{text}</span>}
            </span>
          </div>
        );
      }
      case 'tasks':
        return (
          <div className="mari3-thought mari3-thought--tasks">
            <div className="mari3-tasks__head">
              <span className="mari3-thought__label">Задачи на сегодня</span>
              <span className="mari3-thought__sub">{data.tasks.items.length || ''}</span>
            </div>
            {data.tasks.error ? (
              <div className="mari3-thought__sub">{data.tasks.error}</div>
            ) : data.tasks.items.length === 0 ? (
              <div className="mari3-thought__sub">На сегодня задач нет</div>
            ) : (
              <ul className="mari3-tasks">
                {data.tasks.items.map((t, i) => (
                  <li key={`${t.title}-${i}`} className={t.overdue ? 'is-overdue' : undefined}>
                    <span className="mari3-tasks__title">{t.title}</span>
                    <span className="mari3-tasks__due">{taskDue(t)}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        );
    }
  };

  const bySlot = (slot: Slot): ModuleId | null => (Object.keys(place) as ModuleId[]).find((m) => place[m] === slot) ?? null;
  const hidden = (Object.keys(MODULES) as ModuleId[]).filter((m) => place[m] === null);

  const slotEl = (slot: Slot) => {
    const m = bySlot(slot);
    if (!m && !editing) return null;
    return (
      <div
        key={slot}
        className={`mari3-slot mari3-slot--${slot}${m ? '' : ' is-empty'}${editing ? ' is-editing' : ''}${picked && picked === m ? ' is-picked' : ''}`}
        onClick={() => onSlotTap(slot)}
      >
        {m ? renderModule(m) : <span className="mari3-slot__hint">{picked ? 'сюда' : ''}</span>}
        {editing && m && (
          <button
            type="button"
            className="mari3-slot__hide"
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
  const counter = data
    ? data.counter.days === null
      ? `${data.counter.label}: нет данных календаря`
      : `${data.counter.label} ${days(data.counter.days)}`
    : '';
  // «До сессии» — во всех режимах (SPEC 4.1); идёт сессия — «до конца сессии». Нет события — просим создать.
  const session = data?.session;
  const sessionText =
    !session ? '' : session.state === 'none' ? 'Сессии нет в календаре — добавь событие «Сессия»'
      : session.state === 'active' ? `до конца сессии ${days(session.days ?? 0)}`
        : `до сессии ${days(session.days ?? 0)}`;

  return (
    <section className="pane pane--room mari3" aria-label="RedHead">
      {/* 3D-комната на весь экран — фоном за шапкой, сценой и кнопками */}
      <Room3D />
      <header className="topbar topbar--room mari3-top">
        <Button variant="ghost" icon aria-label="Назад" className="topbar__back" onClick={() => navigate.back('#/')}>
          <Icon name="back" />
        </Button>
        <span className="topbar__title mari3-title">
          <span className="topbar__name">RedHead</span>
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

      {authError ? (
        <div className="mari3-state">Нет доступа</div>
      ) : (
        <div className="mari3-body">
          <label className="mari3-mode">
            <span className="mari3-mode__hint">Режим</span>
            <select value={mode ?? 'home'} onChange={(e) => void onMode(e.target.value as MariMode)} aria-label="Режим дня">
              {MODE_OPTIONS.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.label}
                </option>
              ))}
            </select>
            <Icon name="chevronUp" />
          </label>
          <div className="mari3-counter">
            {loadError ? (
              `Не загрузилось: ${loadError}`
            ) : (
              <>
                <span>{counter}</span>
                {sessionText && <span className={session?.state === 'none' ? 'is-warn' : undefined}>{sessionText}</span>}
              </>
            )}
          </div>

          {editing && (
            <div className="mari3-edit">
              <span>Нажмите модуль, потом место. Крестик — убрать.</span>
              {hidden.length > 0 && (
                <div className="mari3-edit__tray">
                  {hidden.map((m) => (
                    <button key={m} type="button" className="mari3-chip" onClick={() => show(m)}>
                      + {MODULES[m]}
                    </button>
                  ))}
                </div>
              )}
              <button type="button" className="mari3-chip mari3-chip--ghost" onClick={resetLayout}>
                Как было по умолчанию
              </button>
              {channel && (
                <div className="mari3-edit__channel" role="group" aria-label="Куда слать напоминания">
                  <span>Напоминания:</span>
                  {CHANNELS.map(([v, label]) => (
                    <button
                      key={v}
                      type="button"
                      className={`mari3-chip${channel === v ? '' : ' mari3-chip--ghost'}`}
                      aria-pressed={channel === v}
                      onClick={() => channel !== v && void onChannel(v)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          <div className="mari3-stage">
            <div className="mari3-avatar-cell">
              <MariAvatar mood={data?.water && data.water.next_at && untilText(data.water.next_at, now) === 'сейчас' ? 'strict' : 'calm'} />
            </div>
            {slotEl('top')}
            {slotEl('tl')}
            {slotEl('tr')}
            {slotEl('ml')}
            {slotEl('mr')}
            {slotEl('bl')}
            {slotEl('br')}
          </div>
          {slotEl('w1')}
          {slotEl('w2')}
        </div>
      )}

      {!authError && (
        <footer className="mari3-dock">
          {undo && (
            <div className="mari3-undo" role="status">
              <span>{undo.text}</span>
              <button type="button" onClick={() => void onUndo()}>
                Отменить
              </button>
            </div>
          )}
          <MicButton />
          <button type="button" className="mari3-chatbtn" aria-label="Чат с RedHead: текст и фото" onClick={() => navigate.mariChat()}>
            <Icon name="send" />
          </button>
        </footer>
      )}
    </section>
  );
}

/**
 * Большая кнопка микрофона: зажал — Мари слушает. Само распознавание — этап 3 (Whisper на сервере,
 * SPEC 5.1), поэтому пока кнопка только откликается анимацией и подсказывает про чат.
 */
function MicButton() {
  const [held, setHeld] = useState(false);
  const release = () => {
    if (!held) return;
    setHeld(false);
    toast('Голосом — на этапе 3. Пока можно написать в чат справа');
  };
  return (
    <button
      type="button"
      className={`mari3-mic${held ? ' is-held' : ''}`}
      aria-label="Зажмите и говорите"
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        setHeld(true);
      }}
      onPointerUp={release}
      onPointerCancel={() => setHeld(false)}
      onContextMenu={(e) => e.preventDefault()}
    >
      <span className="mari3-mic__ring" aria-hidden="true" />
      <span className="mari3-mic__ring mari3-mic__ring--2" aria-hidden="true" />
      <span className="mari3-mic__core">
        <Icon name="mic" />
      </span>
    </button>
  );
}
