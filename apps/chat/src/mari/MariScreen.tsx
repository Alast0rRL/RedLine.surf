import { useCallback, useEffect, useRef, useState, type ChangeEvent, type KeyboardEvent } from 'react';
import { useClient } from '../state/MatrixContext';
import { navigate } from '../hooks/useHashRoute';
import { Button, Icon } from '../components/ui';
import { MariAuthError, apiError, getFeed, sendMessage, sendPhoto, waitFeed, type MariItem } from './api';
import { useMariPush } from './usePush';
import '../styles/mari.css';

/*
 * Окно чата Мари (SPEC Мари 3.0, 3.4): открывается кнопкой сбоку на главном экране. Здесь можно
 * написать текстом («2 яйца и гречка 150 г», «вода 300», «отмена») или отправить фото еды — снять
 * камерой или выбрать готовое. Сводка, мониторинг и канал напоминаний переехали на главный экран.
 */

const KIND_ICON: Partial<Record<MariItem['kind'], string>> = {
  reminder: '⏰',
  vahta: '🦺',
  monitor: '📡',
  plan: '🗓',
};

const MAX_PHOTO_BYTES = 10 * 1024 * 1024; // столько же принимает сервер Мари (POST /mari/photo)

function fmtTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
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
  useMariPush(client);
  const [items, setItems] = useState<MariItem[]>([]);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [authError, setAuthError] = useState(false);
  const lastId = useRef(0);
  const bottomRef = useRef<HTMLDivElement>(null);
  const photoInput = useRef<HTMLInputElement>(null);

  const scrollToBottom = useCallback((smooth = true) => {
    bottomRef.current?.scrollIntoView({ block: 'end', behavior: smooth ? 'smooth' : 'auto' });
  }, []);

  // Добавить записи ответа в ленту и сдвинуть «последний номер», чтобы длинный опрос их не повторил.
  const takeItems = useCallback(
    (next: MariItem[]) => {
      if (!next.length) return;
      setItems((prev) => mergeItems(prev, next));
      lastId.current = Math.max(lastId.current, next[next.length - 1].id);
      requestAnimationFrame(() => scrollToBottom(true));
    },
    [scrollToBottom],
  );

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const feed = await getFeed(client, 0, 60);
        if (!alive) return;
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
    return () => {
      alive = false;
    };
  }, [client, scrollToBottom]);

  // Длинный опрос: новые сообщения Мари (напоминания, ответы) появляются сами.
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
            if (feed.items.length) takeItems(feed.items);
            else lastId.current = Math.max(lastId.current, w.last_id);
          }
        } catch (e) {
          if (!alive) return;
          if (e instanceof MariAuthError) {
            setAuthError(true);
            return;
          }
          await new Promise((r) => setTimeout(r, 5000));
        }
      }
    };
    void loop();
    return () => {
      alive = false;
    };
  }, [client, authError, takeItems]);

  const onSend = async () => {
    const value = text.trim();
    if (!value || sending) return;
    setSending(true);
    setError(null);
    try {
      const res = await sendMessage(client, value);
      setText('');
      takeItems(res.items ?? []);
    } catch (e) {
      if (e instanceof MariAuthError) setAuthError(true);
      else setError(apiError(e instanceof Error ? e.message : '') || 'Не удалось отправить сообщение');
    } finally {
      setSending(false);
    }
  };

  const onPhoto = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = ''; // то же фото можно выбрать ещё раз
    if (!file || sending) return;
    if (file.size > MAX_PHOTO_BYTES) {
      setError('Фото больше 10 МБ');
      return;
    }
    setSending(true);
    setError(null);
    try {
      takeItems((await sendPhoto(client, file)).items ?? []);
    } catch (err) {
      if (err instanceof MariAuthError) setAuthError(true);
      else setError(err instanceof Error ? err.message : 'Не удалось отправить фото');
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

  return (
    <section className="pane pane--room mari-pane" aria-label="Чат с RedHead">
      <header className="topbar topbar--room">
        <Button variant="ghost" icon aria-label="Назад" className="topbar__back" onClick={() => navigate.back('#/mari')}>
          <Icon name="back" />
        </Button>
        <span className="topbar__title">
          <span className="topbar__name">RedHead</span>
          <span className="topbar__sub">текст и фото</span>
        </span>
      </header>

      <div className="mari-body">
        {authError ? (
          <div className="mari-state">Нет доступа</div>
        ) : (
          <div className="mari-feed" aria-live="polite">
            {items
              .filter((it) => it.kind !== 'monitor')
              .map((it) => {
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
                  <span className="mari-msg__text">RedHead думает…</span>
                </div>
              </div>
            )}
            <div ref={bottomRef} />
          </div>
        )}
      </div>

      {!authError && (
        <div className="mari-compose">
          {error && (
            <div className="mari-error" role="status">
              {error}
            </div>
          )}
          <div className="mari-compose__row">
            {/* фото еды: на телефоне система сама предложит камеру или галерею */}
            <input ref={photoInput} type="file" accept="image/jpeg,image/png,image/webp" hidden onChange={(e) => void onPhoto(e)} />
            <Button variant="ghost" icon aria-label="Фото еды" disabled={sending} onClick={() => photoInput.current?.click()}>
              <Icon name="image" />
            </Button>
            <textarea
              className="mari-compose__input"
              rows={1}
              placeholder="Напишите RedHead…"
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
