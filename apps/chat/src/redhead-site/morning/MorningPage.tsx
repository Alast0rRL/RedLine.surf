import { useEffect, useRef, useState } from 'react';
import type { RedHeadNight } from '../../redhead/api';
import { SleepChart, lasted } from '../../redhead/v3/SleepChart';
import { Icon } from '../../components/ui';
import './morning.css';

/** GET /mari/morning → page (apps/redhead-server/redhead/plans/page.py). Чего нет — null. */
export type MorningData = {
  date: string;
  night: boolean;
  sleep: RedHeadNight | null;
  totals: {
    kcal_goal: number | null;
    water_goal: number;
    yesterday: { kcal: number; water: number };
    week: { kcal: number | null; water: number | null };
  } | null;
  weather: {
    min: number;
    max: number;
    now: number | null;
    sky: 'sun' | 'cloud' | 'rain' | 'snow';
    text: string;
    wet: number;
    wind: number;
    city: string;
  } | null;
  /** days: null — даты в календаре нет; last — считаем до последнего дня, а не до первого. */
  terms: { days: number | null; label: string; date: string | null; last: boolean }[] | null;
  trip: { kind: string; from: string; to: string; depart_at: string } | null;
  day: { timed: { time: string; title: string }[]; free: string[]; late: string[]; tasks_ok: boolean } | null;
  remind: { days: number; title: string; note: 'session' | 'birthday' | null; date: string | null; time: string | null }[];
  plan: string | null;
};
/** waiting — сон ещё едет от часов; failed — сервер не ответил. */
export type MorningState = { page: MorningData | null; waiting: boolean; failed: boolean };
export type MorningAction = 'close' | 'open' | 'retry';

const NORM_MIN = 7 * 60;
const DEEP_SHARE = 0.15; // те же нормы, что в окне сна (HistoryModal)
const REM_SHARE = 0.225;

const num = (n: number) => n.toLocaleString('ru-RU');
const signed = (n: number) => (n < 0 ? `−${-n}` : String(n));
const litres = (ml: number) => (ml / 1000).toFixed(ml % 100 ? 2 : 1).replace(/[.,]?0+$/, '').replace('.', ',');

const plural = (n: number, one: string, few: string, many: string) =>
  n % 10 === 1 && n % 100 !== 11 ? one : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14) ? few : many;
const dayMonth = (iso: string) => new Date(iso.slice(0, 10) + 'T12:00').toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' });
const round5 = (n: number) => Math.round(n / 5) * 5;

const SKY = {
  sun: 'M12 7.5a4.5 4.5 0 1 1 0 9 4.5 4.5 0 0 1 0-9M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4',
  cloud: 'M7 18.5a4.5 4.5 0 0 1-.4-9 6 6 0 0 1 11.3 1.3A3.9 3.9 0 0 1 17.5 18.5Z',
  rain: 'M7 14.5a4 4 0 0 1-.4-8 6 6 0 0 1 11.3 1.2A3.5 3.5 0 0 1 17.5 14.5ZM8 18l-1 3M12.5 18l-1 3M17 18l-1 3',
  snow: 'M7 14.5a4 4 0 0 1-.4-8 6 6 0 0 1 11.3 1.2A3.5 3.5 0 0 1 17.5 14.5ZM8 18.5v.1M12 18.5v.1M16 18.5v.1M10 21.5v.1M14 21.5v.1',
};

function weatherTip(w: NonNullable<MorningData['weather']>): string {
  const cold = w.now ?? w.min;
  if (w.sky === 'rain' && w.wet >= 40) return 'возьми зонт';
  if (cold <= -25) return 'мороз, утеплись как следует';
  if (cold <= -10) return 'одевайся тепло';
  if (w.wind >= 10) return `сильный ветер, ${w.wind} м/с`;
  return `ветер ${w.wind} м/с`;
}

function Clock() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const id = window.setInterval(() => setNow(new Date()), 5000);
    return () => window.clearInterval(id);
  }, []);
  return (
    <b>
      {now.getHours()}:{String(now.getMinutes()).padStart(2, '0')}
    </b>
  );
}

