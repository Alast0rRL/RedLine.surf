import { useEffect, useRef, useState } from 'react';
import type { MatrixClient } from 'matrix-js-sdk';
import { Button, Icon, Modal } from '../../components/ui';
import { RedHeadAuthError, addWater, apiError, getHistory, sendMessage, sendPhoto, type RedHeadHistory, type RedHeadHistoryKind, type RedHeadItem, type RedHeadSleepPhase, type RedHeadSleepQuality, type RedHeadWater } from '../api';
import { clearNativeMealReminder, clearNativeWaterReminder } from '../../lib/native';
import { payloadKey, useFoodSubmit } from './useFoodSubmit';
import { QUEUED_TEXT, sendOrQueue } from '../outbox';

/*
 * История еды, воды или сна: нажатие на модуль «Еда» / «Вода» / «Сон» на главном экране RedHead
 * (SPEC 3.3: «Еда — нажатие — подробно (БЖУ, приёмы)»). Сверху — полоски за 7 дней (нажатие
 * на полоску открывает тот день), стрелки листают по дню, ниже — записи выбранного дня.
 */

const WEEKDAY = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];
const MONTH = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];

const parseDay = (s: string) => {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
};
const fmtDay = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const shiftDay = (s: string, n: number) => {
  const d = parseDay(s);
  d.setDate(d.getDate() + n);
  return fmtDay(d);
};

function dayTitle(day: string, today: string): string {
  if (day === today) return 'Сегодня';
  if (day === shiftDay(today, -1)) return 'Вчера';
  const d = parseDay(day);
  return `${WEEKDAY[d.getDay()]}, ${d.getDate()} ${MONTH[d.getMonth()]}`;
}

const liters = (ml: number) => `${(ml / 1000).toFixed(ml % 1000 === 0 ? 0 : 1).replace('.', ',')} л`;
/** «24 ноября» — без дня недели. */
export const dayMonth = (s: string) => `${parseDay(s).getDate()} ${MONTH[parseDay(s).getMonth()]}`;
const duration = (min: number) => `${Math.floor(min / 60)} ч ${String(min % 60).padStart(2, '0')} мин`;
const fmt1 = (n: number) => String(Math.round(n));
const firstLine = (items: RedHeadItem[]) => {
  const out = items.find((it) => it.direction !== 'in');
  return out?.text.split('\n')[0]?.trim() || 'Записала';
};

export const PHASES: { id: RedHeadSleepPhase; label: string }[] = [
  { id: 'deep', label: 'Глубокий' },
  { id: 'light', label: 'Лёгкий' },
  { id: 'rem', label: 'Быстрый' },
  { id: 'awake', label: 'Не спал' },
];
export const short = (min: number) => (min < 60 ? `${min} мин` : duration(min));

/** Качество ночи: оценка, фазы по ходу ночи (у каждой своя дорожка) рядом с обычными, пульс и кислород. */
function SleepQuality({ q, usual }: { q: RedHeadSleepQuality; usual?: Record<RedHeadSleepPhase, number> | null }) {
  const asleep = q.deep + q.light + q.rem;
  const body = [
    q.hr && `Пульс ${q.hr}${q.hr_min ? `, минимум ${q.hr_min}` : ''}`,
    q.spo2 && `Кислород ${q.spo2} %${q.spo2_min ? `, минимум ${q.spo2_min} %` : ''}`,
  ].filter(Boolean);
  return (
    <div className="rh3-sleep">
      {q.score !== null && (
        <p className="rh3-sleep__score">
          Качество <strong>{q.score}</strong> из 100
        </p>
      )}
      <ul className="rh3-sleep__phases">
        {PHASES.map(({ id, label }) => (
          <li key={id}>
            <span className="rh3-sleep__name">{label}</span>
            <span className="rh3-sleep__val">
              {short(q[id])}
              {id !== 'awake' && asleep > 0 ? ` · ${Math.round((q[id] / asleep) * 100)} %` : ''}
            </span>
            {q.stages.length > 0 && (
              <span className="rh3-sleep__lane" aria-hidden="true">
                {q.stages.map(([at, len, phase], i) =>
                  phase === id ? <i key={i} style={{ left: `${(at / q.span) * 100}%`, width: `${(len / q.span) * 100}%` }} /> : null,
                )}
              </span>
            )}
            {usual && <span className="rh3-sleep__usual">обычно {short(usual[id])}</span>}
          </li>
        ))}
      </ul>
      {body.map((line) => (
        <p key={String(line)} className="rh3-sleep__body">
          {line}
        </p>
      ))}
    </div>
  );
}

