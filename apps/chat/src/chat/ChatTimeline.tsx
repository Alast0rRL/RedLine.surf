import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { formatDay, formatDuration, sameDay } from '../lib/events';
import { Button, Icon, toast } from '../components/ui';
import { FileGlyph, formatSize } from '../room/FileMessage';
import { ChatMessageView } from './ChatMessageView';
import { ChatMediaViewer } from './ChatMediaViewer';
import { ChatDeleteDialog, ChatForwardDialog, ChatMenu, type MenuPoint } from './ChatMenu';
import { useSmoothWheel } from '../hooks/useSmoothWheel';
import { flyFromComposer, holdFlightTarget } from '../lib/sendFlight';
import { reducedMotion } from '../lib/motion';
import type { ChatBackend, ChatMessage, ChatTimelineState, ChatUpload } from './types';
import '../room/room.css';
import './selection.css';

const GROUP_GAP_MS = 5 * 60 * 1000;
const NEAR_BOTTOM_PX = 120;
// стрелка «Переслать» для панели выбора (та же, что в меню сообщения)
const FORWARD_ICON = 'M15 14l5-5-5-5M20 9H10a6 6 0 0 0-6 6v3';

// Отправляемое сообщение может сменить id на настоящий — запоминаем его по содержимому
const pendingKey = (m: ChatMessage) => `p:${m.own ? 1 : 0}:${m.ts}:${m.text}:${String(m.media?.ref ?? '')}`;

function Uploads({ uploads }: { uploads: ChatUpload[] }) {
  if (uploads.length === 0) return null;
  return (
    <>
      {uploads.map((u) => (
        <div key={u.id} className="msg msg--own msg--first msg--last msg--enter">
          <div className={`bubble bubble--upload${u.kind === 'image' ? ' bubble--media' : ''}`}>
            {u.kind === 'file' && (
              <div className="upload-file"><FileGlyph size={18} /> <span className="upload-file__name">{u.name}</span> <span>{formatSize(u.size)}</span></div>
            )}
            {u.kind === 'image' && u.previewUrl && <img className="upload-preview" src={u.previewUrl} alt="" />}
            {u.kind === 'voice' && (
              <div className="upload-voice"><Icon name="mic" size={16} /> Голосовое · {formatDuration(u.durationMs ?? 0)}</div>
            )}
            {u.error ? (
              <div className="msg-status msg-status--failed">
                <Icon name="alert" size={16} /> {u.error}
                {u.retry && <button type="button" onClick={u.retry}>Повторить</button>}
                <button type="button" onClick={u.cancel} aria-label="Удалить" title="Удалить"><Icon name="trash" size={16} /> Удалить</button>
              </div>
            ) : (
              <div className="upload-progress" role="progressbar" aria-valuenow={Math.round(u.progress * 100)} aria-valuemin={0} aria-valuemax={100}>
                <span style={{ transform: `scaleX(${Math.max(0.04, u.progress).toFixed(3)})` }} />
              </div>
            )}
          </div>
        </div>
      ))}
    </>
  );
}

export interface ChatSearchTarget {
  id: string;
  query: string;
  nonce: number;
}

export interface ChatTimelineProps {
  backend: ChatBackend;
  state: ChatTimelineState;
  onReply(m: ChatMessage): void;
  onEdit(m: ChatMessage): void;
  /** результат поиска, к которому надо прокрутить и подсветить текст */
  highlight?: ChatSearchTarget | null;
}

