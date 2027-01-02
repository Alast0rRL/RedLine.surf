import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ChangeEvent, type KeyboardEvent } from 'react';
import { useRedHeadClient } from './clientContext';
import { navigate } from '../hooks/useHashRoute';
import { Button, Icon, toast } from '../components/ui';
import { ExtraIcon } from '../components/extraIcons';
import {
  RedHeadAuthError,
  apiError,
  doAction,
  fetchMedia,
  getFeed,
  sendMessage,
  sendNote,
  sendPhoto,
  sendTicket,
  waitFeed,
  type RedHeadItem,
} from './api';
import { newId } from './v3/useFoodSubmit';
import { QUEUED_TEXT, sendOrQueue } from './outbox';
import { OutboxBlock } from './OutboxBlock';
import type { MatrixClient } from 'matrix-js-sdk';
import { clearNativeMealReminder, clearNativeWaterReminder } from '../lib/native';
import { useRedHeadPush } from './usePush';
import { NoAccess } from './NoAccess';
import { TripCards } from './TripCards';
import { refreshTrips } from './trips';
import '../styles/redhead.css';

/*
 * Окно чата RedHead (SPEC RedHead 3.0, 3.4): открывается кнопкой сбоку на главном экране. Здесь можно
 * написать текстом («2 яйца и гречка 150 г», «вода 300», «отмена») или отправить фото еды — снять
 * камерой или выбрать готовое. Сводка и мониторинг — на главном экране.
 * Под сообщениями RedHead — кнопки (напоминания, вахта, порция еды): POST /mari/action.
 * Скрепка — заметка в Obsidian: текст из поля + файлы уходят в POST /mari/note.
 */

const KIND_ICON: Partial<Record<RedHeadItem['kind'], string>> = {
  reminder: '⏰',
  vahta: '🦺',
  monitor: '📡',
  plan: '🗓',
};

const MAX_PHOTO_BYTES = 10 * 1024 * 1024; // столько же принимает сервер RedHead (POST /mari/photo)
const MAX_TICKET_BYTES = 10 * 1024 * 1024; // POST /mari/ticket
const MAX_NOTE_FILES = 10; // столько же принимает POST /mari/note
const MAX_NOTE_FILE_BYTES = 20 * 1024 * 1024;

/** Картинка ленты (/hex и т. п.): грузим с токеном, показываем blob-адрес. */
function FeedImage({ client, url }: { client: MatrixClient; url: string }) {
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let alive = true;
    let blob: string | null = null;
    fetchMedia(client, url).then(
      (b) => {
        blob = b;
        if (alive) setSrc(b);
        else URL.revokeObjectURL(b);
      },
      () => alive && setFailed(true),
    );
    return () => {
      alive = false;
      if (blob) URL.revokeObjectURL(blob);
    };
  }, [client, url]);
  if (failed) return <span className="rh-msg__img-err">Картинка не загрузилась</span>;
  return src ? <img className="rh-msg__img" src={src} alt="" /> : <span className="rh-msg__img rh-msg__img--wait" />;
}

function fmtTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
}

function mergeItems(prev: RedHeadItem[], next: RedHeadItem[]): RedHeadItem[] {
  if (!next.length) return prev;
  const seen = new Set(prev.map((i) => i.id));
  const out = prev.slice();
  for (const it of next) {
    if (seen.has(it.id)) {
      // тот же элемент пришёл ещё раз (например, с уже снятыми кнопками) — берём свежую версию
      const i = out.findIndex((p) => p.id === it.id);
      if (i >= 0) out[i] = it;
      continue;
    }
    seen.add(it.id);
    out.push(it);
  }
  return out;
}

/** request_id неотправленного сообщения: повтор того же текста уходит с тем же номером, сервер не запишет дважды. */
let unsent: { text: string; id: string } | null = null;

