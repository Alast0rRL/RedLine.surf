import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useClient } from '../state/MatrixContext';
import { navigate } from '../hooks/useHashRoute';
import { Button, Card, Icon } from '../components/ui';
import { getPushDescriptor } from '../lib/push';
import { MariAuthError, getFeed, getMonitor, getSummary, registerDevice, sendMessage, setChannel, setMonitorNotify, waitFeed, type MariChannel, type MariItem, type MariMonitor, type MariSummary } from './api';
import { MonitorSwitch, monitorStatusText } from './MonitorScreen';
import '../styles/mari.css';

const KIND_ICON: Partial<Record<MariItem['kind'], string>> = {
  reminder: '⏰',
  vahta: '🦺',
  monitor: '📡',
  plan: '🗓',
};

const CHANNEL_LABEL: Record<MariChannel, string> = {
  tg: 'Telegram',
  redline: 'Redline',
  both: 'Оба',
};

function fmtTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
}

function progress(value: number, goal: number | null): number {
  if (!goal || goal <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((value / goal) * 100)));
}

function mergeItems(prev: MariItem[], next: MariItem[]): MariItem[] {
  if (!next.length) return prev;
  const seen = new Set(prev.map((i) => i.id));
  const out = prev.slice();
  for (const it of next) {
    if (seen.has(it.id)) continue;
    seen.add(it.id);
    out.push(it);
  }
  return out;
}

