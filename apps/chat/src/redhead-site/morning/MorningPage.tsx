import { useEffect, useRef, useState, type ReactNode } from 'react';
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
  weather: { min: number; max: number; text: string; wind: number; city: string } | null;
  place: string | null;
  tasks: { title: string; overdue: boolean; due: string | null }[] | null;
  plan: string | null;
};
/** waiting — сон ещё едет от часов; failed — сервер не ответил. */
export type MorningState = { page: MorningData | null; waiting: boolean; failed: boolean };
export type MorningAction = 'close' | 'open' | 'retry';

const NORM_MIN = 7 * 60;
const NORM_MAX = 9 * 60;
const DEEP_SHARE = 0.15; // та же норма, что в окне сна (HistoryModal)

const num = (n: number) => n.toLocaleString('ru-RU');
const signed = (n: number) => (n < 0 ? `−${-n}` : String(n));
const litres = (ml: number) => (ml / 1000).toFixed(ml % 100 ? 2 : 1).replace(/[.,]?0+$/, '').replace('.', ',');

function sleepVerdict(min: number): string {
  if (min > NORM_MAX) return `больше нормы на ${lasted(min - NORM_MAX)}`;
  if (min < NORM_MIN) return `меньше нормы на ${lasted(NORM_MIN - min)}`;
  return 'в норме';
}

function Row({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div className="mp-row">
      <span>{name}</span>
      <div>{children}</div>
    </div>
  );
}

function SleepSlide({ page, waiting }: { page: MorningData; waiting: boolean }) {
  const { sleep, weather, place } = page;
  const q = sleep?.quality;
  return (
    <>
      {sleep ? (
        <>
          <p className="mp-big">
            {Math.floor(sleep.minutes / 60)}:{String(sleep.minutes % 60).padStart(2, '0')}
          </p>
          <p className="mp-lead">
            сна, {sleepVerdict(sleep.minutes)}
            {q && <span>Глубокого {lasted(q.deep)}, норма {lasted(Math.round((sleep.minutes * DEEP_SHARE) / 5) * 5)}</span>}
          </p>
          {q && q.stages.length > 0 && <SleepChart q={q} start={sleep.start} end={sleep.end} />}
        </>
      ) : (
        <>
          <p className="mp-big mp-big--text">{page.night ? 'Добрый вечер' : 'Доброе утро'}</p>
          <p className="mp-lead mp-lead--wait">
            {waiting && <i className="rl-spinner" />}
            {waiting ? 'Загружаю сон с часов' : 'Часы пока не отдали сон. Он появится в RedHead, как только придёт.'}
          </p>
        </>
      )}
      <div className="mp-rows">
        {weather && (
          <Row name="На улице">
            {signed(weather.min)}…{signed(weather.max)}°, {weather.text}, ветер {weather.wind} м/с
          </Row>
        )}
        {place && <Row name="Где ты">{place}</Row>}
      </div>
    </>
  );
}

function TodaySlide({ page }: { page: MorningData }) {
  const all = page.tasks ?? [];
  const groups = [
    { name: null, items: all.filter((t) => !t.overdue) },
    { name: 'Просрочено', items: all.filter((t) => t.overdue) },
  ];
  return (
    <>
      <h1>{page.night ? 'На смену' : 'Сегодня'}</h1>
      {page.tasks === null && <p className="mp-empty">Задачи не загрузились</p>}
      {page.tasks?.length === 0 && <p className="mp-empty">Задач на сегодня нет</p>}
      {groups.map(
        ({ name, items }) =>
          items.length > 0 && (
            <section key={name ?? 'today'}>
              {name && <h2>{name}</h2>}
              <ul className="mp-tasks">
                {items.map((t, i) => (
                  <li key={i}>{t.title}</li>
                ))}
              </ul>
            </section>
          ),
      )}
      {page.plan && (
        <section>
          <h2>План</h2>
          <p className="mp-plan">{page.plan}</p>
        </section>
      )}
    </>
  );
}