/** Последняя лента в localStorage: чат сразу показывает прошлые сообщения, свежие приходят следом. */
const FEED_KEY = 'rh.feed';
function readFeed(): RedHeadItem[] {
  try {
    const list = JSON.parse(localStorage.getItem(FEED_KEY) ?? '[]') as RedHeadItem[];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

/** Вид напоминания по его кнопкам: у вахты — набор действий без номера проверки (вода, еда, цинк),
 *  у напоминаний rv: — вместе с номером события. null — не напоминание, кнопки не трогаем. */
function nagKind(actions: RedHeadItem['actions']): string | null {
  if (actions?.some((a) => a.action.startsWith('rv:'))) return actions.map((a) => a.action).join('|');
  const vahta = actions?.filter((a) => a.action.startsWith('vn:')).map((a) => a.action.split(':', 2).join(':'));
  return vahta?.length ? vahta.join('|') : null;
}

/** Номер самого свежего напоминания каждого вида. Помним между открытиями: после ответа сервер снимает
 *  кнопки только с него, и без отметки они вернулись бы у предыдущего. */
const NAGS_KEY = 'rh.nags';
function latestNags(items: RedHeadItem[]): Record<string, number> {
  let marks: Record<string, number> = {};
  try {
    marks = (JSON.parse(localStorage.getItem(NAGS_KEY) ?? '{}') as Record<string, number> | null) ?? {};
  } catch {
    /* битая запись — считаем заново */
  }
  let changed = false;
  for (const it of items) {
    const kind = nagKind(it.actions);
    if (kind && it.id > (marks[kind] ?? 0)) {
      marks[kind] = it.id;
      changed = true;
    }
  }
  if (changed) {
    try {
      localStorage.setItem(NAGS_KEY, JSON.stringify(marks));
    } catch {
      /* нет места — не страшно */
    }
  }
  return marks;
}

export function RedHeadScreen() {
  const client = useRedHeadClient();
  useRedHeadPush(client);
  const [items, setItems] = useState<RedHeadItem[]>(readFeed);
  // первый ответ сервера получен (или ошибка) — до этого пустая лента показывает заглушки
  const [loaded, setLoaded] = useState(false);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  // своё сообщение видно сразу, не дожидаясь ответа RedHead; after — номер последней записи на момент отправки
  const [pending, setPending] = useState<{ text: string; after: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [authError, setAuthError] = useState(false);
  // лента не загрузилась — сообщение с кнопкой «Повторить»
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const lastId = useRef(0);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const photoInput = useRef<HTMLInputElement>(null);
  const noteInput = useRef<HTMLInputElement>(null);
  const ticketInput = useRef<HTMLInputElement>(null);

  const scrollToBottom = useCallback((smooth = true) => {
    // не scrollIntoView: пока чат выезжает снизу, он прокрутил бы и саму страницу
    const el = bodyRef.current;
    el?.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
  }, []);

  /** Пользователь внизу ленты (или почти) — новое можно подматывать; читает старое — не трогаем. */
  const nearBottom = () => {
    const el = bodyRef.current;
    return !el || el.scrollHeight - el.scrollTop - el.clientHeight < 120;
  };

  // Добавить записи ответа в ленту и сдвинуть «последний номер», чтобы длинный опрос их не повторил.
  const takeItems = useCallback(
    (next: RedHeadItem[], follow = false) => {
      if (!next.length) return;
      const scroll = follow || nearBottom();
      setItems((prev) => mergeItems(prev, next));
      setLoadError(null);
      lastId.current = Math.max(lastId.current, next[next.length - 1].id);
      if (scroll) requestAnimationFrame(() => scrollToBottom(true));
    },
    [scrollToBottom],
  );

  useEffect(() => {
    if (!items.length) return;
    try {
      localStorage.setItem(FEED_KEY, JSON.stringify(items.slice(-60)));
    } catch {
      /* нет места — не страшно */
    }
  }, [items]);

  // лента из кэша — сразу у последних сообщений
  useLayoutEffect(() => scrollToBottom(false), [scrollToBottom]);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const feed = await getFeed(client, 0, 60);
        if (!alive) return;
        const scroll = nearBottom();
        setItems(feed.items);
        setLoaded(true);
        lastId.current = feed.last_id || (feed.items.length ? feed.items[feed.items.length - 1].id : 0);
        setAuthError(false);
        setLoadError(null);
        setError(null);
        if (scroll) requestAnimationFrame(() => scrollToBottom(false));
      } catch (e) {
        if (!alive) return;
        setLoaded(true);
        if (e instanceof RedHeadAuthError) setAuthError(true);
        else setLoadError(e instanceof Error ? e.message : 'Не удалось загрузить RedHead');
      }
    })();
    return () => {
      alive = false;
    };
  }, [client, scrollToBottom, reload]);

  // Сеть вернулась или снова вошли в другой вкладке — перечитываем без перезагрузки; набранный текст остаётся.
  useEffect(() => {
    const retry = () => {
      if (document.visibilityState === 'visible' && (authError || loadError)) setReload((n) => n + 1);
    };
    const online = () => setReload((n) => n + 1);
    window.addEventListener('online', online);
    window.addEventListener('focus', retry);
    document.addEventListener('visibilitychange', retry);
    return () => {
      window.removeEventListener('online', online);
      window.removeEventListener('focus', retry);
      document.removeEventListener('visibilitychange', retry);
    };
  }, [authError, loadError]);

  // Поездки для карточки сверху: в чате dashboard больше никто не грузит.
  useEffect(() => {
    void refreshTrips(client);
    const timer = window.setInterval(() => void refreshTrips(client), 60_000);
    const onVis = () => document.visibilityState === 'visible' && void refreshTrips(client);
    document.addEventListener('visibilitychange', onVis);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [client]);

  // Длинный опрос: новые сообщения RedHead (напоминания, ответы) появляются сами.
  useEffect(() => {
    if (authError || !loaded) return;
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
          if (e instanceof RedHeadAuthError) {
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
  }, [client, authError, loaded, takeItems]);

  useEffect(() => {
    if (sending) requestAnimationFrame(() => scrollToBottom(true));
  }, [sending, pending, scrollToBottom]);

  // поле растёт под текст, потолок (около 5 строк) задан в CSS
  // TODO(redline-ui): общее авторастущее поле ввода
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    if (text) el.style.height = `${el.scrollHeight + 2}px`;
  }, [text, authError]);

  const sendText = async (value: string, fromInput: boolean) => {
    if (!value || sending) return;
    setSending(true);
    setError(null);
    if (unsent?.text !== value) unsent = { text: value, id: newId() };
    const request = unsent;
    setPending({ text: value, after: lastId.current });
    if (fromInput) {
      setText('');
      inputRef.current?.focus(); // клавиатура на телефоне остаётся открытой
    }
    try {
      const r = await sendOrQueue(client, { kind: 'message', payload: { text: value }, id: request.id }, (id, at) =>
        sendMessage(client, value, id, at),
      );
      unsent = null;
      clearNativeMealReminder(); // текст в ленте тоже записывает еду
      if (r.queued) toast(QUEUED_TEXT);
      else takeItems(r.result.items ?? [], true);
    } catch (e) {
      if (fromInput) setText((cur) => cur || value); // не отправилось — возвращаем в поле
      if (e instanceof RedHeadAuthError) setAuthError(true);
      else setError(apiError(e instanceof Error ? e.message : '') || 'Не удалось отправить сообщение');
    } finally {
      setPending(null);
      setSending(false);
    }
  };
  const onSend = () => sendText(text.trim(), true);

  // Под последним «выпей цинк» — кнопка «Принял», как inline-кнопка в Telegram (владелец, 09.12.2026).
  // Пропадает, как только сервер ответил «Цинк принят» / «уже отмечен».
  const visible = items.filter((it) => it.kind !== 'monitor');
  // кнопки — только у самого свежего напоминания каждого вида, старые уже не нажать
  const nags = latestNags(visible);
  const superseded = (it: RedHeadItem) => {
    const kind = nagKind(it.actions);
    return !!kind && it.id < nags[kind];
  };
  let zincAt = -1;
  visible.forEach((it, i) => {
    if (it.direction !== 'in' && /выпей цинк/i.test(it.text)) zincAt = i;
  });
  const zincId =
    zincAt >= 0 && !visible.slice(zincAt + 1).some((it) => /цинк (принят|уже отмечен)/i.test(it.text)) ? visible[zincAt].id : null;

  // длинный опрос может принести наше сообщение раньше ответа на отправку — тогда копию не показываем
  const showPending = pending && !visible.some((it) => it.direction === 'in' && it.id > pending.after && it.text === pending.text);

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
      const r = await sendOrQueue(client, { kind: 'photo', payload: { file } }, (id, at) => sendPhoto(client, file, id, at));
      if (r.queued) toast(QUEUED_TEXT);
      else takeItems(r.result.items ?? [], true);
      clearNativeMealReminder();
    } catch (err) {
      if (err instanceof RedHeadAuthError) setAuthError(true);
      else setError(err instanceof Error ? err.message : 'Не удалось отправить фото');
    } finally {
      setSending(false);
    }
  };

  const onTicket = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || sending) return;
    if (file.size > MAX_TICKET_BYTES) {
      setError('Билет больше 10 МБ');
      return;
    }
    setSending(true);
    setError(null);
    try {
      takeItems((await sendTicket(client, file)).items ?? [], true);
      void refreshTrips(client);
    } catch (err) {
      if (err instanceof RedHeadAuthError) setAuthError(true);
      else setError(err instanceof Error ? err.message : 'Не удалось отправить билет');
    } finally {
      setSending(false);
    }
  };

  // Кнопка под сообщением: сразу прячем все кнопки этого сообщения, ответ RedHead добавляем в ленту.
  const clearActions = (id: number) => setItems((prev) => prev.map((p) => (p.id === id ? { ...p, actions: null } : p)));
  const isWaterAction = (action: string) => action.startsWith('vn:drink') || action.includes('water') || action.includes('drink');
  const onAction = async (it: RedHeadItem, action: string) => {
    if (sending) return;
    setSending(true);
    setError(null);
    try {
      const res = await doAction(client, it.id, action);
      // напоминание о воде отвечено кнопкой — снимаем висящее нативное уведомление
      if (isWaterAction(action)) clearNativeWaterReminder();
      clearActions(res.cleared ?? it.id);
      takeItems(res.items ?? [], true);
    } catch (e) {
      if (e instanceof RedHeadAuthError) setAuthError(true);
      else {
        const msg = apiError(e instanceof Error ? e.message : '');
        // 409 «уже не актуально» — кнопки больше не нужны
        if (/не актуально/i.test(msg)) clearActions(it.id);
        setError(msg || 'Не получилось');
      }
    } finally {
      setSending(false);
    }
  };

  // Скрепка: заметка в Obsidian — текст из поля (если есть) и выбранные файлы.
  const onNoteFiles = async (e: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (!files.length || sending) return;
    if (files.length > MAX_NOTE_FILES) {
      setError(`Не больше ${MAX_NOTE_FILES} файлов в заметке`);
      return;
    }
    const big = files.find((f) => f.size > MAX_NOTE_FILE_BYTES);
    if (big) {
      setError(`Файл «${big.name}» больше 20 МБ`);
      return;
    }
    setSending(true);
    setError(null);
    try {
      const note = text.trim();
      const r = await sendOrQueue(client, { kind: 'note', payload: { text: note, files } }, (id, at) => sendNote(client, note, files, id, at));
      setText((cur) => (cur.trim() === note ? '' : cur));
      if (r.queued) toast(QUEUED_TEXT);
      else takeItems(r.result.items ?? [], true); // «📎 файлы» и «Сохранила в заметки»
    } catch (err) {
      if (err instanceof RedHeadAuthError) setAuthError(true);
      else setError(err instanceof Error ? err.message : 'Не удалось сохранить заметку');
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
    <section className="pane pane--room rh-pane" aria-label="Чат с RedHead">
      <header className="topbar topbar--room">
        <Button variant="ghost" icon aria-label="Назад" className="topbar__back" onClick={() => navigate.back('#/redhead')}>
          <Icon name="back" />
        </Button>
        <span className="topbar__title">
          <span className="topbar__name">RedHead</span>
          <span className="topbar__sub">текст и фото</span>
        </span>
      </header>

      {!authError && <TripCards client={client} />}
      {!authError && <OutboxBlock client={client} onSent={() => setReload((n) => n + 1)} />}

      <div className="rh-body" ref={bodyRef}>
        {authError ? (
          <NoAccess className="rh-state" />
        ) : (
          <div className="rh-feed" aria-live="polite">
            {loadError && (
              <div className="rh-state" role="status">
                <p>{loadError}</p>
                <Button variant="secondary" size="sm" onClick={() => setReload((n) => n + 1)}>
                  Повторить
                </Button>
              </div>
            )}
            {!loaded && !items.length && (
              <div className="rh-feed__loading" role="status" aria-label="Загружаю">
                <span className="rl-skeleton" />
                <span className="rl-skeleton" />
                <span className="rl-skeleton" />
              </div>
            )}
            {visible.map((it) => {
                const own = it.direction === 'in';
                // у текста уже есть свой эмодзи — второй значок перед ним не нужен
                const icon = /^\p{Extended_Pictographic}/u.test(it.text) ? null : KIND_ICON[it.kind];
                return (
                  <div key={it.id} className={`rh-msg ${own ? 'rh-msg--own' : 'rh-msg--bot'}`}>
                    <div className="rh-msg__bubble">
                      {icon ? <span className="rh-msg__kind" aria-hidden="true">{icon} </span> : null}
                      <span className="rh-msg__text">{it.text}</span>
                      {it.image && <FeedImage client={client} url={it.image} />}
                      <span className="rh-msg__time">{fmtTime(it.at)}</span>
                    </div>
                    {!own && it.actions && it.actions.length > 0 && !superseded(it) && (
                      <div className="rh-msg__actions">
                        {it.actions.map((a) => (
                          <Button key={a.action} variant="secondary" size="sm" disabled={sending} onClick={() => void onAction(it, a.action)}>
                            {a.label}
                          </Button>
                        ))}
                      </div>
                    )}
                    {/* старые «выпей цинк» без кнопок с сервера — прежняя кнопка текстом */}
                    {it.id === zincId && !it.actions && (
                      <div className="rh-msg__actions">
                        <Button variant="secondary" size="sm" disabled={sending} onClick={() => void sendText('принял цинк', false)}>
                          💊 Принял цинк
                        </Button>
                      </div>
                    )}
                  </div>
                );
              })}
            {showPending && (
              <div className="rh-msg rh-msg--own">
                <div className="rh-msg__bubble">
                  <span className="rh-msg__text">{pending.text}</span>
                </div>
              </div>
            )}
            {sending && (
              <div className="rh-msg rh-msg--bot rh-msg--thinking">
                <div className="rh-msg__bubble">
                  <span className="rh-msg__text">RedHead думает…</span>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {!authError && (
        <div className="rh-compose">
          {error && (
            <div className="rh-error" role="status">
              {error}
            </div>
          )}
          <div className="rh-compose__row">
            {/* фото еды: на телефоне система сама предложит камеру или галерею */}
            <input ref={photoInput} type="file" accept="image/jpeg,image/png,image/webp" hidden onChange={(e) => void onPhoto(e)} />
            <Button variant="ghost" icon aria-label="Фото еды" disabled={sending} onClick={() => photoInput.current?.click()}>
              <Icon name="image" />
            </Button>
            {/* PDF-билет на поезд или самолёт */}
            <input ref={ticketInput} type="file" accept="application/pdf,.pdf" hidden onChange={(e) => void onTicket(e)} />
            <Button variant="ghost" icon aria-label="Билет (PDF)" title="Отправить билет" disabled={sending} onClick={() => ticketInput.current?.click()}>
              <span aria-hidden="true">🎫</span>
            </Button>
            {/* заметка в Obsidian: текст из поля + файлы */}
            <input ref={noteInput} type="file" multiple hidden onChange={(e) => void onNoteFiles(e)} />
            <Button variant="ghost" icon aria-label="В заметки (файлы)" title="В заметки Obsidian" disabled={sending} onClick={() => noteInput.current?.click()}>
              <ExtraIcon name="paperclip" size={20} />
            </Button>
            <textarea
              ref={inputRef}
              className="rh-compose__input"
              rows={1}
              placeholder="Сообщение…"
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={onKeyDown}
            />
            <Button variant="primary" icon aria-label="Отправить" disabled={sending || !text.trim()} onMouseDown={(e) => e.preventDefault()} onClick={() => void onSend()}>
              <Icon name="send" />
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}