function Now({ page }: { page: MorningData }) {
  const w = page.weather;
  const title = new Date(`${page.date}T12:00`).toLocaleDateString('ru-RU', { weekday: 'long', day: 'numeric', month: 'long' });
  return (
    <div className="mp-now">
      <div>
        <Clock />
        <span>{title}</span>
      </div>
      {w && (
        <div className="mp-sky">
          <b>
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d={SKY[w.sky]} />
            </svg>
            {signed(w.now ?? w.min)}°
          </b>
          <span>
            {w.text}, днём {signed(w.max)}°
            <br />
            {weatherTip(w)}
          </span>
        </div>
      )}
    </div>
  );
}

function Trip({ trip }: { trip: NonNullable<MorningData['trip']> }) {
  return (
    <div className="mp-card mp-trip">
      <b>{trip.kind === 'train' ? 'Поезд' : 'Самолёт'}</b> {[trip.from, trip.to].filter(Boolean).join(' – ')}
      <span>
        {dayMonth(trip.depart_at)}, {trip.depart_at.slice(11, 16)}
      </span>
    </div>
  );
}

/** Строками внизу, без плиток (владелец 02.01.2027): сессия, а вахта — когда она есть в календаре. */
function Terms({ terms }: { terms: NonNullable<MorningData['terms']> }) {
  return (
    <div className="mp-terms">
      {terms
        .filter((t) => t.days !== null && t.date && t.label !== 'ещё дома')
        .map((t) => (
          <p key={t.label}>
            {t.label[0].toUpperCase() + t.label.slice(1)}
            <span>
              <b>
                {t.days} {plural(t.days!, 'день', 'дня', 'дней')}
              </b>{' '}
              {dayMonth(t.date!)}
            </span>
          </p>
        ))}
    </div>
  );
}

type Need = { name: string; have: number; need: number };

/** Чего не хватило за ночь и насколько: сначала то, чего меньше всего от нужного. */
function judge(sleep: RedHeadNight) {
  const q = sleep.quality;
  const needs: Need[] = [{ name: 'Весь сон', have: sleep.minutes, need: NORM_MIN }];
  if (q) {
    needs.push({ name: 'Глубокий', have: q.deep, need: round5(sleep.minutes * DEEP_SHARE) });
    needs.push({ name: 'Быстрый', have: q.rem, need: round5(sleep.minutes * REM_SHARE) });
  }
  const worst = needs.reduce((a, b) => (b.have / b.need < a.have / a.need ? b : a));
  const share = worst.have / worst.need;
  const [all] = needs;
  const tone = all.have < 300 || share < 0.5 ? 'bad' : share < 0.9 ? 'mid' : 'good';
  return { needs, worst, tone, short: all.have / all.need < 0.9 } as const;
}
const VERDICT = { bad: 'Спал плохо', mid: 'Спал так себе', good: 'Выспался' };
const LEVEL = { awake: 0, rem: 1, light: 2, deep: 3 };

/** Ночь одним взглядом; часы и длительность каждой фазы — в SleepChart по нажатию. */
function Night({ sleep, q }: { sleep: RedHeadNight; q: NonNullable<RedHeadNight['quality']> }) {
  return (
    <>
      <div className="mp-night" aria-hidden="true">
        {q.stages.map(([from, len, phase]) => (
          <i key={from} className={`is-${phase}`} style={{ left: `${(from / q.span) * 100}%`, width: `${(len / q.span) * 100}%`, top: `${LEVEL[phase] * 25}%` }} />
        ))}
      </div>
      <p className="mp-hours">
        <span>{sleep.start}</span>
        <span>{sleep.end}</span>
      </p>
    </>
  );
}