function Total({ name, value, unit, goal, goalText, tone, note }: { name: string; value: number; unit: string; goal: number | null; goalText: string; tone: 'food' | 'water'; note: ReactNode }) {
  return (
    <section className={`mp-total is-${tone}`}>
      <h2>{name}</h2>
      <p>
        <b>{unit}</b> {goal !== null && <span>из {goalText}</span>}
      </p>
      {goal !== null && (
        <div className="mp-bar">
          <i style={{ width: `${Math.min(value / goal, 1) * 100}%` }} />
        </div>
      )}
      {note}
    </section>
  );
}

function YesterdaySlide({ page }: { page: MorningData }) {
  const t = page.totals!;
  const over = t.kcal_goal === null ? 0 : t.yesterday.kcal - t.kcal_goal;
  const dry = t.water_goal - t.yesterday.water;
  return (
    <>
      <h1>Вчера</h1>
      <Total
        name="Еда"
        tone="food"
        value={t.yesterday.kcal}
        unit={num(t.yesterday.kcal)}
        goal={t.kcal_goal}
        goalText={`${num(t.kcal_goal ?? 0)} ккал`}
        note={
          t.yesterday.kcal === 0 ? <p className="mp-note">Ничего не записано</p> : over > 0 ? <p className="mp-note is-warn">Лишние {num(over)} ккал</p> : null
        }
      />
      <Total
        name="Вода"
        tone="water"
        value={t.yesterday.water}
        unit={`${litres(t.yesterday.water)} л`}
        goal={t.water_goal}
        goalText={`${litres(t.water_goal)} л`}
        note={dry > 0 ? <p className="mp-note">Не хватило {litres(dry)} л</p> : null}
      />
      {(t.week.kcal !== null || t.week.water !== null) && (
        <section>
          <h2>В среднем за неделю</h2>
          <div className="mp-rows">
            {t.week.kcal !== null && <Row name="Еда">{num(t.week.kcal)} ккал в день</Row>}
            {t.week.water !== null && <Row name="Вода">{litres(Math.round(t.week.water / 100) * 100)} л в день</Row>}
          </div>
        </section>
      )}
    </>
  );
}

/** Утренняя страница на телефоне: сон, сегодня и вчера листаются пальцем. */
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
    <SleepSlide key="sleep" page={page} waiting={waiting} />,
    <TodaySlide key="today" page={page} />,
    ...(page.totals ? [<YesterdaySlide key="yesterday" page={page} />] : []),
  ];
  const go = (i: number) => pager.current?.scrollTo({ left: i * pager.current.clientWidth, behavior: 'smooth' });
  const last = at >= slides.length - 1;
  const title = new Date(`${page.date}T12:00`).toLocaleDateString('ru-RU', { weekday: 'long', day: 'numeric', month: 'long' });
  return (
    <div className="mp">
      <header className="mp-top">
        <div className="mp-bars" aria-hidden="true">
          {slides.map((s, i) => (
            <i key={s.key} className={i <= at ? 'is-on' : undefined} />
          ))}
        </div>
        <div className="mp-head">
          <span>{title[0].toUpperCase() + title.slice(1)}</span>
          <button type="button" aria-label="Закрыть" onClick={() => act('close')}>
            <Icon name="close" />
          </button>
        </div>
      </header>
      <div className="mp-pager" ref={pager} onScroll={(e) => setAt(Math.round(e.currentTarget.scrollLeft / e.currentTarget.clientWidth))}>
        {slides.map((s) => (
          <div key={s.key} className="mp-slide">
            {s}
          </div>
        ))}
      </div>
      <div className="mp-foot">
        <button type="button" className="mp-btn" onClick={() => (last ? act('open') : go(at + 1))}>
          {last ? 'Открыть RedHead' : 'Дальше'}
        </button>
      </div>
    </div>
  );
}
