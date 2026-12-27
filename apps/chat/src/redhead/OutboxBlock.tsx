import { useEffect, useRef, useState } from 'react';
import type { MatrixClient } from 'matrix-js-sdk';
import { Button, Card } from '../components/ui';
import { remove, sendNow, subscribe, subscribeSent, type OutboxEntry } from './outbox';
import './v3/rh3.css';
import './trips.css';

const fmtAt = (iso: string): string =>
  new Date(iso).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

function describe(e: OutboxEntry): string {
  switch (e.kind) {
    case 'message':
      return e.payload.text;
    case 'water':
      return `вода ${e.payload.ml} мл`;
    case 'water-undo':
      return 'отмена воды';
    case 'photo':
      return 'фото еды';
    case 'note':
      return `заметка: ${e.payload.text || e.payload.files.map((f) => f.name).join(', ')}`;
  }
}

/** Записи, ждущие связи; очередь пуста — ничего не рисуем. onSent — что-то ушло, перечитать экран. */
export function OutboxBlock({ client, onSent }: { client: MatrixClient; onSent: () => void }) {
  const [entries, setEntries] = useState<OutboxEntry[]>([]);
  const [busy, setBusy] = useState(false);
  const sentRef = useRef(onSent);
  sentRef.current = onSent;

  useEffect(() => subscribe(setEntries), []);
  useEffect(() => subscribeSent(() => sentRef.current()), []);

  if (!entries.length) return null;

  const onSendNow = async () => {
    setBusy(true);
    try {
      await sendNow(client);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="trips">
      <Card solid className="trip">
        <div className="trip__route" role="status">
          Ждёт связи: {entries.length}
        </div>
        <ul className="rh3-hist__list">
          {entries.map((e) => (
            <li key={e.id}>
              <div className="rh3-hist__row">
                <span className="rh3-hist__time">{fmtAt(e.at)}</span>
                <span className="rh3-hist__name">{describe(e)}</span>
                <Button variant="ghost" size="sm" aria-label={`Удалить: ${describe(e)}`} onClick={() => void remove(e.id)}>
                  Удалить
                </Button>
              </div>
              {e.error && <div className="rl-hint rl-hint--error">{e.error}</div>}
            </li>
          ))}
        </ul>
        <div className="trip__actions">
          <Button variant="secondary" size="sm" disabled={busy} onClick={() => void onSendNow()}>
            Отправить сейчас
          </Button>
        </div>
      </Card>
    </div>
  );
}