function SleepCard({ sleep }: { sleep: RedHeadNight }) {
  const [open, setOpen] = useState(false);
  const q = sleep.quality;
  const { needs, worst, tone, short } = judge(sleep);
  const good = tone === 'good';
  const [endH, endM] = sleep.end.split(':').map(Number);
  const bed = (round5(endH * 60 + endM) - NORM_MIN - 60 + 1440) % 1440;
  const sane = bed >= 21 * 60 || bed <= 3 * 60; // после дневного сна совет «ляг до» не нужен
  const tip = short && sane
    ? `Чтобы выспаться, сегодня ляг до ${Math.floor(bed / 60)}:${String(bed % 60).padStart(2, '0')}`
    : !good && worst.name === 'Глубокий'
      ? 'Вечером без кофе и тяжёлой еды'
      : null;
  const lacking = needs.filter((n) => n.have / n.need < 0.9);
  const shown = lacking.length > 0 ? lacking : needs.slice(1, 2);
  return (
    <section className={`mp-card mp-sleep is-${tone}`}>
      <div className="mp-verdict">
        <h2>{VERDICT[tone]}</h2>
        <span>{lasted(sleep.minutes)}</span>
      </div>
      {q && q.stages.length > 0 && (open ? <SleepChart q={q} start={sleep.start} end={sleep.end} /> : <Night sleep={sleep} q={q} />)}
      {shown.map((n) => {
        const lack = n.need - n.have;
        return (
          <div key={n.name} className="mp-need">
            <p>
              <span>
                {n.name} <b>{lasted(n.have)}</b> из {lasted(n.need)}
              </span>
              {lack > 0 && <b className="is-lack">−{lasted(lack)}</b>}
            </p>
            <div>
              <i style={{ flexGrow: Math.min(n.have, n.need) }} />
              {lack > 0 && <i className="is-lack" style={{ flexGrow: lack }} />}
            </div>
          </div>
        );
      })}
      {tip && <p className="mp-tip">{tip}</p>}
      {q && q.stages.length > 0 && (
        <button type="button" className="mp-more" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? 'Скрыть фазы' : 'Фазы по часам'}
        </button>
      )}
    </section>
  );
}

function MainSlide({ page, waiting }: { page: MorningData; waiting: boolean }) {
  return (
    <>
      <Now page={page} />
      {page.trip && <Trip trip={page.trip} />}
      {page.sleep ? (
        <SleepCard key={page.date} sleep={page.sleep} />
      ) : (
        <p className="mp-card mp-lead--wait">
          {waiting && <i className="rl-spinner" />}
          {waiting ? 'Загружаю сон с часов' : 'Часы пока не отдали сон. Он появится в RedHead, как только придёт.'}
        </p>
      )}
      {page.terms && <Terms terms={page.terms} />}
    </>
  );
}

function List({ name, items, late }: { name: string; items: string[]; late?: boolean }) {
  if (items.length === 0) return null;
  return (
    <section className={`mp-card mp-list${late ? ' is-late' : ''}`}>
      <h2>{name}</h2>
      <ul>
        {items.map((t, i) => (
          <li key={i}>{t}</li>
        ))}
      </ul>
    </section>
  );
}

function TodaySlide({ page }: { page: MorningData }) {
  const d = page.day;
  const empty = d && d.timed.length + d.free.length + d.late.length === 0;
  return (
    <>
      <h1>{page.night ? 'На смену' : 'Сегодня'}</h1>
      {(!d || !d.tasks_ok) && <p className="mp-empty">Задачи не загрузились</p>}
      {d?.tasks_ok && empty && <p className="mp-empty">Дел на сегодня нет</p>}
      {d && d.timed.length > 0 && (
        <section className="mp-card mp-list">
          <h2>По времени</h2>
          <ul>
            {d.timed.map((t, i) => (
              <li key={i}>
                <time>{t.time}</time>
                {t.title}
              </li>
            ))}
          </ul>
        </section>
      )}
      {d && <List name={d.timed.length > 0 ? 'Без времени' : 'Дела'} items={d.free} />}
      {page.plan && (
        <section className="mp-card">
          <h2>План</h2>
          <p className="mp-plan">{page.plan}</p>
        </section>
      )}
      {d && <List name={`Просрочено ${d.late.length}`} items={d.late} late />}
    </>
  );
}

function when(r: MorningData['remind'][number]): string | null {
  if (r.note === 'session') return 'скоро сессия';
  if (!r.date) return null;
  const date = new Date(`${r.date}T12:00`).toLocaleDateString('ru-RU', { weekday: 'long', day: 'numeric', month: 'long' });
  return [r.note === 'birthday' && 'день рождения', date, r.time].filter(Boolean).join(', ');
}

function RemindSlide({ page }: { page: MorningData }) {
  const { remind, totals } = page;
  return (
    <>
      <h1>Не забудь</h1>
      {remind.length === 0 && <p className="mp-empty">На неделю вперёд в календаре ничего нет</p>}
      {remind.length > 0 && (
        <section className="mp-card mp-remind">
          {remind.map((r, i) => (
            <div key={i}>
              <p className={r.days < 2 ? 'is-word' : undefined}>
                <b>{r.days === 0 ? 'сегодня' : r.days === 1 ? 'завтра' : r.days}</b>
                {r.days > 1 && plural(r.days, 'день', 'дня', 'дней')}
              </p>
              <p>
                {r.title}
                <span>{when(r)}</span>
              </p>
            </div>
          ))}
        </section>
      )}
      {totals && <Yesterday t={totals} />}
    </>
  );
}

