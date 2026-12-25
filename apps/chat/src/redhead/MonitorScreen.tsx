import { useCallback, useEffect, useRef, useState } from 'react';
import { useRedHeadClient } from './clientContext';
import { navigate } from '../hooks/useHashRoute';
import { Button, Icon, toast } from '../components/ui';
import { RedHeadAuthError, getMonitor, setMonitorNotify, type RedHeadItem, type RedHeadMonitor } from './api';
import { NoAccess } from './NoAccess';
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

/** Состояние сейчас: сколько не работает (или «всё работает»). */
export function monitorStatusText(m: Pick<RedHeadMonitor, 'status'> | null): string {
  if (!m) return '';
  if (m.status.last_run == null) return 'Мониторинг на сервере не запущен';
  const down = m.status.down;
  if (!down.length) return 'Всё работает';
  // несколько сразу — в заголовке только число, названия — в списке под ним
  return down.length > 1 ? `Не работает: ${down.length}` : 'Не работает';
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
  const client = useRedHeadClient();
  const [data, setData] = useState<RedHeadMonitor | null>(null);
  const [items, setItems] = useState<RedHeadItem[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [atEnd, setAtEnd] = useState(false);
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const [authError, setAuthError] = useState(false);

  const toggling = useRef(false);
  const loadedOnce = useRef(false);

  // пока экран виден — обновляем раз в минуту и при возврате в приложение
  useEffect(() => {
    const tick = () => document.visibilityState === 'visible' && setReload((n) => n + 1);
    const timer = window.setInterval(tick, 60_000);
    document.addEventListener('visibilitychange', tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, []);

  const fail = useCallback((e: unknown) => {
    if (e instanceof RedHeadAuthError) setAuthError(true);
    else setError(e instanceof Error ? e.message : 'Не удалось загрузить мониторинг');
  }, []);

  useEffect(() => {
    let alive = true;
    getMonitor(client, 0, PAGE).then((m) => {
      if (!alive) return;
      setAuthError(false);
      setError(null);
      // идёт переключение «уведомлять» — его значение не затираем
      setData((d) => (d && toggling.current ? { ...m, notify: d.notify } : m));
      // при обновлении подгруженное кнопкой «Показать раньше» остаётся
      const oldest = m.items.at(-1)?.id ?? 0;
      setItems((prev) => [...m.items, ...prev.filter((it) => it.id < oldest)]);
      if (!loadedOnce.current) setAtEnd(m.items.length < PAGE);
      loadedOnce.current = true;
    }, (e) => alive && fail(e));
    return () => { alive = false; };
  }, [client, fail, reload]);

  useEffect(() => {
    const retry = () => setReload((n) => n + 1);
    const onFocus = () => authError && retry();
    window.addEventListener('online', retry);
    window.addEventListener('focus', onFocus);
    return () => {
      window.removeEventListener('online', retry);
      window.removeEventListener('focus', onFocus);
    };
  }, [authError]);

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
    toggling.current = true;
    setData({ ...data, notify });
    try {
      const r = await setMonitorNotify(client, notify);
      setData((d) => (d ? { ...d, notify: r.notify } : d));
    } catch (e) {
      setData((d) => (d ? { ...d, notify: !notify } : d));
      if (e instanceof RedHeadAuthError) setAuthError(true);
      else toast(e instanceof Error ? e.message : 'Не удалось переключить', { variant: 'error' });
    } finally {
      toggling.current = false;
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
        {authError && <NoAccess className="rh-state" />}
        {!authError && error && (
          <div className="rh-state" role="status">
            <p>{error}</p>
            <Button variant="secondary" size="sm" onClick={() => setReload((n) => n + 1)}>
              Повторить
            </Button>
          </div>
        )}
        {!authError && data && (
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

        {!authError && !data && !error && (
          <div className="rh-monitor-loading" role="status" aria-label="Загружаю">
            <span className="rl-skeleton" />
            <span className="rl-skeleton" />
            <span className="rl-skeleton" />
          </div>
        )}
        {!authError && data && !items.length && <div className="rh-state">История пока пустая</div>}
        <div className="rh-monitor-list" hidden={authError}>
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
        {!authError && items.length > 0 && !atEnd && (
          <div className="rh-monitor-more">
            <Button variant="ghost" size="sm" busy={loadingMore} onClick={() => void more()}>Показать раньше</Button>
          </div>
        )}
      </div>
    </section>
  );
}
