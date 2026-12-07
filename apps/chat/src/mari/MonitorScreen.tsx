import { useCallback, useEffect, useState } from 'react';
import { useClient } from '../state/MatrixContext';
import { navigate } from '../hooks/useHashRoute';
import { Button, Icon, toast } from '../components/ui';
import { MariAuthError, getMonitor, setMonitorNotify, type MariItem, type MariMonitor } from './api';
import '../styles/mari.css';

const PAGE = 50;

/** «🛰 Мониторинг redline» в начале записи — заголовок для Telegram, в истории он лишний. */
function cleanText(text: string): string {
  return text.replace(/^🛰[^\n]*\n/, '').trim();
}

function fmtDay(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return 'Сегодня';
  if (d.toDateString() === yesterday.toDateString()) return 'Вчера';
  return d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' });
}

function fmtTime(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
}

function fmtSince(sec: number | null): string {
  if (!sec) return '';
  const d = new Date(sec * 1000);
  return d.toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

/** Состояние сейчас: что лежит (или «всё работает»). Общее для карточки на экране Мари и истории. */
export function monitorStatusText(m: Pick<MariMonitor, 'status'> | null): string {
  if (!m) return '';
  if (m.status.last_run == null) return 'Мониторинг на сервере не запущен';
  const down = m.status.down;
  if (!down.length) return 'Всё работает';
  return `Не работает: ${down.map((d) => d.title).join(', ')}`;
}

/** Переключатель «уведомлять»: выключено — записи копятся в истории молча. */
export function MonitorSwitch({ notify, onChange, busy }: { notify: boolean; onChange: (v: boolean) => void; busy?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      className="rl-switch"
      aria-label="Уведомлять о мониторинге"
      aria-checked={notify}
      disabled={busy}
      onClick={(e) => {
        e.stopPropagation();
        onChange(!notify);
      }}
    />
  );
}

export function MonitorScreen() {
  const client = useClient();
  const [data, setData] = useState<MariMonitor | null>(null);
  const [items, setItems] = useState<MariItem[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [atEnd, setAtEnd] = useState(false);
  const [busy, setBusy] = useState(false);

  const fail = useCallback((e: unknown) => {
    setError(e instanceof MariAuthError ? 'Нет доступа' : e instanceof Error ? e.message : 'Не удалось загрузить мониторинг');
  }, []);

  useEffect(() => {
    let alive = true;
    getMonitor(client, 0, PAGE).then((m) => {
      if (!alive) return;
      setData(m);
      setItems(m.items);
      setAtEnd(m.items.length < PAGE);
    }, (e) => alive && fail(e));
    return () => { alive = false; };
  }, [client, fail]);

  const more = async () => {
    const last = items.at(-1);
    if (!last || loadingMore) return;
    setLoadingMore(true);
    try {
      const m = await getMonitor(client, last.id, PAGE);
      setItems((prev) => [...prev, ...m.items.filter((it) => !prev.some((p) => p.id === it.id))]);
      setAtEnd(m.items.length < PAGE);
    } catch (e) {
      fail(e);
    } finally {
      setLoadingMore(false);
    }
  };

  const toggle = async (notify: boolean) => {
    if (!data) return;
    setBusy(true);
    setData({ ...data, notify });
    try {
      const r = await setMonitorNotify(client, notify);
      setData((d) => (d ? { ...d, notify: r.notify } : d));
    } catch (e) {
      setData((d) => (d ? { ...d, notify: !notify } : d));
      toast(e instanceof Error ? e.message : 'Не удалось переключить', { variant: 'error' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="pane pane--room mari-pane" aria-label="Мониторинг">
      <header className="topbar topbar--room">
        <Button variant="ghost" icon aria-label="Назад" className="topbar__back" onClick={() => navigate.back('#/mari')}>
          <Icon name="back" />
        </Button>
        <span className="topbar__title">
          <span className="topbar__name">Мониторинг</span>
          <span className="topbar__sub">Мари следит за серверами</span>
        </span>
      </header>

      <div className="mari-body">
        {error && <div className="mari-state">{error}</div>}
        {data && (
          <div className="mari-monitor-card">
            <div className="mari-monitor-card__row">
              <div>
                <div className="mari-monitor-card__title">Уведомлять</div>
                <div className="mari-monitor-card__note">
                  {data.notify ? 'Сбои и восстановление приходят уведомлением' : 'Без уведомлений — всё молча пишется в историю'}
                </div>
              </div>
              <MonitorSwitch notify={data.notify} onChange={(v) => void toggle(v)} busy={busy} />
            </div>
            <div className={`mari-monitor-status${data.status.down.length ? ' is-down' : ''}`}>
              {monitorStatusText(data)}
            </div>
            {data.status.down.map((d) => (
              <div key={d.key} className="mari-monitor-down">
                {d.title}{d.since ? ` — с ${fmtSince(d.since)}` : ''}
              </div>
            ))}
          </div>
        )}

        {data && !items.length && <div className="mari-state">История пока пустая</div>}
        <div className="mari-monitor-list">
          {items.map((it, i) => {
            const day = fmtDay(it.at);
            const showDay = i === 0 || fmtDay(items[i - 1].at) !== day;
            const text = cleanText(it.text);
            const bad = /🔴|⚠️|🔐/.test(text);
            return (
              <div key={it.id}>
                {showDay && <div className="mari-monitor-day">{day}</div>}
                <div className={`mari-monitor-item${bad ? ' is-bad' : ''}`}>
                  <span className="mari-monitor-item__time">{fmtTime(it.at)}</span>
                  <span className="mari-monitor-item__text">{text}</span>
                </div>
              </div>
            );
          })}
        </div>
        {items.length > 0 && !atEnd && (
          <div className="mari-monitor-more">
            <Button variant="ghost" size="sm" busy={loadingMore} onClick={() => void more()}>Показать раньше</Button>
          </div>
        )}
      </div>
    </section>
  );
}
