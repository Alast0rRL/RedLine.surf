import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { navigate } from '../hooks/useHashRoute';
import { SPRING, reducedMotion, springDamping } from '../lib/motion';

export type Tab = 'chats' | 'tg';
export const TABS: Tab[] = ['chats', 'tg'];

/** Кадр ленты: p — положение в страницах (0 — «Чаты», 1 — Telegram, за краями — резинка), v — скорость, стр/с. */
export type PagerFrame = { p: number; v: number; dt: number; moving: boolean };
/** Подписчик рисует кадр; true — ему нужны ещё кадры (капельки догоняют каплю), даже если лента стоит. */
type Listener = (f: PagerFrame) => boolean | void;

const clamp = (x: number, a: number, b: number) => Math.min(b, Math.max(a, x));

/** Общая пружина жестов (lib/motion.ts): страница и капля садятся с еле заметным «желе». */
/** Предел скорости броска, страниц/с. */
const MAX_FLING = 4;
const SPRING_K = SPRING.stiffness;
const SPRING_C = springDamping();

/**
 * Одна анимация на всё: палец, пружина, клик по вкладке и «назад» двигают одно число p,
 * а страницы и капля переключателя рисуются из него в одном кадре — поэтому всегда совпадают.
 */
export class PagerEngine {
  p = 0;
  v = 0;
  target = 0;
  count = 1;
  mode: 'idle' | 'drag' | 'spring' = 'idle';
  onSettle: (i: number) => void = () => {};
  private listeners = new Set<Listener>();
  private raf = 0;
  private last = 0;
  private busy = false;

  subscribe(f: Listener): () => void {
    this.listeners.add(f);
    f({ p: this.p, v: this.v, dt: 0, moving: false });
    return () => this.listeners.delete(f);
  }

  /** Встать на страницу сразу (первый показ, системное «уменьшить движение»). */
  jump(i: number): void {
    this.p = this.target = i;
    this.v = 0;
    this.mode = 'idle';
    this.emit(0, false);
  }

  goTo(i: number): void {
    this.target = clamp(i, 0, this.count - 1);
    if (reducedMotion()) {
      this.jump(this.target);
      this.onSettle(this.target);
      return;
    }
    this.mode = 'spring';
    this.kick();
  }

  drag(p: number, v: number): void {
    this.mode = 'drag';
    this.p = p;
    this.v = v;
    this.kick();
  }

  /** Отпустили палец: куда долетит по инерции — туда и садимся. */
  release(v: number): void {
    const max = this.count - 1;
    // бросок сильнее этого пружина не догоняет: лента и капля перелетали за край и замирали там
    v = clamp(v, -MAX_FLING, MAX_FLING);
    let t = Math.round(clamp(this.p + v * 0.18, 0, max));
    // резкий бросок решает, даже если палец прошёл меньше половины
    if (Math.abs(v) > 0.55) t = clamp(v > 0 ? Math.ceil(this.p - 0.02) : Math.floor(this.p + 0.02), 0, max);
    this.v = v;
    this.goTo(t);
  }

  private kick(): void {
    if (this.raf) return;
    this.raf = requestAnimationFrame(this.tick);
  }

  private tick = (now: number): void => {
    this.raf = 0;
    // шаг — между метками кадров. Раньше kick() каждый кадр сбрасывал last на performance.now()
    // (конец прошлого кадра), и шаг пружины прыгал от кадра к кадру — отсюда неровный ход
    const dt = this.last ? Math.min(0.034, Math.max(0.001, (now - this.last) / 1000)) : 1 / 60;
    this.last = now;
    if (this.mode === 'spring') {
      // полушаги: на 30-герцовом телефоне пружина не разлетается
      for (let i = 0; i < 2; i++) {
        const h = dt / 2;
        const a = -SPRING_K * (this.p - this.target) - SPRING_C * this.v;
        this.v += a * h;
        this.p += this.v * h;
      }
      if (Math.abs(this.p - this.target) < 0.0006 && Math.abs(this.v) < 0.01) {
        this.p = this.target;
        this.v = 0;
        this.mode = 'idle';
        this.emit(dt, false);
        this.onSettle(this.target);
        if (this.busy) this.kick();
        else this.last = 0;
        return;
      }
    }
    this.emit(dt, this.mode !== 'idle');
    if (this.mode !== 'idle' || this.busy) this.kick();
    else this.last = 0;
  };