export function ChatTimeline({ backend, state, onReply, onEdit, highlight = null }: ChatTimelineProps) {
  const messages = state.messages ?? [];

  // Группируем последовательные image/video одного отправителя с одним album.id в один пузырь.
  // Рендерим только последний элемент группы, передавая все элементы альбома.
  const renderItems = useMemo(() => {
    type RenderItem = { m: ChatMessage; albumItems?: ChatMessage[]; hiddenIds: string[] };
    const out: RenderItem[] = [];
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i];
      const aid = m.album?.id;
      const isAlbumMedia = !!aid && (m.media?.kind === 'image' || m.media?.kind === 'video');
      if (!isAlbumMedia) {
        out.push({ m, hiddenIds: [] });
        continue;
      }
      // собираем последовательную группу
      const group: ChatMessage[] = [m];
      let j = i + 1;
      while (j < messages.length) {
        const n = messages[j];
        const same = n.album?.id === aid
          && n.senderId === m.senderId
          && (n.media?.kind === 'image' || n.media?.kind === 'video');
        if (!same) break;
        group.push(n);
        j++;
      }
      // если группа разорвана несмежностью — всё равно сгруппировали последовательные; ок
      const last = group[group.length - 1];
      out.push({ m: last, albumItems: group.length > 1 ? group : undefined, hiddenIds: group.slice(0, -1).map((x) => x.id) });
      i = j - 1;
    }
    return out;
  }, [messages]);

  // id -> id элемента, который реально отрендерен (для поиска/прыжка в альбом)
  const renderIdOf = useMemo(() => {
    const map = new Map<string, string>();
    for (const it of renderItems) {
      map.set(it.m.id, it.m.id);
      for (const hid of it.hiddenIds) map.set(hid, it.m.id);
    }
    return map;
  }, [renderItems]);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true); // прилипать к низу при новых сообщениях
  const prevHeight = useRef(0);
  const loadingOlderRef = useRef(false);
  useSmoothWheel(scroller);

  // анимация только для сообщений, появившихся после монтирования ленты
  const seen = useRef(new Set<string>());
  const initialized = useRef(false);
  const [entering, setEntering] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    if (!initialized.current) {
      if (!messages.length && state.messages === null) return;
      initialized.current = true;
      for (const m of messages) {
        seen.current.add(m.id);
        if (m.status === 'sending') seen.current.add(pendingKey(m));
      }
      return;
    }
    const fresh: string[] = [];
    for (const m of messages) {
      const pending = m.status === 'sending' ? pendingKey(m) : null;
      if (pending && seen.current.has(pending)) {
        seen.current.add(m.id);
        continue;
      }
      if (seen.current.has(m.id)) continue;
      seen.current.add(m.id);
      if (pending) seen.current.add(pending);
      fresh.push(m.id);
    }
    if (!fresh.length) return;
    // копим: второе сообщение подряд не должно обрывать анимацию первого
    setEntering((prev) => new Set([...prev, ...fresh]));
    window.setTimeout(() => {
      setEntering((prev) => {
        const next = new Set(prev);
        fresh.forEach((id) => next.delete(id));
        return next;
      });
    }, 300);
  }, [messages, state.messages]);

  const [menu, setMenu] = useState<{ m: ChatMessage; point: MenuPoint } | null>(null);
  const [forwarding, setForwarding] = useState<ChatMessage[] | null>(null);
  const [deleting, setDeleting] = useState<ChatMessage[] | null>(null);
  const [viewer, setViewer] = useState<number | null>(null);
  // null — режим выбора выключен; иначе id выбранных сообщений (включая все элементы альбомов)
  const [selected, setSelected] = useState<Set<string> | null>(null);
  const openMenu = useCallback((m: ChatMessage, point: MenuPoint) => setMenu({ m, point }), []);
  const closeMenu = useCallback(() => setMenu(null), []);

  // id отрисованного сообщения -> все id его альбома (для выбора альбома целиком)
  const groupIdsOf = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const it of renderItems) {
      map.set(it.m.id, it.albumItems ? it.albumItems.map((x) => x.id) : [it.m.id]);
    }
    return map;
  }, [renderItems]);

  const selectable = (m: ChatMessage) => !m.service && !m.placeholder;

  const enterSelection = useCallback((m: ChatMessage) => {
    setSelected(new Set(groupIdsOf.get(m.id) ?? [m.id]));
  }, [groupIdsOf]);

  const toggleSelect = useCallback((m: ChatMessage) => {
    setSelected((prev) => {
      if (!prev) return prev;
      const ids = groupIdsOf.get(m.id) ?? [m.id];
      const next = new Set(prev);
      const allSelected = ids.every((id) => next.has(id));
      if (allSelected) ids.forEach((id) => next.delete(id));
      else ids.forEach((id) => next.add(id));
      return next.size ? next : null;
    });
  }, [groupIdsOf]);

  const closeSelection = useCallback(() => setSelected(null), []);

  // На ПК Esc выключает режим выбора (диалоги закрываются сами и не дают сбросить выбор раньше них)
  useEffect(() => {
    if (!selected) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || forwarding || deleting) return;
      e.preventDefault();
      setSelected(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selected, forwarding, deleting]);

  // выбранные сообщения по порядку времени (для счётчика, копирования, пересылки и удаления)
  const selectedMessages = useMemo(
    () => (selected ? messages.filter((m) => selected.has(m.id)).sort((a, b) => a.ts - b.ts) : []),
    [messages, selected],
  );

  // сообщение исчезло из ленты (например, удалено) — убираем его из выбора
  useEffect(() => {
    if (!selected) return;
    const alive = new Set(messages.map((m) => m.id));
    setSelected((prev) => {
      if (!prev) return prev;
      const next = new Set<string>();
      let changed = false;
      for (const id of prev) {
        if (alive.has(id)) next.add(id);
        else changed = true;
      }
      if (!changed) return prev;
      return next.size ? next : null;
    });
  }, [messages, selected]);

  const copySelected = useCallback(() => {
    const text = selectedMessages.map((m) => m.text.trim()).filter(Boolean).join('\n\n');
    if (!text) {
      toast('Нет текста для копирования', { variant: 'error' });
      return;
    }
    navigator.clipboard?.writeText(text).then(
      () => toast('Скопировано'),
      () => toast('Не удалось скопировать', { variant: 'error' }),
    );
  }, [selectedMessages]);

  const canDeleteSelected = selectedMessages.length > 0 && selectedMessages.every((m) => backend.canDelete(m));

  const mediaItems = useMemo(
    () => messages.filter((m) => !!m.media && (m.media.kind === 'image' || m.media.kind === 'video' || m.media.kind === 'sticker')),
    [messages],
  );
  const openMedia = useCallback((m: ChatMessage) => {
    const i = mediaItems.findIndex((x) => x.id === m.id);
    if (i >= 0) setViewer(i);
  }, [mediaItems]);

  // кнопка «вниз» и счётчик новых, пока лента прокручена вверх
  const [far, setFar] = useState(false);
  const [unseen, setUnseen] = useState(0);
  const tailId = useRef<string | null>(null);

  useEffect(() => {
    const last = messages.at(-1)?.id ?? null;
    const prevTail = tailId.current;
    tailId.current = last;
    if (!prevTail || !last || prevTail === last || stick.current) return;
    const idx = messages.findIndex((m) => m.id === prevTail);
    if (idx < 0) return;
    const fresh = messages.slice(idx + 1).filter((m) => !m.own && !m.service).length;
    if (fresh > 0) setUnseen((n) => n + fresh);
  }, [messages]);

  // позиция прокрутки: внизу — держим низ; подгрузили старое — сохраняем место
  useEffect(() => {
    if (state.loadingOlder) {
      loadingOlderRef.current = true;
      prevHeight.current = scroller.current?.scrollHeight ?? 0;
    }
  }, [state.loadingOlder]);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    if (loadingOlderRef.current) {
      el.scrollTop += el.scrollHeight - prevHeight.current;
      loadingOlderRef.current = false;
    } else if (stick.current) {
      el.scrollTop = el.scrollHeight;
    }
    prevHeight.current = el.scrollHeight;
  }, [messages.length, state.loadingOlder]);

  // переход к результату поиска; если сообщение ещё не загружено — просим backend догрузить историю
  /**
   * Один путь к сообщению — и из поиска, и по цитате: прокрутить к нему и подсветить.
   * Рядом — плавно; далеко — сразу (плавная прокрутка через сотни сообщений тянется и дёргается).
   */
  const jumpTo = (id: string, smooth: boolean): boolean => {
    const el = scroller.current;
    const realId = renderIdOf.get(id) ?? id;
    const node = el?.querySelector<HTMLElement>(`[data-evid="${CSS.escape(realId)}"]`);
    if (!el || !node) return false;
    stick.current = false;
    unreadScrolled.current = true;
    const r = node.getBoundingClientRect();
    const c = el.getBoundingClientRect();
    const delta = r.top + r.height / 2 - (c.top + c.height / 2);
    const near = Math.abs(delta) < el.clientHeight * 2;
    el.scrollTo({ top: el.scrollTop + delta, behavior: smooth && near && !reducedMotion() ? 'smooth' : 'auto' });
    prevHeight.current = el.scrollHeight;
    node.classList.remove('msg--flash');
    void node.offsetWidth;
    node.classList.add('msg--flash');
    window.setTimeout(() => node.classList.remove('msg--flash'), 1300);
    return true;
  };
  /** Нет в ленте — догрузить историю до него и прыгнуть. */
  const jumpOrReveal = (id: string) => {
    if (jumpTo(id, true) || !state.reveal) return;
    void state.reveal(id).then(() => requestAnimationFrame(() => jumpTo(id, false)));
  };

  const jumpedNonce = useRef<string | null>(null);
  const revealTried = useRef<string | null>(null);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || !highlight) return;
    const key = `${highlight.id}|${highlight.query}|${highlight.nonce}`;
    if (jumpedNonce.current === key) return;
    let alive = true;
    const jump = () => {
      if (!jumpTo(highlight.id, false)) return false;
      jumpedNonce.current = key;
      return true;
    };
    if (jump()) return;
    if (state.reveal && revealTried.current !== key) {
      revealTried.current = key;
      void state.reveal(highlight.id).then(() => {
        if (alive) requestAnimationFrame(jump);
      });
    }
    return () => {
      alive = false;
    };
  }, [highlight, messages.length, state.reveal]);

  // непрочитанные: маркер фиксируем в момент открытия и больше не двигаем
  const unreadScrolled = useRef(false);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || !state.firstUnreadId || unreadScrolled.current) return;
    const mark = el.querySelector<HTMLElement>('[data-unread-divider]');
    if (!mark) return;
    unreadScrolled.current = true;
    stick.current = false;
    el.scrollTop += mark.getBoundingClientRect().top - el.getBoundingClientRect().top - 12;
    prevHeight.current = el.scrollHeight;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    setFar(dist > el.clientHeight);
  }, [state.firstUnreadId, messages.length]);

  // только что отправленный свой пузырь вылетает из поля ввода
  useLayoutEffect(() => {
    const fresh = scroller.current?.querySelectorAll<HTMLElement>('.msg.msg--own.msg--enter:not([data-flown])');
    if (fresh?.length) {
      fresh.forEach((el) => { el.dataset.flown = '1'; });
      flyFromComposer(fresh[fresh.length - 1]);
    }
  });
  // пока копия летит, настоящий пузырь скрыт — и тогда, когда React пересоздал его с новым id
  useLayoutEffect(() => {
    if (scroller.current) holdFlightTarget(scroller.current);
  });

  // своё сообщение — всегда прокручиваем вниз
  useEffect(() => {
    const onSent = () => {
      stick.current = true;
      const el = scroller.current;
      if (el) el.scrollTop = el.scrollHeight;
    };
    window.addEventListener('rl:sent', onSent);
    return () => window.removeEventListener('rl:sent', onSent);
  }, []);

  // плавающая плашка дня: только во время прокрутки
  const [floatDay, setFloatDay] = useState<string | null>(null);
  const [floatOn, setFloatOn] = useState(false);
  const [floatHide, setFloatHide] = useState(false);
  const floatTimer = useRef(0);
  const floatRaf = useRef(0);
  useEffect(() => () => {
    clearTimeout(floatTimer.current);
    cancelAnimationFrame(floatRaf.current);
  }, []);
  const updateFloat = (el: HTMLElement) => {
    if (floatRaf.current) return;
    floatRaf.current = requestAnimationFrame(() => {
      floatRaf.current = 0;
      const top = el.getBoundingClientRect().top;
      // рядом с верхом уже виден inline-разделитель дня — плавающая плашка не нужна
      let nearSep = false;
      for (const s of el.querySelectorAll<HTMLElement>('.day-sep')) {
        const r = s.getBoundingClientRect();
        if (r.bottom > top && r.top < top + 44) { nearSep = true; break; }
      }
      setFloatHide(nearSep);
      const items = el.querySelectorAll<HTMLElement>('.msg[data-ts]');
      for (const it of items) {
        if (it.getBoundingClientRect().bottom > top + 4) {
          setFloatDay(formatDay(Number(it.dataset.ts)));
          break;
        }
      }
    });
    setFloatOn(true);
    clearTimeout(floatTimer.current);
    floatTimer.current = window.setTimeout(() => setFloatOn(false), 700);
  };

  const loadOlder = () => {
    if (state.loadingOlder || state.atStart) return;
    loadingOlderRef.current = true;
    prevHeight.current = scroller.current?.scrollHeight ?? 0;
    if (!state.loadOlder()) loadingOlderRef.current = false;
  };

  // Лента не заполняет экран (только что принятый или новый чат): прокручивать нечего, onScroll не сработает —
  // догружаем историю сами, пока экран не заполнится или не дойдём до начала переписки.
  // Предохранитель: 8 страниц подряд без новых видимых сообщений (служебные события, ошибки сети) — дальше кнопкой.
  const autoFill = useRef({ count: -1, tries: 0 });
  useEffect(() => {
    const el = scroller.current;
    if (!el || state.messages === null || state.loadingOlder || state.atStart) return;
    if (el.scrollHeight > el.clientHeight + 300) return;
    const t = autoFill.current;
    if (t.count !== messages.length) {
      t.count = messages.length;
      t.tries = 0;
    }
    if (t.tries >= 8) return;
    t.tries += 1;
    loadOlder();
  });

  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    updateFloat(el);
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    stick.current = dist < NEAR_BOTTOM_PX;
    setFar(dist > el.clientHeight);
    if (stick.current) setUnseen(0);
    if (el.scrollTop < 300) loadOlder();
  };

  const jumpToBottom = () => {
    const el = scroller.current;
    if (!el) return;
    stick.current = true;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    setUnseen(0);
  };

  return (
    <div className="timeline-wrap">
    <div className="timeline" ref={scroller} onScroll={onScroll} role="log" aria-live="polite" aria-relevant="additions">
      <div className="timeline__inner">
        {state.error && <div className="state-notice">{state.error}</div>}
        {/* пока первая страница не пришла (или ошибка) — только крутилка, без «Загрузить ещё» */}
        {state.messages === null ? null : !state.atStart ? (
          <div className="timeline__older">
            {state.loadingOlder ? <span className="rl-spinner" /> : <Button size="sm" variant="ghost" onClick={loadOlder}>Загрузить ещё</Button>}
          </div>
        ) : (
          <div className="timeline__start">{state.cleared ? 'История очищена' : 'Начало переписки'}</div>
        )}
        {state.messages === null && !state.error && <div className="timeline__older"><span className="rl-spinner" /></div>}
        {renderItems.map((item, i) => {
          const m = item.m;
          // соседей ищем среди реально отрисованных сообщений (служебные/скрытые в альбоме не учитываем)
          const prevItem = (() => { for (let j = i - 1; j >= 0; j--) if (!renderItems[j].m.service) return renderItems[j]; })();
          const nextItem = (() => { for (let j = i + 1; j < renderItems.length; j++) if (!renderItems[j].m.service) return renderItems[j]; })();
          const prev = prevItem?.m;
          const next = nextItem?.m;
          // день меняется относительно любого предыдущего элемента, включая служебные
          const before = renderItems[i - 1]?.m;
          const newDay = !before || !sameDay(before.ts, m.ts);
          const dayEl = newDay ? <div className="day-sep"><span>{formatDay(m.ts)}</span></div> : null;

          if (m.service) {
            return (
              <Fragment key={m.id || i}>
                {dayEl}
                <div className="state-notice">{m.service}</div>
              </Fragment>
            );
          }

          const sameAsPrev = !!prev && !prev.service && prev.senderId === m.senderId && m.ts - prev.ts < GROUP_GAP_MS && !newDay;
          const sameAsNext = !!next && !next.service && next.senderId === m.senderId && next.ts - m.ts < GROUP_GAP_MS && sameDay(next.ts, m.ts);
          const unreadInGroup = state.firstUnreadId && (m.id === state.firstUnreadId || item.hiddenIds.includes(state.firstUnreadId));
          const highlightId = highlight ? (renderIdOf.get(highlight.id) ?? highlight.id) : null;
          return (
            <Fragment key={m.id || i}>
              {dayEl}
              {unreadInGroup && <div className="unread-sep" data-unread-divider><span>Новые сообщения</span></div>}
              <ChatMessageView
                backend={backend}
                m={m}
                albumItems={item.albumItems}
                first={!sameAsPrev}
                last={!sameAsNext}
                entering={entering.has(m.id)}
                highlight={highlightId === m.id ? highlight?.query : undefined}
                selecting={!!selected && selectable(m)}
                selected={!!selected && (groupIdsOf.get(m.id) ?? [m.id]).every((id) => selected.has(id))}
                onMenu={openMenu}
                onReply={onReply}
                onJump={jumpOrReveal}
                onOpenMedia={openMedia}
                onToggleSelect={toggleSelect}
              />
            </Fragment>
          );
        })}
        <Uploads uploads={state.uploads} />
      </div>
    </div>
    {floatDay && <div className={`day-float${floatOn && !floatHide ? ' is-on' : ''}`} aria-hidden="true"><span>{floatDay}</span></div>}
    {far && !selected && (
      <button type="button" className="jump-bottom" onClick={jumpToBottom} aria-label={unseen > 0 ? `Вниз, новых сообщений: ${unseen}` : 'Вниз'}>
        <Icon name="chevronUp" size={22} />
        {unseen > 0 && <span className="jump-bottom__badge">{unseen > 99 ? '99+' : unseen}</span>}
      </button>
    )}
    {selected && (
      <div className="select-bar" role="toolbar" aria-label="Действия с выбранными сообщениями">
        <div className="select-bar__head">
          <span className="select-bar__count">Выбрано: {selectedMessages.length}</span>
          <button type="button" className="select-bar__close" onClick={closeSelection} aria-label="Отмена" title="Отмена">
            <Icon name="close" size={20} />
          </button>
        </div>
        <div className="select-bar__actions">
          <button type="button" className="select-bar__btn" onClick={copySelected}>
            <Icon name="copy" size={20} />
            <span>Копировать</span>
          </button>
          <button type="button" className="select-bar__btn" disabled={!selectedMessages.length} onClick={() => setForwarding(selectedMessages)}>
            <svg width={20} height={20} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d={FORWARD_ICON} />
            </svg>
            <span>Переслать</span>
          </button>
          {canDeleteSelected && (
            <button type="button" className="select-bar__btn select-bar__btn--danger" onClick={() => setDeleting(selectedMessages)}>
              <Icon name="trash" size={20} />
              <span>Удалить</span>
            </button>
          )}
        </div>
      </div>
    )}
    {menu && (
      <ChatMenu
        backend={backend}
        m={menu.m}
        point={menu.point}
        onClose={closeMenu}
        onReply={onReply}
        onEdit={onEdit}
        onForward={(m) => setForwarding([m])}
        onDelete={(m) => setDeleting([m])}
        onSelect={enterSelection}
      />
    )}
    {forwarding && <ChatForwardDialog backend={backend} messages={forwarding} onClose={() => setForwarding(null)} onDone={closeSelection} />}
    {deleting && <ChatDeleteDialog backend={backend} messages={deleting} onClose={() => setDeleting(null)} onDone={closeSelection} />}
    {viewer !== null && mediaItems.length > 0 && (
      <ChatMediaViewer backend={backend} items={mediaItems} index={viewer} onClose={() => setViewer(null)} />
    )}
    </div>
  );
}
