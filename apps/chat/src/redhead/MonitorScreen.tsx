import { useCallback, useEffect, useState } from 'react';
import { useClient } from '../state/MatrixContext';
import { navigate } from '../hooks/useHashRoute';
import { Button, Icon, toast } from '../components/ui';
import { RedHeadAuthError, getMonitor, setMonitorNotify, getDiag, type RedHeadItem, type RedHeadMonitor, type RedHeadDiag } from './api';
import '../styles/redhead.css';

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

/** Состояние сейчас: что лежит (или «всё работает»). Общее для карточки на экране RedHead и истории. */
export function monitorStatusText(m: Pick<RedHeadMonitor, 'status'> | null): string {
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

const DIAG_ICON: Record<string, string> = { ok: '🟢', warn: '🟡', fail: '🔴' };

/** Диагностика по кнопке: полный снимок состояния VPN, серверов и сайтов. */
function DiagCard() {
  const client = useClient();
  const [diag, setDiag] = useState<RedHeadDiag | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const run = async () => {
    setBusy(true);
    setErr(null);
    try {
      setDiag(await getDiag(client, diag !== null));
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Не удалось проверить');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rh-monitor-card rh-diag">
      <div className="rh-monitor-card__row">
        <div>
          <div className="rh-monitor-card__title">Диагностика</div>
          <div className="rh-monitor-card__note">
            {diag ? `Проверено в ${new Date(diag.checked_at * 1000).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}` : 'Что сейчас с VPN, серверами и сайтами'}
          </div>
        </div>
        <Button variant="ghost" size="sm" busy={busy} onClick={() => void run()}>
          {diag ? 'Ещё раз' : 'Проверить сейчас'}
        </Button>
      </div>
      {err && <div className="rh-monitor-status is-down">{err}</div>}
      {diag && (
        <>
          <div className={`rh-monitor-status${diag.level === 'fail' ? ' is-down' : ''}`}>{DIAG_ICON[diag.level]} {diag.summary}</div>
          {diag.groups.map((g) => (
            <div key={g.key} className="rh-diag__group">
              <div className="rh-diag__group-title">{g.title}</div>
              {g.items.map((it) => (
                <div key={it.key} className={`rh-diag__item is-${it.status}`}>
                  <span className="rh-diag__icon">{DIAG_ICON[it.status]}</span>
                  <span className="rh-diag__text">
                    <span className="rh-diag__title">{it.title}</span>
                    {(it.detail || (it.ms != null && it.status === 'ok') || it.since) && (
                      <span className="rh-diag__detail">
                        {[it.detail, it.ms != null && it.status === 'ok' ? `${it.ms} мс` : '', it.since ? `лежит с ${fmtSince(it.since)}` : '']
                          .filter(Boolean)
                          .join(' · ')}
                      </span>
                    )}
                  </span>
                </div>
              ))}
            </div>
          ))}
        </>
      )}
    </div>
  );
}

export function MonitorScreen() {
  const client = useClient();
  const [data, setData] = useState<RedHeadMonitor | null>(null);
  const [items, setItems] = useState<RedHeadItem[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [atEnd, setAtEnd] = useState(false);
  const [busy, setBusy] = useState(false);

  const fail = useCallback((e: unknown) => {
    setError(e instanceof RedHeadAuthError ? 'Нет доступа' : e instanceof Error ? e.message : 'Не удалось загрузить мониторинг');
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
    <section className="pane pane--room rh-pane" aria-label="Мониторинг">
      <header className="topbar topbar--room">
        <Button variant="ghost" icon aria-label="Назад" className="topbar__back" onClick={() => navigate.back('#/redhead')}>
          <Icon name="back" />
        </Button>
        <span className="topbar__title">
          <span className="topbar__name">Мониторинг</span>
          <span className="topbar__sub">RedHead следит за серверами</span>
        </span>
      </header>

      <div className="rh-body">
        {error && <div className="rh-state">{error}</div>}
        {data && (
          <div className="rh-monitor-card">
            <div className="rh-monitor-card__row">
              <div>
                <div className="rh-monitor-card__title">Уведомлять</div>
                <div className="rh-monitor-card__note">
                  {data.notify ? 'Сбои и восстановление приходят уведомлением' : 'Без уведомлений — всё молча пишется в историю'}
                </div>
              </div>
              <MonitorSwitch notify={data.notify} onChange={(v) => void toggle(v)} busy={busy} />
            </div>
            <div className={`rh-monitor-status${data.status.down.length ? ' is-down' : ''}`}>
              {monitorStatusText(data)}
            </div>
            {data.status.down.map((d) => (
              <div key={d.key} className="rh-monitor-down">
                {d.title}{d.since ? ` — с ${fmtSince(d.since)}` : ''}
              </div>
            ))}
          </div>
        )}
        <DiagCard />

        {data && !items.length && <div className="rh-state">История пока пустая</div>}
        <div className="rh-monitor-list">
          {items.map((it, i) => {
            const day = fmtDay(it.at);
            const showDay = i === 0 || fmtDay(items[i - 1].at) !== day;
            const text = cleanText(it.text);
            const bad = /🔴|⚠️|🔐/.test(text);
            return (
              <div key={it.id}>
                {showDay && <div className="rh-monitor-day">{day}</div>}
                <div className={`rh-monitor-item${bad ? ' is-bad' : ''}`}>
                  <span className="rh-monitor-item__time">{fmtTime(it.at)}</span>
                  <span className="rh-monitor-item__text">{text}</span>
                </div>
              </div>
            );
          })}
        </div>
        {items.length > 0 && !atEnd && (
          <div className="rh-monitor-more">
            <Button variant="ghost" size="sm" busy={loadingMore} onClick={() => void more()}>Показать раньше</Button>
          </div>
        )}
      </div>
    </section>
  );
}