function Yesterday({ t }: { t: NonNullable<MorningData['totals']> }) {
  const { kcal, water } = t.yesterday;
  const over = t.kcal_goal === null ? 0 : kcal - t.kcal_goal;
  const dry = t.water_goal - water;
  return (
    <section className="mp-card mp-was">
      <h2>Вчера</h2>
      <p>
        Вода <b>{litres(water)}</b> из {litres(t.water_goal)} л{dry > 0 && <span>Не хватило {litres(dry)} л, начни день со стакана</span>}
      </p>
      <p>
        Еда <b>{num(kcal)}</b>
        {t.kcal_goal !== null && ` из ${num(t.kcal_goal)}`} ккал
        {kcal === 0 ? <span>Ничего не записано</span> : over > 0 && <span className="is-warn">Лишние {num(over)} ккал</span>}
      </p>
    </section>
  );
}

/** Утренняя страница на телефоне: время, сроки и сон; дела и напоминания листаются пальцем. */
export function MorningPage({ state, act }: { state: MorningState; act: (a: MorningAction) => void }) {
  const pager = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState(0);
  const { page, waiting, failed } = state;
  const day = page?.date;
  useEffect(() => {
    pager.current?.scrollTo({ left: 0 });
  }, [day]);
  // прилипание к странице делает браузер; если он остановился между страницами — доводим сами
  useEffect(() => {
    const el = pager.current;
    if (!el) return;
    const settle = () => {
      const left = Math.round(el.scrollLeft / el.clientWidth) * el.clientWidth;
      if (Math.abs(left - el.scrollLeft) > 2) el.scrollTo({ left, behavior: 'smooth' });
    };
    el.addEventListener('scrollend', settle);
    return () => el.removeEventListener('scrollend', settle);
  }, [day]);

  if (!page) {
    return (
      <div className="mp">
        <div className="mp-slide">
          <p className="mp-big mp-big--text">Доброе утро</p>
          <p className="mp-lead mp-lead--wait">
            {!failed && <i className="rl-spinner" />}
            {failed ? 'Хоум не отвечает, сводку показать не могу.' : 'Собираю сводку'}
          </p>
        </div>
        <div className="mp-foot">
          <button type="button" className="mp-btn is-plain" onClick={() => act('close')}>
            Закрыть
          </button>
          {failed && (
            <button type="button" className="mp-btn" onClick={() => act('retry')}>
              Повторить
            </button>
          )}
        </div>
      </div>
    );
  }

  const slides = [
    { name: 'Сон', body: <MainSlide page={page} waiting={waiting} /> },
    { name: page.night ? 'Дела на смену' : 'Дела на сегодня', body: <TodaySlide page={page} /> },
    { name: 'Не забудь', body: <RemindSlide page={page} /> },
  ];
  const go = (i: number) => pager.current?.scrollTo({ left: i * pager.current.clientWidth, behavior: 'smooth' });
  const last = at >= slides.length - 1;
  return (
    <div className="mp">
      <header className="mp-top">
        <div className="mp-bars" aria-hidden="true">
          {slides.map((s, i) => (
            <i key={s.name} className={i <= at ? 'is-on' : undefined} />
          ))}
        </div>
        <div className="mp-head">
          <button type="button" aria-label="Закрыть" onClick={() => act('close')}>
            <Icon name="close" />
          </button>
        </div>
      </header>
      <div className="mp-pager" ref={pager} onScroll={(e) => setAt(Math.round(e.currentTarget.scrollLeft / e.currentTarget.clientWidth))}>
        {slides.map((s) => (
          <div key={s.name} className="mp-slide">
            {s.body}
          </div>
        ))}
      </div>
      <div className="mp-foot">
        <button type="button" className="mp-btn" onClick={() => (last ? act('open') : go(at + 1))}>
          {last ? 'Открыть RedHead' : slides[at + 1].name}
        </button>
      </div>
    </div>
  );
}