export function HistoryModal({
  client,
  kind,
  onClose,
  onAuth,
  onWater,
  onChanged,
}: {
  client: MatrixClient;
  kind: RedHeadHistoryKind;
  onClose: () => void;
  /** сервер ответил 401 — экран показывает «Войти» */
  onAuth: () => void;
  /** вода записана из окна — главный экран обновляет кольцо */
  onWater?: (w: RedHeadWater) => void;
  /** отправляли еду — главный экран перечитывает dashboard (кольцо, окно приёма) */
  onChanged?: () => void;
}) {
  // day === null — сегодня (дату «сегодня» знает только сервер: пояс владельца)
  const [day, setDay] = useState<string | null>(null);
  const [data, setData] = useState<RedHeadHistory | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  // ошибка записи — внутри окна: всплывашка оказалась бы под <dialog>
  const [addError, setAddError] = useState<string | null>(null);
  // и «записано» — тоже внутри
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [foodText, setFoodText] = useState('');
  const [foodBusy, setFoodBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const submit = useFoodSubmit(client);

  useEffect(() => {
    let alive = true;
    setError(null);
    getHistory(client, kind, day ?? undefined)
      .then((h) => alive && setData(h))
      .catch((e: unknown) => {
        if (!alive) return;
        if (e instanceof RedHeadAuthError) onAuth();
        else setError(apiError(e instanceof Error ? e.message : '', 0) || 'Не загрузилось');
      });
    return () => {
      alive = false;
    };
    // onAuth новый на каждый рендер — перезагружать из-за него незачем
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, kind, day, reload]);

  const onAdd = async () => {
    if (busy) return;
    setBusy(true);
    setAddError(null);
    setNote(null);
    try {
      const r = await sendOrQueue(client, { kind: 'water', payload: { ml: 250 } }, (id, at) => addWater(client, 250, id, at));
      clearNativeWaterReminder();
      if (r.queued) {
        setNote(QUEUED_TEXT);
        return;
      }
      onWater?.(r.result.water);
      setDay(null); // запись всегда в сегодня — показываем сегодня
      setReload((n) => n + 1);
      setNote('+250 мл');
    } catch (e) {
      if (e instanceof RedHeadAuthError) onAuth();
      else setAddError(apiError(e instanceof Error ? e.message : '', 0) || 'Не записалось');
    } finally {
      setBusy(false);
    }
  };

  const onFoodSend = async () => {
    const value = foodText.trim();
    if (!value || foodBusy) return;
    setFoodBusy(true);
    setAddError(null);
    setNote(null);
    try {
      const items = await submit(payloadKey(value), { kind: 'message', payload: { text: value } }, (id, at) =>
        sendMessage(client, value, id, at),
      );
      clearNativeMealReminder();
      setNote(items ? firstLine(items) : QUEUED_TEXT);
      setFoodText('');
      if (items) setReload((n) => n + 1);
    } catch (e) {
      if (e instanceof RedHeadAuthError) onAuth();
      else setAddError(apiError(e instanceof Error ? e.message : '', 0) || 'Не получилось, попробуйте ещё раз');
      setReload((n) => n + 1);
    } finally {
      onChanged?.();
      setFoodBusy(false);
    }
  };

  const onFoodPhoto = async (file: File | undefined) => {
    if (!file || foodBusy) return;
    setFoodBusy(true);
    setAddError(null);
    setNote(null);
    try {
      const items = await submit(payloadKey(file), { kind: 'photo', payload: { file } }, (id, at) => sendPhoto(client, file, id, at));
      clearNativeMealReminder();
      setNote(items ? firstLine(items) : QUEUED_TEXT);
      if (items) setReload((n) => n + 1);
    } catch (e) {
      if (e instanceof RedHeadAuthError) onAuth();
      else setAddError(apiError(e instanceof Error ? e.message : '', 0) || 'Не получилось, попробуйте ещё раз');
      setReload((n) => n + 1);
    } finally {
      onChanged?.();
      setFoodBusy(false);
    }
  };

  const goal = data ? (data.kind === 'food' ? data.goal_kcal : data.kind === 'water' ? data.goal_ml : data.goal_min) : null;
  const max = data ? Math.max(goal ?? 0, ...data.days.map((d) => d.value), 1) : 1;
  // выбранный день: стрелки считают от него, а не от уже загруженного — иначе быстрые нажатия теряются
  const selected = data ? (day ?? data.today) : '';
  const isToday = !!data && selected === data.today;
  const stale = !!data && selected !== data.day;
  const pick = (next: string) => setDay(data && next === data.today ? null : next);
  const step = (n: number) => setDay((cur) => {
    const next = shiftDay(cur ?? data!.today, n);
    return next >= data!.today ? null : next;
  });

  const loadFailed = (
    <div className="rh3-hist__empty" role="alert">
      <p>{error}</p>
      <Button variant="secondary" size="sm" onClick={() => setReload((n) => n + 1)}>
        Повторить
      </Button>
    </div>
  );

  const foodForm = (
        <form
          className="rh3-meal__input"
          onSubmit={(e) => {
            e.preventDefault();
            void onFoodSend();
          }}
        >
          <input
            type="text"
            value={foodText}
            onChange={(e) => setFoodText(e.target.value)}
            placeholder="Что ел?"
            aria-label="Что ел"
            disabled={foodBusy}
            enterKeyHint="send"
          />
          <Button variant="ghost" icon aria-label="Фото еды" disabled={foodBusy} onClick={() => fileRef.current?.click()}>
            <Icon name="image" />
          </Button>
          <Button
            type="submit"
            variant="primary"
            icon={!foodBusy}
            aria-label={foodBusy ? 'Считаю…' : 'Внести'}
            disabled={foodBusy || !foodText.trim()}
          >
            {foodBusy ? 'Считаю…' : <Icon name="send" />}
          </Button>
          <input
            ref={fileRef}
            type="file"
            accept="image/*"
            hidden
            onChange={(e) => {
              void onFoodPhoto(e.target.files?.[0]);
              e.target.value = '';
            }}
          />
        </form>
  );

  return (
    <Modal
      open
      onClose={onClose}
      title={kind === 'food' ? 'Еда — история' : kind === 'water' ? 'Вода — история' : 'Сон — история'}
      className="rh3-hist"
      backCloses
      actions={
        kind === 'water' ? (
          <Button variant="primary" size="sm" disabled={busy} onClick={() => void onAdd()}>
            +250 мл
          </Button>
        ) : undefined
      }
    >
      {!data && !error && <p className="rh3-hist__empty">Загружаю…</p>}
      {error && !data && loadFailed}
      {/* без связи история не грузится, а записать еду всё равно можно */}
      {error && !data && kind === 'food' && foodForm}
      {data && (
        <>
          <div className={`rh3-hist__week rh3-hist__week--${kind}`} role="list">
            {data.days.map((d) => {
              const short = parseDay(d.day);
              return (
                <button
                  key={d.day}
                  type="button"
                  role="listitem"
                  className={`rh3-hist__bar${d.day === selected ? ' is-current' : ''}${goal && d.value >= goal ? ' is-done' : ''}`}
                  onClick={() => pick(d.day)}
                  aria-label={`${dayTitle(d.day, data.today)}: ${kind === 'food' ? `${d.value} ккал` : kind === 'water' ? `${d.value} мл` : duration(d.value)}`}
                >
                  <span className="rh3-hist__col">
                    <span className="rh3-hist__fill" style={{ height: `${Math.round((d.value / max) * 100)}%` }} />
                    {goal ? <span className="rh3-hist__goal" style={{ bottom: `${Math.round((goal / max) * 100)}%` }} /> : null}
                  </span>
                  <span className="rh3-hist__wd">{WEEKDAY[short.getDay()]}</span>
                </button>
              );
            })}
          </div>

          <div className="rh3-hist__nav">
            <Button variant="ghost" size="sm" aria-label="Предыдущий день" onClick={() => step(-1)}>
              ‹
            </Button>
            <div className="rh3-hist__day">
              <strong>{dayTitle(selected, data.today)}</strong>
              <span>
                {stale
                  ? error ? '—' : <span className="rl-spinner" role="status" aria-label="Загружаю день" />
                  : data.kind === 'food'
                    ? `${data.total.kcal}${data.goal_kcal ? ` из ${data.goal_kcal}` : ''} ккал`
                    : data.kind === 'water'
                      ? `${liters(data.days[data.days.length - 1].value)} из ${liters(data.goal_ml)}`
                      : data.night ? duration(data.night.minutes) : '—'}
              </span>
            </div>
            <Button
              variant="ghost"
              size="sm"
              aria-label="Следующий день"
              disabled={isToday}
              onClick={() => step(1)}
            >
              ›
            </Button>
          </div>
          {error && loadFailed}

          {stale ? null : data.kind === 'food' ? (
            <>
              <div className="rh3-hist__macros">
                <span>Б {fmt1(data.total.protein)} г</span>
                <span>Ж {fmt1(data.total.fat)} г</span>
                <span>У {fmt1(data.total.carbs)} г</span>
                {data.total.drafts_kcal > 0 && <span className="is-muted">+{data.total.drafts_kcal} ккал ждут</span>}
              </div>
              {data.meals.length === 0 ? (
                <p className="rh3-hist__empty">Записей нет</p>
              ) : (
                <ul className="rh3-hist__list">
                  {data.meals.map((m) => (
                    <li key={m.id} className={m.draft ? 'is-draft' : undefined}>
                      <div className="rh3-hist__row">
                        <span className="rh3-hist__time">{m.time}</span>
                        <span className="rh3-hist__name">
                          {m.name || 'Приём'}
                          {m.draft && <em> · черновик</em>}
                        </span>
                        <span className="rh3-hist__val">{m.kcal} ккал</span>
                      </div>
                      <ul className="rh3-hist__items">
                        {m.items.map((it, i) => (
                          <li key={i}>
                            <span>
                              {it.name}
                              {it.grams ? `, ${it.grams} г` : it.qty ? `, ${it.qty}` : ''}
                            </span>
                            <span>{it.kcal ?? '?'}</span>
                          </li>
                        ))}
                      </ul>
                    </li>
                  ))}
                </ul>
              )}
              {isToday && foodForm}
            </>
          ) : data.kind === 'sleep' ? (
            <>
              {data.night ? (
                <ul className="rh3-hist__list">
                  <li>
                    <div className="rh3-hist__row">
                      <span className="rh3-hist__time">{data.night.start}</span>
                      <span className="rh3-hist__name">уснул · проснулся {data.night.end}</span>
                      <span className="rh3-hist__val">{data.night.source === 'manual' ? 'вручную' : 'с часов'}</span>
                    </div>
                  </li>
                </ul>
              ) : (
                <p className="rh3-hist__empty">Сна за эту ночь нет</p>
              )}
              {data.night?.quality ? (
                <SleepQuality q={data.night.quality} usual={data.usual} />
              ) : (
                data.night && <p className="rh3-hist__empty">Фаз сна за эту ночь часы не дали</p>
              )}
              {data.last_day && data.last_day <= shiftDay(data.today, -2) && (
                <p className="rh3-hist__empty">Последний сон пришёл {dayMonth(data.last_day)}</p>
              )}
            </>
          ) : data.items.length === 0 ? (
            <p className="rh3-hist__empty">Записей нет</p>
          ) : (
            <ul className="rh3-hist__list">
              {data.items.map((w) => (
                <li key={w.id}>
                  <div className="rh3-hist__row">
                    <span className="rh3-hist__time">{w.time}</span>
                    <span className="rh3-hist__name">Вода</span>
                    <span className="rh3-hist__val">{w.ml} мл</span>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      {note && (
        <p className="rh3-hist__note" role="status" ref={(el) => el?.scrollIntoView({ block: 'nearest' })}>
          {note}
        </p>
      )}
      {addError && (
        <p className="rl-hint rl-hint--error" role="alert" ref={(el) => el?.scrollIntoView({ block: 'nearest' })}>
          {addError}
        </p>
      )}
    </Modal>
  );
}
