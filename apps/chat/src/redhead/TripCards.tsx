import { useEffect, useState } from 'react';
import type { MatrixClient } from 'matrix-js-sdk';
import { Button, Card, Modal, toast } from '../components/ui';
import { apiError, tripAction, type Trip } from './api';
import { openTicket, saveTrips, useTrips } from './trips';
import './trips.css';

/** За сколько до отправления начинает заполняться полоса (как в уведомлении Android). */
const BEFORE_MS = 3 * 3600_000;

/** «27.12 14:35» — местное время билета: берём из строки как есть, без перевода в пояс телефона. */
const local = (iso: string): string => `${iso.slice(8, 10)}.${iso.slice(5, 7)} ${iso.slice(11, 16)}`;

/** Что осталось и доля полосы: до отправления, в пути или уже прибыли. */
function progress(t: Trip, now: number): { text: string; frac: number | null } {
  const dep = Date.parse(t.depart_at);
  const arr = t.arrive_at ? Date.parse(t.arrive_at) : null;
  const left = (to: number) => {
    const min = Math.ceil((to - now) / 60_000);
    return `${Math.floor(min / 60)}:${String(min % 60).padStart(2, '0')}`;
  };
  const clamp = (v: number) => Math.min(1, Math.max(0, v));
  if (now < dep) return { text: `До отправления осталось ${left(dep)}`, frac: clamp(1 - (dep - now) / BEFORE_MS) };
  if (arr === null) return { text: 'В пути', frac: null };
  if (now < arr) return { text: `В пути, осталось ${left(arr)}`, frac: clamp((now - dep) / (arr - dep)) };
  return { text: 'Прибыли', frac: 1 };
}

/** Карточки поездок вверху экрана RedHead; нет поездок — ничего не рисуем. */
export function TripCards({ client }: { client: MatrixClient }) {
  const trips = useTrips();
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState<Trip | null>(null);

  useEffect(() => {
    const tick = () => setNow(Date.now());
    const timer = window.setInterval(tick, 10_000);
    document.addEventListener('visibilitychange', tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, []);

  if (!trips.length) return null;

  const fail = (e: unknown) => toast(apiError(e instanceof Error ? e.message : ''), { variant: 'error' });

  const act = async (body: Parameters<typeof tripAction>[1]) => {
    if (busy) return;
    setBusy(true);
    try {
      saveTrips(client, (await tripAction(client, body)).trips);
      setNow(Date.now());
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="trips">
      {trips.map((t) => {
        const p = progress(t, now);
        const place = [t.carriage && `вагон ${t.carriage}`, t.seat && `место ${t.seat}`].filter(Boolean).join(', ');
        return (
          <Card key={t.id} solid className="trip">
            <div className="trip__route">
              {t.from} → {t.to}
            </div>
            <div className="trip__meta">
              {[`${t.kind === 'flight' ? 'Рейс' : 'Поезд'} ${t.number}`, place, t.delay_min > 0 && `задержка ${t.delay_min} мин`].filter(Boolean).join(' · ')}
            </div>
            <div className="trip__times">
              <span>Отправление {local(t.depart_at)}</span>
              {t.arrive_at && <span>Прибытие {local(t.arrive_at)}</span>}
            </div>
            <div className="trip__left">{p.text}</div>
            {p.frac !== null && (
              <div className="trip__bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(p.frac * 100)}>
                <span style={{ width: `${p.frac * 100}%` }} />
              </div>
            )}
            <div className="trip__actions">
              {t.ticket_url && (
                <Button variant="primary" size="sm" onClick={() => void openTicket(client, t).catch(fail)}>
                  Билет
                </Button>
              )}
              <Button variant="secondary" size="sm" disabled={busy} onClick={() => void act({ id: t.id, action: 'delay', minutes: 10 })}>
                +10 мин
              </Button>
              <Button variant="secondary" size="sm" disabled={busy} onClick={() => void act({ id: t.id, action: 'delay', minutes: 30 })}>
                +30 мин
              </Button>
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => setRemoving(t)}>
                Удалить
              </Button>
            </div>
          </Card>
        );
      })}
      {removing && (
        <Modal
          open
          backCloses
          onClose={() => setRemoving(null)}
          title="Удалить поездку?"
          actions={
            <>
              <Button variant="secondary" onClick={() => setRemoving(null)}>
                Отмена
              </Button>
              <Button
                variant="primary"
                onClick={() => {
                  void act({ id: removing.id, action: 'delete' });
                  setRemoving(null);
                }}
              >
                Удалить
              </Button>
            </>
          }
        >
          <p>
            {removing.from} → {removing.to}, {local(removing.depart_at)}
          </p>
        </Modal>
      )}
    </div>
  );
}