  private emit(dt: number, moving: boolean): void {
    const f = { p: this.p, v: this.v, dt, moving };
    let busy = false;
    this.listeners.forEach((l) => {
      if (l(f)) busy = true;
    });
    this.busy = busy;
  }
}

type PagerApi = { engine: PagerEngine; go: (t: Tab) => void; tab: Tab; multi: boolean };
const PagerCtx = createContext<PagerApi | null>(null);
export const usePager = () => useContext(PagerCtx);

const LOCK_PX = 8;
const EDGE_PX = 24;
const blocked = () => !!document.querySelector('dialog[open], [role="dialog"], [role="menu"], .side-menu');

type Parts = { content: HTMLElement[]; actions: HTMLElement | null; rows: HTMLElement[] };

/**
 * «Чаты | Telegram» — две страницы в одной ленте. Палец тянет ленту 1:1, капля в переключателе
 * перетекает ровно на столько же; довёл до конца и отпустил — чат переключён.
 * Шапка и переключатель стоят на месте, едут только поиск и список (с лёгкой глубиной),
 * а строки списка чуть отстают по скорости, как жидкость.
 */
export function ListPager({ tab, chats, tg }: { tab: Tab; chats: ReactNode; tg: ReactNode | null }) {
  const root = useRef<HTMLDivElement>(null);
  const [engine] = useState(() => new PagerEngine());
  const multi = !!tg;
  engine.count = multi ? 2 : 1;
  const index = multi ? TABS.indexOf(tab) : 0;
  const tabRef = useRef(tab);
  tabRef.current = tab;

  // Telegram подгружаем не сразу: сначала дать открыться «Чатам», потом тихо подготовить соседнюю страницу
  const [tgMounted, setTgMounted] = useState(tab === 'tg');
  useEffect(() => {
    if (!multi || tgMounted) return;
    const t = window.setTimeout(() => setTgMounted(true), 1200);
    return () => window.clearTimeout(t);
  }, [multi, tgMounted]);
  const mountTg = useRef(() => setTgMounted(true));

  const go = (t: Tab) => engine.goTo(TABS.indexOf(t));
  engine.onSettle = (i) => {
    const t = TABS[i];
    if (!t || t === tabRef.current) return;
    if (t === 'tg') navigate.tg();
    else location.hash = '#/';
  };

  // маршрут сменился снаружи (кнопка «назад», ссылка) — плывём туда же
  const first = useRef(true);
  useLayoutEffect(() => {
    if (first.current) {
      first.current = false;
      engine.jump(index);
      return;
    }
    if (engine.mode === 'drag' || engine.target === index) return;
    if (document.hidden) engine.jump(index);
    else engine.goTo(index);
  }, [engine, index]);

  // отрисовка страниц из p — до первой отрисовки, чтобы соседняя страница ни на кадр не легла поверх
  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    let width = el.clientWidth || 1;
    let parts: Parts[] = [];
    let front = -1;
    let lag = 0;
    let wasMoving = false;
    const refresh = () => {
      width = el.clientWidth || 1;
      const pages = [...el.querySelectorAll<HTMLElement>(':scope > .list-pager__page')];
      parts = pages.map((pg) => {
        const pane = pg.querySelector<HTMLElement>(':scope > .pane--list');
        const content = pane ? [...pane.querySelectorAll<HTMLElement>(':scope > .pane__scroll, :scope > .empty')] : [];
        const scroll = pane?.querySelector<HTMLElement>(':scope > .pane__scroll');
        const top = scroll?.getBoundingClientRect().top ?? 0;
        const h = window.innerHeight;
        const rows = scroll
          ? [...scroll.querySelectorAll<HTMLElement>('.chat-list > li')].filter((li) => {
              const r = li.getBoundingClientRect();
              return r.bottom > top && r.top < h;
            }).slice(0, 14)
          : [];
        return { content, actions: pane?.querySelector<HTMLElement>(':scope > .topbar .topbar__actions') ?? null, rows };
      });
      front = -1;
    };
    const pages = () => [...el.querySelectorAll<HTMLElement>(':scope > .list-pager__page')];

    const draw = (f: PagerFrame): boolean => {
      if (f.moving && !wasMoving) {
        refresh();
        el.classList.add('is-moving');
      }
      const pgs = pages();
      // React мог пересоздать список посреди жеста (смена маршрута на середине) — новые узлы без сдвига
      // вставали поверх уезжающих: перемеряем, если что-то из запомненного уже не в документе
      if (parts.length !== pgs.length || parts.some((pt) => pt.content.some((c) => !c.isConnected) || pt.rows.some((r) => !r.isConnected))) refresh();
      const max = pgs.length - 1;
      const pc = clamp(f.p, -0.05, max + 0.05);
      // строки отстают пропорционально скорости — сглаживаем, чтобы дрожь пальца не трясла список
      const want = f.moving ? clamp(f.v, -4, 4) : 0;
      lag += (want - lag) * (f.dt ? Math.min(1, f.dt * 14) : 1);
      if (!f.moving && Math.abs(lag) < 0.01) lag = 0;
      const nextFront = clamp(Math.round(pc), 0, max);
      pgs.forEach((pg, i) => {
        const part = parts[i];
        const off = i - pc;
        const a = Math.min(1, Math.abs(off));
        const still = a < 0.0005;
        // только сдвиг на целые пиксели экрана: масштаб и дробные сдвиги каждый кадр заново растрируют текст — буквы дрожат
        const dpr = window.devicePixelRatio || 1;
        const tf = still ? '' : `translate3d(${(Math.round(off * width * dpr) / dpr).toFixed(2)}px,0,0)`;
        part?.content.forEach((c) => {
          c.style.transform = tf;
          // без смены прозрачности: на телефоне она перерисовывала весь список каждый кадр — мерцание
          c.style.opacity = '';
        });
        if (part?.actions) part.actions.style.opacity = still ? '' : clamp(1 - a * 2.2, 0, 1).toFixed(3);
        part?.rows.forEach((r, k) => {
          // строки едут вместе со списком: разный сдвиг строк выглядел как дрожь
          void k;
          r.style.transform = '';
        });
        pg.style.visibility = a >= 0.999 ? 'hidden' : '';
      });
      if (nextFront !== front) {
        front = nextFront;
        pgs.forEach((pg, i) => pg.classList.toggle('is-front', i === front));
      }
      if (!f.moving) {
        el.classList.remove('is-moving');
        pgs.forEach((pg, i) => {
          pg.inert = i !== front;
        });
      }
      wasMoving = f.moving;
      return lag !== 0;
    };
    const unsub = engine.subscribe(draw);
    const ro = new ResizeObserver(() => {
      refresh();
      draw({ p: engine.p, v: 0, dt: 0, moving: engine.mode !== 'idle' });
    });
    ro.observe(el);
    return () => {
      unsub();
      ro.disconnect();
    };
  }, [engine, multi, tgMounted]);

  // жест: палец тянет ленту; с капли переключателя — тянет саму каплю
  useEffect(() => {
    const el = root.current;
    if (!el || !multi) return;
    type St = { x: number; y: number; id: number; mode: 'idle' | 'h'; p0: number; scale: number; lx: number; t: number; v: number; sw: boolean };
    let st: St | null = null;
    const onStart = (e: TouchEvent) => {
      st = null;
      if (e.touches.length !== 1 || blocked()) return;
      const target = e.target as HTMLElement;
      if (target.closest('input, textarea, [contenteditable="true"]')) return;
      const t = e.touches[0];
      if (t.clientX < EDGE_PX) return; // у левого края — системный «назад» Android
      mountTg.current();
      const track = target.closest<HTMLElement>('.chat-switch__track');
      const tabs = track?.querySelectorAll<HTMLElement>('.chat-switch__tab');
      const scale = tabs && tabs.length > 1 ? tabs[1].offsetLeft - tabs[0].offsetLeft : el.clientWidth;
      st = { x: t.clientX, y: t.clientY, id: t.identifier, mode: 'idle', p0: engine.p, scale: scale || 1, lx: t.clientX, t: e.timeStamp, v: 0, sw: !!track };
    };
    const onMove = (e: TouchEvent) => {
      if (!st) return;
      const t = [...e.touches].find((x) => x.identifier === st!.id);
      if (!t) return;
      const dx = t.clientX - st.x;
      const dy = t.clientY - st.y;
      if (st.mode === 'idle') {
        if (Math.max(Math.abs(dx), Math.abs(dy)) < LOCK_PX) return;
        if (Math.abs(dx) > Math.abs(dy) * 1.2) {
          // на «Чатах» слева страниц нет: свайп вправо открывает боковое меню (ChatList), не резинку
          if (!st.sw && dx > 0 && engine.p <= 0.01) {
            st = null;
            return;
          }
          st.mode = 'h';
          // поймали на лету — продолжаем с того места, где лента сейчас
          st.p0 = engine.p;
          st.x = t.clientX;
          st.lx = t.clientX;
          st.t = e.timeStamp;
        } else {
          st = null;
          return;
        }
      }
      if (e.cancelable) e.preventDefault();
      const dir = st.sw ? 1 : -1; // каплю тянем за пальцем, ленту — против
      const max = engine.count - 1;
      let p = st.p0 + (dir * (t.clientX - st.x)) / st.scale;
      // резинка за краями
      if (p < 0) p = -rubber(-p);
      else if (p > max) p = max + rubber(p - max);
      // события пальца приходят и через 1 мс — скорость по такому шагу улетала в десятки страниц/с
      const dtm = Math.max(8, e.timeStamp - st.t);
      const inst = ((dir * (t.clientX - st.lx)) / st.scale) * (1000 / dtm);
      st.v = st.v * 0.6 + inst * 0.4;
      st.lx = t.clientX;
      st.t = e.timeStamp;
      // середина пройдена — короткий отклик (Android)
      if (Math.round(clamp(engine.p, 0, max)) !== Math.round(clamp(p, 0, max))) navigator.vibrate?.(6);
      engine.drag(p, st.v);
    };
    const onEnd = (e: TouchEvent) => {
      const s = st;
      st = null;
      if (!s || s.mode !== 'h') return;
      // палец остановился перед тем, как отпустить — броска нет
      const v = e.timeStamp - s.t > 90 ? 0 : s.v;
      if (e.type === 'touchcancel') engine.goTo(Math.round(clamp(engine.p, 0, engine.count - 1)));
      else engine.release(v);
    };
    // тачпад ноутбука: горизонтальный жест двумя пальцами листает по одной странице
    let wheelAcc = 0;
    let wheelLock = 0;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || Math.abs(e.deltaX) <= Math.abs(e.deltaY) * 1.2 || blocked()) return;
      e.preventDefault();
      if (e.timeStamp < wheelLock) return;
      wheelAcc += e.deltaX;
      if (Math.abs(wheelAcc) > 50) {
        mountTg.current();
        engine.goTo(Math.round(engine.target) + (wheelAcc > 0 ? 1 : -1));
        wheelAcc = 0;
        wheelLock = e.timeStamp + 550;
      }
    };
    el.addEventListener('touchstart', onStart, { passive: true });
    el.addEventListener('touchmove', onMove, { passive: false });
    el.addEventListener('touchend', onEnd, { passive: true });
    el.addEventListener('touchcancel', onEnd, { passive: true });
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      el.removeEventListener('touchstart', onStart);
      el.removeEventListener('touchmove', onMove);
      el.removeEventListener('touchend', onEnd);
      el.removeEventListener('touchcancel', onEnd);
      el.removeEventListener('wheel', onWheel);
    };
  }, [engine, multi]);

  return (
    <PagerCtx.Provider value={{ engine, go, tab, multi }}>
      <div ref={root} className={`list-pager${multi ? ' list-pager--multi' : ''}`}>
        <div className="list-pager__page is-front">{chats}</div>
        {multi && (
          <div className="list-pager__page">
            {tgMounted ? tg : <section className="pane pane--list"><div className="empty"><span className="rl-spinner" /></div></section>}
          </div>
        )}
      </div>
    </PagerCtx.Provider>
  );
}

/** Сопротивление за краем: чем дальше тянешь, тем туже. */
function rubber(x: number): number {
  return (1 - 1 / (x * 1.6 + 1)) * 0.18;
}