export function MariScreen() {
  const client = useClient();
  const [summary, setSummary] = useState<MariSummary | null>(null);
  const [items, setItems] = useState<MariItem[]>([]);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [authError, setAuthError] = useState(false);
  const [channelBusy, setChannelBusy] = useState(false);
  // раздел «Мониторинг»: переключатель и состояние (история — на своём экране)
  const [monitor, setMonitor] = useState<MariMonitor | null>(null);
  const [monitorBusy, setMonitorBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    // старый сервер Мари без раздела отвечает ошибкой — тогда секцию просто не показываем
    getMonitor(client, 0, 1).then((m) => alive && setMonitor(m), () => {});
    return () => { alive = false; };
  }, [client]);

  const onMonitorNotify = async (notify: boolean) => {
    if (!monitor) return;
    setMonitorBusy(true);
    setMonitor({ ...monitor, notify });
    try {
      const r = await setMonitorNotify(client, notify);
      setMonitor((m) => (m ? { ...m, notify: r.notify } : m));
    } catch (e) {
      setMonitor((m) => (m ? { ...m, notify: !notify } : m));
      setError(e instanceof Error ? e.message : 'Не удалось переключить мониторинг');
    } finally {
      setMonitorBusy(false);
    }
  };
  const lastId = useRef(0);
  const bottomRef = useRef<HTMLDivElement>(null);

  const scrollToBottom = useCallback((smooth = true) => {
    bottomRef.current?.scrollIntoView({ block: 'end', behavior: smooth ? 'smooth' : 'auto' });
  }, []);

  const loadSummary = useCallback(async () => {
    try {
      const s = await getSummary(client);
      setSummary(s);
      setAuthError(false);
    } catch (e) {
      if (e instanceof MariAuthError) setAuthError(true);
    }
  }, [client]);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const [s, feed] = await Promise.all([getSummary(client), getFeed(client, 0, 60)]);
        if (!alive) return;
        setSummary(s);
        setItems(feed.items);
        lastId.current = feed.last_id || (feed.items.length ? feed.items[feed.items.length - 1].id : 0);
        setAuthError(false);
        requestAnimationFrame(() => scrollToBottom(false));
      } catch (e) {
        if (!alive) return;
        if (e instanceof MariAuthError) setAuthError(true);
        else setError(e instanceof Error ? e.message : 'Не удалось загрузить Мари');
      }
    })();
    return () => { alive = false; };
  }, [client, scrollToBottom]);

  useEffect(() => {
    let done = false;
    (async () => {
      try {
        const d = await getPushDescriptor();
        if (!d || done) return;
        await registerDevice(client, d);
      } catch {
        /* Мари может быть не настроена — не мешаем чату */
      }
    })();
    return () => { done = true; };
  }, [client]);

  useEffect(() => {
    if (authError) return;
    let alive = true;
    const loop = async () => {
      while (alive) {
        try {
          const w = await waitFeed(client, lastId.current, 25);
          if (!alive) return;
          if (w.last_id > lastId.current) {
            const feed = await getFeed(client, lastId.current, 100);
            if (!alive) return;
            if (feed.items.length) {
              setItems((prev) => mergeItems(prev, feed.items));
              const nextLast = feed.last_id || feed.items[feed.items.length - 1].id;
              lastId.current = Math.max(lastId.current, nextLast);
              void loadSummary();
              requestAnimationFrame(() => scrollToBottom(true));
            } else {
              lastId.current = Math.max(lastId.current, w.last_id);
            }
          }
        } catch (e) {
          if (!alive) return;
          if (e instanceof MariAuthError) { setAuthError(true); return; }
          await new Promise((r) => setTimeout(r, 5000));
        }
      }
    };
    void loop();
    return () => { alive = false; };
  }, [client, authError, loadSummary, scrollToBottom]);

  const onSend = async () => {
    const value = text.trim();
    if (!value || sending) return;
    setSending(true);
    setError(null);
    try {
      const res = await sendMessage(client, value);
      setText('');
      if (res.items?.length) {
        setItems((prev) => mergeItems(prev, res.items));
        const nextLast = res.items[res.items.length - 1].id;
        lastId.current = Math.max(lastId.current, nextLast);
      }
      void loadSummary();
      requestAnimationFrame(() => scrollToBottom(true));
    } catch (e) {
      if (e instanceof MariAuthError) setAuthError(true);
      else setError(e instanceof Error ? e.message : 'Не удалось отправить сообщение');
    } finally {
      setSending(false);
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void onSend();
    }
  };

  const onChannel = async (value: MariChannel) => {
    if (!summary || summary.channel === value || channelBusy) return;
    setChannelBusy(true);
    try {
      const res = await setChannel(client, value);
      setSummary((s) => (s ? { ...s, channel: res.channel } : s));
    } catch (e) {
      if (e instanceof MariAuthError) setAuthError(true);
      else setError(e instanceof Error ? e.message : 'Не удалось сменить канал');
    } finally {
      setChannelBusy(false);
    }
  };

  return (
    <section className="pane pane--room mari-pane" aria-label="Мари">
      <header className="topbar topbar--room">
        <Button variant="ghost" icon aria-label="Назад" className="topbar__back" onClick={() => navigate.back('#/')}>
          <Icon name="back" />
        </Button>
        <span className="topbar__title">
          <span className="topbar__name">Мари</span>
          <span className="topbar__sub">личный помощник</span>
        </span>
      </header>

      <div className="mari-body">
        {authError ? (
          <div className="mari-state">Нет доступа</div>
        ) : (
          <>
            {summary && (
              <Card solid className="mari-summary">
                <div className="mari-summary__row">
                  <div className="mari-summary__label">Калории</div>
                  <div className="mari-summary__value">
                    {summary.kcal}{summary.kcal_goal != null ? ` из ${summary.kcal_goal}` : ''} ккал
                    {summary.drafts_kcal > 0 ? <span className="mari-summary__draft"> · черновик {summary.drafts_kcal}</span> : null}
                  </div>
                </div>
                <div className="mari-bar" aria-hidden="true">
                  <span className="mari-bar__fill" style={{ width: `${progress(summary.kcal, summary.kcal_goal)}%` }} />
                </div>
                <div className="mari-summary__row">
                  <div className="mari-summary__label">Вода</div>
                  <div className="mari-summary__value">{summary.water_ml} из {summary.water_goal_ml} мл</div>
                </div>
                <div className="mari-bar mari-bar--water" aria-hidden="true">
                  <span className="mari-bar__fill" style={{ width: `${progress(summary.water_ml, summary.water_goal_ml)}%` }} />
                </div>
                <div className="mari-channel">
                  <span className="mari-channel__label">Напоминания:</span>
                  <div className="mari-channel__seg" role="group" aria-label="Канал напоминаний">
                    {(['tg', 'redline', 'both'] as const).map((v) => (
                      <button
                        key={v}
                        type="button"
                        className={`mari-channel__btn${summary.channel === v ? ' is-active' : ''}`}
                        aria-pressed={summary.channel === v}
                        disabled={channelBusy}
                        onClick={() => void onChannel(v)}
                      >
                        {CHANNEL_LABEL[v]}
                      </button>
                    ))}
                  </div>
                </div>
              </Card>
            )}

            {monitor && (
              <div
                className="mari-monitor-card mari-monitor-card--link"
                role="button"
                tabIndex={0}
                onClick={() => navigate.mariMonitor()}
                onKeyDown={(e) => { if (e.key === 'Enter') navigate.mariMonitor(); }}
              >
                <div className="mari-monitor-card__row">
                  <div>
                    <div className="mari-monitor-card__title">Мониторинг</div>
                    <div className={`mari-monitor-card__note${monitor.status.down.length ? ' is-down' : ''}`}>
                      {monitorStatusText(monitor)}{monitor.notify ? '' : ' · без уведомлений'}
                    </div>
                  </div>
                  <MonitorSwitch notify={monitor.notify} onChange={(v) => void onMonitorNotify(v)} busy={monitorBusy} />
                  <span className="mari-monitor-card__chev" aria-hidden="true">›</span>
                </div>
              </div>
            )}

            <div className="mari-feed" aria-live="polite">
              {items.filter((it) => it.kind !== 'monitor').map((it) => {
                const own = it.direction === 'in';
                const icon = KIND_ICON[it.kind];
                return (
                  <div key={it.id} className={`mari-msg ${own ? 'mari-msg--own' : 'mari-msg--bot'}`}>
                    <div className="mari-msg__bubble">
                      {icon ? <span className="mari-msg__kind" aria-hidden="true">{icon} </span> : null}
                      <span className="mari-msg__text">{it.text}</span>
                      <span className="mari-msg__time">{fmtTime(it.at)}</span>
                    </div>
                  </div>
                );
              })}
              {sending && (
                <div className="mari-msg mari-msg--bot mari-msg--thinking">
                  <div className="mari-msg__bubble">
                    <span className="mari-msg__text">Мари думает…</span>
                  </div>
                </div>
              )}
              <div ref={bottomRef} />
            </div>
          </>
        )}
      </div>

      {!authError && (
        <div className="mari-compose">
          {error && <div className="mari-error" role="status">{error}</div>}
          <div className="mari-compose__row">
            <textarea
              className="mari-compose__input"
              rows={1}
              placeholder="Сообщение для Мари…"
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={onKeyDown}
              disabled={sending}
            />
            <Button variant="primary" icon aria-label="Отправить" disabled={sending || !text.trim()} onClick={() => void onSend()}>
              <Icon name="send" />
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}
