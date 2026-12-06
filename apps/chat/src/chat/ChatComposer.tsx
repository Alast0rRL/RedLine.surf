import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent, type PointerEvent as RPointerEvent } from 'react';
import { formatDuration } from '../lib/events';
import { isVoiceRecordingSupported, VoiceRecorder } from '../lib/voice/recorder';
import { Button, Icon, Modal, toast } from '../components/ui';
import { FileGlyph, formatSize } from '../room/FileMessage';
import { ChatAvatar } from './ChatAvatar';
import { PhotoCrop } from './PhotoCrop';
import type { ChatBackend, ChatButton, ChatMentionCandidate, ChatMessage, ChatReplyKeyboard } from './types';
import { ChatReplyKeyboardView } from './ChatKeyboard';
import { markSendOrigin } from '../lib/sendFlight';
import '../room/room.css';
import '../styles/attach.css';

const CANCEL_DX = 90;
const LOCK_DY = 70;
const MIN_VOICE_MS = 700;
const DRAFT_KEY = (key: string) => `rl.draft.chat:${key}`;

type RecState =
  | { kind: 'idle' }
  | { kind: 'starting' }
  | { kind: 'recording'; locked: boolean; dx: number; dy: number };

type AttachItem = {
  id: string;
  file: File;
  url: string | null; // object URL для image/video превью
  kind: 'image' | 'video' | 'file';
};

const coarsePointer = () => window.matchMedia('(pointer: coarse)').matches;
const vibrate = (ms: number) => navigator.vibrate?.(ms);
const errorText = (e: unknown, fallback: string) => (e instanceof Error && e.message ? e.message : fallback);
const attachId = () => crypto.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;

function revokeAttach(items: AttachItem[]) {
  for (const it of items) if (it.url) URL.revokeObjectURL(it.url);
}

function makeAttachItems(files: File[]): AttachItem[] {
  return files.map((file) => {
    const kind = file.type.startsWith('image/') ? 'image' : file.type.startsWith('video/') ? 'video' : 'file';
    return { id: attachId(), file, url: kind !== 'file' ? URL.createObjectURL(file) : null, kind };
  });
}

async function micPermission(): Promise<PermissionState | 'unknown'> {
  try {
    return (await navigator.permissions.query({ name: 'microphone' as PermissionName })).state;
  } catch {
    return 'unknown';
  }
}

export type ComposerContext = { kind: 'reply' | 'edit'; m: ChatMessage } | null;

export function ChatComposer({ backend, context, onClearContext, replyKeyboard }: {
  backend: ChatBackend;
  context: ComposerContext;
  onClearContext: () => void;
  /** reply-клавиатура бота (Telegram); нет — обычное поле */
  replyKeyboard?: ChatReplyKeyboard | null;
}) {
  const maxLen = backend.maxLength;
  const counterFrom = Math.max(0, maxLen - 200);
  const draftKey = backend.draftKey ?? DRAFT_KEY(backend.key);
  const [text, setText] = useState(() => {
    try {
      return localStorage.getItem(draftKey) ?? '';
    } catch {
      return '';
    }
  });
  const [rec, setRec] = useState<RecState>({ kind: 'idle' });
  const [elapsed, setElapsed] = useState(0);
  const [levels, setLevels] = useState<number[]>([]);
  const [attachMenu, setAttachMenu] = useState(false);
  const [attachItems, setAttachItems] = useState<AttachItem[]>([]);
  const [attachOpen, setAttachOpen] = useState(false);
  const [cropId, setCropId] = useState<string | null>(null);
  const [attachCaption, setAttachCaption] = useState('');
  const [attachSending, setAttachSending] = useState(false);
  const attachItemsRef = useRef<AttachItem[]>([]);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const attachPhotoInput = useRef<HTMLInputElement>(null);
  const attachFileInput = useRef<HTMLInputElement>(null);
  const attachMoreInput = useRef<HTMLInputElement>(null);
  const draftBeforeEdit = useRef<string | null>(null);
  const editing = context?.kind === 'edit' ? context.m : null;
  const replying = context?.kind === 'reply' ? context.m : null;
  const recorder = useRef<VoiceRecorder | null>(null);
  const origin = useRef({ x: 0, y: 0 });
  const released = useRef(false);
  const typingTimer = useRef(0);
  const voiceOk = isVoiceRecordingSupported();

  // '@' в группе: список участников по тексту до курсора
  const [caret, setCaret] = useState(0);
  const [mentionOff, setMentionOff] = useState(false);
  const [mentionIdx, setMentionIdx] = useState(0);
  const [picked, setPicked] = useState<ChatMentionCandidate[]>([]);
  const mentionCtx = !backend.group || !backend.mentionCandidates || editing || mentionOff
    ? null
    : /(^|\s)@([^\s@]*)$/.exec(text.slice(0, caret));
  const mentionQuery = mentionCtx ? mentionCtx[2] : null;
  const candidates = useMemo(
    () => (mentionQuery === null || !backend.mentionCandidates ? [] : backend.mentionCandidates(mentionQuery)),
    [backend, mentionQuery],
  );
  const mentionOpen = candidates.length > 0;
  useEffect(() => setMentionIdx(0), [mentionQuery]);

  const pickMention = (i: number) => {
    const c = candidates[i];
    if (!c || !mentionCtx) return;
    const start = mentionCtx.index + mentionCtx[1].length;
    const next = `${text.slice(0, start)}@${c.name} ${text.slice(caret)}`.slice(0, maxLen);
    const pos = Math.min(start + c.name.length + 2, next.length);
    setText(next);
    setCaret(pos);
    setPicked((cur) => (cur.some((x) => x.id === c.id) ? cur : [...cur, c]));
    requestAnimationFrame(() => {
      textarea.current?.focus();
      textarea.current?.setSelectionRange(pos, pos);
    });
  };

  // черновик на чат
  useEffect(() => {
    if (editing) return;
    try {
      if (text) localStorage.setItem(draftKey, text);
      else localStorage.removeItem(draftKey);
    } catch {
      /* приватный режим */
    }
  }, [text, draftKey, editing]);

  // вход в режим правки: подставляем текст; выход — возвращаем черновик
  const editId = editing?.id;
  useEffect(() => {
    if (!editing) return;
    setText((cur) => {
      if (draftBeforeEdit.current === null) draftBeforeEdit.current = cur;
      return editing.text.slice(0, maxLen);
    });
    textarea.current?.focus();
    return () => {
      if (draftBeforeEdit.current !== null) {
        setText(draftBeforeEdit.current);
        draftBeforeEdit.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editId]);

  const replyId = replying?.id;
  useEffect(() => {
    if (replyId) textarea.current?.focus();
  }, [replyId]);

  // авто-высота поля
  useEffect(() => {
    const el = textarea.current;
    if (!el) return;
    el.style.height = 'auto';
    // border-box: к scrollHeight добавляем рамку, иначе поле на 1–2px «прокручивается»
    // и на телефоне слева от микрофона видна серая полоса скроллбара
    const h = el.scrollHeight + el.offsetHeight - el.clientHeight;
    el.style.height = `${Math.min(h, 160)}px`;
    el.style.overflowY = h > 160 ? 'auto' : 'hidden';
  }, [text]);

  // таймер записи
  useEffect(() => {
    if (rec.kind !== 'recording') return;
    const t = window.setInterval(() => setElapsed(recorder.current?.elapsedMs() ?? 0), 200);
    return () => clearInterval(t);
  }, [rec.kind]);

  const typing = (on: boolean) => {
    clearTimeout(typingTimer.current);
    if (on) {
      backend.setTyping(true);
      typingTimer.current = window.setTimeout(() => backend.setTyping(false), 5000);
    } else {
      backend.setTyping(false);
      typingTimer.current = 0;
    }
  };

  // уходим из чата: гасим «печатает» и выбрасываем незаконченную запись
  // отправленный текст вылетает пузырём из поля ввода (lib/sendFlight.ts)
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onSent = () => {
      const el = box.current;
      if (el) markSendOrigin(el.querySelector<HTMLElement>('.composer__input') ?? el);
    };
    window.addEventListener('rl:sent', onSent);
    return () => window.removeEventListener('rl:sent', onSent);
  }, []);

  const backendRef = useRef(backend);
  backendRef.current = backend;
  useEffect(() => () => {
    if (typingTimer.current) backendRef.current.setTyping(false);
    clearTimeout(typingTimer.current);
    void recorder.current?.cancel();
  }, []);

  const tooLong = text.length > maxLen;
  const showError = (e: unknown, fallback: string) => toast(errorText(e, fallback), { variant: 'error' });

  // клавиатура бота: по умолчанию открыта, одноразовая после ответа — свёрнута
  const [kbOverride, setKbOverride] = useState<{ id: string; open: boolean } | null>(null);
  const kb = replyKeyboard ?? null;
  const kbOpen = !!kb && (kbOverride?.id === kb.id ? kbOverride.open : !(kb.oneTime && kb.used));
  const pressKey = (b: ChatButton) => {
    if (!kb || b.kind !== 'text') return;
    if (kb.oneTime) setKbOverride({ id: kb.id, open: false });
    backend.sendText(b.text, replying?.id ?? null).catch((e) => showError(e, 'Не удалось отправить сообщение'));
    if (replying) onClearContext();
    window.dispatchEvent(new Event('rl:sent'));
  };

  const submitText = async () => {
    const body = text.trim();
    if (!body || tooLong) return;
    typing(false);
    if (!editing && backend.onCommand) {
      try {
        if (await backend.onCommand(body)) {
          setText('');
          setPicked([]);
          textarea.current?.focus();
          return;
        }
      } catch (e) {
        showError(e, 'Не удалось выполнить команду');
        return;
      }
    }
    if (editing) {
      // без изменений — просто выходим
      if (body !== editing.text.trim()) {
        backend.editText(editing.id, body).catch((e) => showError(e, 'Не удалось изменить сообщение'));
      }
      draftBeforeEdit.current = draftBeforeEdit.current ?? '';
      onClearContext();
      return;
    }
    setText('');
    setPicked([]);
    backend.sendText(body, replying?.id ?? null, picked).catch((e) => showError(e, 'Не удалось отправить сообщение'));
    if (replying) onClearContext();
    window.dispatchEvent(new Event('rl:sent'));
    textarea.current?.focus();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (mentionOpen && !e.nativeEvent.isComposing) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        setMentionIdx((i) => (i + (e.key === 'ArrowDown' ? 1 : candidates.length - 1)) % candidates.length);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        pickMention(mentionIdx);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setMentionOff(true);
        return;
      }
    }
    if (e.key === 'Escape' && context) {
      e.preventDefault();
      onClearContext();
      return;
    }
    // на телефоне Enter — перенос строки, отправка кнопкой
    if (e.key === 'Enter' && !e.shiftKey && !coarsePointer() && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void submitText();
    }
  };

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = [...e.clipboardData.files].filter((f) => f.type.startsWith('image/'));
    if (files.length) {
      e.preventDefault();
      openAttachPreview(files);
    }
  };

  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    const files = [...(e.dataTransfer?.files ?? [])];
    if (!files.length) return;
    e.preventDefault();
    openAttachPreview(files);
  };

  const onDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (e.dataTransfer?.types?.includes('Files')) e.preventDefault();
  };

  // держим актуальный ref для очистки object URL при размонтировании
  useEffect(() => { attachItemsRef.current = attachItems; }, [attachItems]);
  useEffect(() => () => { revokeAttach(attachItemsRef.current); }, []);

  const openAttachPreview = (files: File[]) => {
    const items = makeAttachItems(files);
    if (!items.length) return;
    setAttachMenu(false);
    setAttachItems((prev) => [...prev, ...items]);
    setAttachCaption((prev) => (prev ? prev : text));
    if (text.trim()) setText('');
    setAttachOpen(true);
  };

  const closeAttachPreview = () => {
    if (attachSending) return;
    setAttachOpen(false);
    setAttachItems((prev) => { revokeAttach(prev); return []; });
    setAttachCaption('');
    if (attachMoreInput.current) attachMoreInput.current.value = '';
    if (attachPhotoInput.current) attachPhotoInput.current.value = '';
    if (attachFileInput.current) attachFileInput.current.value = '';
  };

  const cropItem = cropId ? attachItems.find((x) => x.id === cropId) ?? null : null;
  // подменяем файл кадрированным, id и порядок сохраняем
  const cropDone = (id: string, file: File) => {
    setCropId(null);
    setAttachItems((prev) => prev.map((x) => {
      if (x.id !== id) return x;
      if (x.url) URL.revokeObjectURL(x.url);
      return { ...x, file, url: URL.createObjectURL(file) };
    }));
  };

  const removeAttachItem = (id: string) => {
    setAttachItems((prev) => {
      const it = prev.find((x) => x.id === id);
      if (it?.url) URL.revokeObjectURL(it.url);
      const next = prev.filter((x) => x.id !== id);
      if (!next.length) setAttachOpen(false);
      return next;
    });
  };

  const addMoreAttach = (files: FileList | null) => {
    const list = [...(files ?? [])];
    if (!list.length) return;
    setAttachItems((prev) => [...prev, ...makeAttachItems(list)]);
    if (attachMoreInput.current) attachMoreInput.current.value = '';
  };

  const pickAnyFiles = (files: FileList | null) => {
    const list = [...(files ?? [])];
    if (!list.length) return;
    openAttachPreview(list);
    if (attachPhotoInput.current) attachPhotoInput.current.value = '';
    if (attachFileInput.current) attachFileInput.current.value = '';
  };

  // слишком большие файлы сервер не примет — говорим сразу в окне отправки, а не всплывашкой после
  const maxBytes = backend.maxFileBytes;
  const tooBig = maxBytes ? attachItems.filter((x) => x.kind !== 'image' && x.file.size > maxBytes) : [];

  const sendAttach = async () => {
    if (attachSending || !attachItems.length || tooBig.length) return;
    const caption = attachCaption.trim();
    setAttachSending(true);
    try {
      await backend.sendFiles(attachItems.map((x) => x.file), { replyToId: replying?.id ?? null, caption: caption || undefined });
      setAttachOpen(false);
      setAttachItems((prev) => { revokeAttach(prev); return []; });
      setAttachCaption('');
      if (replying) onClearContext();
      window.dispatchEvent(new Event('rl:sent'));
    } catch (e) {
      showError(e, 'Не удалось отправить файл');
    } finally {
      setAttachSending(false);
    }
  };

  /* ---------- голосовые ---------- */

  const finish = async (send: boolean) => {
    const r = recorder.current;
    recorder.current = null;
    setRec({ kind: 'idle' });
    setLevels([]);
    setElapsed(0);
    if (!r) return;
    if (!send) {
      await r.cancel();
      return;
    }
    if (r.elapsedMs() < MIN_VOICE_MS) {
      await r.cancel();
      toast('Удерживайте кнопку, чтобы записать');
      return;
    }
    try {
      const recording = await r.stop();
      backend.sendVoice(recording, replying?.id ?? null).catch((e) => showError(e, 'Не удалось отправить голосовое'));
      if (replying) onClearContext();
      window.dispatchEvent(new Event('rl:sent'));
    } catch (e) {
      console.error(e);
      toast('Не удалось записать голосовое', { variant: 'error' });
    }
  };

  const startRecording = async () => {
    const perm = await micPermission();
    if (perm === 'prompt' || perm === 'unknown') {
      // первый раз: только спрашиваем разрешение — диалог браузера сорвал бы удержание кнопки
      if (perm === 'prompt') {
        try {
          const s = await navigator.mediaDevices.getUserMedia({ audio: true });
          s.getTracks().forEach((t) => t.stop());
          toast('Микрофон разрешён — теперь удерживайте кнопку');
        } catch {
          toast('Нет доступа к микрофону', { variant: 'error' });
        }
        return;
      }
    }
    if (perm === 'denied') {
      toast('Доступ к микрофону запрещён в настройках браузера', { variant: 'error' });
      return;
    }

    released.current = false;
    setRec({ kind: 'starting' });
    const r = new VoiceRecorder();
    r.onLevel = (l) => setLevels((prev) => [...prev.slice(-31), l]);
    r.onLimit = () => void finish(true);
    try {
      await r.start();
    } catch (e) {
      console.error(e);
      setRec({ kind: 'idle' });
      toast('Нет доступа к микрофону', { variant: 'error' });
      return;
    }
    recorder.current = r;
    vibrate(20);
    if (released.current) {
      // отпустили, пока поднимался микрофон
      void finish(false);
      toast('Удерживайте кнопку, чтобы записать');
      return;
    }
    setRec({ kind: 'recording', locked: false, dx: 0, dy: 0 });
  };

  const onMicDown = (e: RPointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0 || rec.kind !== 'idle') return;
    e.currentTarget.setPointerCapture(e.pointerId);
    origin.current = { x: e.clientX, y: e.clientY };
    void startRecording();
  };

  const onMicMove = (e: RPointerEvent<HTMLButtonElement>) => {
    if (rec.kind !== 'recording' || rec.locked) return;
    const dx = Math.min(0, e.clientX - origin.current.x);
    const dy = Math.min(0, e.clientY - origin.current.y);
    if (-dx > CANCEL_DX) {
      vibrate(40);
      void finish(false);
      return;
    }
    if (-dy > LOCK_DY) {
      vibrate(20);
      setRec({ kind: 'recording', locked: true, dx: 0, dy: 0 });
      return;
    }
    setRec({ kind: 'recording', locked: false, dx, dy });
  };

  const onMicUp = () => {
    if (rec.kind === 'starting') {
      released.current = true;
      return;
    }
    if (rec.kind === 'recording' && !rec.locked) void finish(true);
  };

  const onMicCancel = () => {
    if (rec.kind === 'starting') released.current = true;
    if (rec.kind === 'recording' && !rec.locked) void finish(false);
  };

  const recording = rec.kind === 'recording';
  const slashOpen = !editing && !recording && !mentionOpen && text.startsWith('/') && !text.includes(' ') && !!backend.commands?.length;
  const shownCommands = (backend.commands ?? []).filter((c) => c.command.startsWith(text));
  const showSend = text.trim().length > 0 || !voiceOk || !!editing;
  const ctxTarget = editing ?? replying;
  const preview = ctxTarget ? (ctxTarget.text.split('\n')[0] || ctxTarget.media?.name || '') : '';
  const ctxWho = replying ? replying.senderName : '';

  return (
    <div ref={box} className="composer-box" onDrop={onDrop} onDragOver={onDragOver}>
      {attachMenu && !recording && !attachOpen && (
        <div className="attach-menu" role="menu" aria-label="Прикрепить">
          <button type="button" className="attach-menu__item" role="menuitem" onClick={() => { setAttachMenu(false); attachPhotoInput.current?.click(); }}>
            <Icon name="image" size={20} />
            <span>Фото и видео</span>
          </button>
          <button type="button" className="attach-menu__item" role="menuitem" onClick={() => { setAttachMenu(false); attachFileInput.current?.click(); }}>
            <FileGlyph size={20} />
            <span>Файл</span>
          </button>
        </div>
      )}
      {attachMenu && <div className="attach-menu__backdrop" onPointerDown={() => setAttachMenu(false)} />}
      {ctxTarget && !recording && (
        <div className="composer-ctx" role="group" aria-label={editing ? 'Редактирование' : 'Ответ'}>
          <span className="composer-ctx__bar" aria-hidden="true" />
          <span className="composer-ctx__text">
            <span className="composer-ctx__title">{editing ? 'Редактирование' : ctxWho}</span>
            <span className="composer-ctx__preview">{preview}</span>
          </span>
          <Button variant="ghost" size="sm" icon onClick={onClearContext} aria-label={editing ? 'Отменить редактирование' : 'Отменить ответ'}>
            <Icon name="close" size={18} />
          </Button>
        </div>
      )}
      {mentionOpen && !recording && (
        <ul className="mention-list" role="listbox" aria-label="Упомянуть участника">
          {candidates.map((c, i) => (
            <li key={c.id} role="option" aria-selected={i === mentionIdx}>
              <button
                type="button"
                className={`mention-item${i === mentionIdx ? ' is-active' : ''}`}
                onPointerDown={(e) => e.preventDefault()}
                onClick={() => pickMention(i)}
              >
                <ChatAvatar name={c.name} seed={c.avatarSeed} size="sm" />
                <span className="mention-item__name">{c.name}</span>
                <span className="mention-item__id">{c.hint ?? c.id}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {slashOpen && shownCommands.length > 0 && (
        <ul className="mention-list" role="listbox" aria-label="Команды">
          {shownCommands.map((c) => (
            <li key={c.command} role="option" aria-selected="false">
              <button
                type="button"
                className="mention-item"
                onPointerDown={(e) => e.preventDefault()}
                onClick={() => {
                  setText(c.command);
                  textarea.current?.focus();
                }}
              >
                <span className="mention-item__name">{c.command}</span>
                <span className="mention-item__id">{c.label}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {text.length >= counterFrom && !recording && (
        <div className={`composer-count${text.length >= maxLen ? ' is-max' : ''}`} aria-live="polite">{text.length}/{maxLen}</div>
      )}
      {kb && kbOpen && !recording && !editing && <ChatReplyKeyboardView kb={kb} onPress={pressKey} />}
      <div className={`composer${recording ? ' composer--recording' : ''}`}>
        {recording ? (
          <div className="rec-bar" aria-live="polite">
            <span className="rec-bar__dot" />
            <span className="rec-bar__time">{formatDuration(elapsed)}</span>
            <span className="rec-bar__levels" aria-hidden="true">
              {levels.map((l, i) => <span key={i} style={{ transform: `scaleY(${Math.max(0.1, l).toFixed(3)})` }} />)}
            </span>
            {rec.locked ? (
              <Button variant="ghost" size="sm" onClick={() => void finish(false)} aria-label="Удалить запись">
                <Icon name="trash" size={18} />
              </Button>
            ) : (
              <span className="rec-bar__hint" style={{ transform: `translateX(${rec.dx * 0.6}px)`, opacity: 1 + rec.dx / CANCEL_DX }}>
                <Icon name="back" size={14} /> влево — отмена
              </span>
            )}
          </div>
        ) : (
          <>
            <Button variant="ghost" icon aria-label="Прикрепить" aria-haspopup="menu" aria-expanded={attachMenu} onClick={() => setAttachMenu((v) => !v)}>
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M21 11.5l-8.6 8.6a5 5 0 0 1-7.1-7.1l9-9a3.3 3.3 0 0 1 4.7 4.7l-9 9a1.7 1.7 0 0 1-2.4-2.4l8.3-8.3" />
              </svg>
            </Button>
            <input ref={attachPhotoInput} type="file" accept="image/*,video/*" multiple hidden onChange={(e) => pickAnyFiles(e.target.files)} />
            <input ref={attachFileInput} type="file" multiple hidden onChange={(e) => pickAnyFiles(e.target.files)} />
            <textarea
              ref={textarea}
              className="composer__input"
              rows={1}
              placeholder={kb?.placeholder || 'Сообщение'}
              value={text}
              maxLength={maxLen}
              onChange={(e) => {
                const v = e.target.value.slice(0, maxLen);
                setText(v);
                setCaret(e.target.selectionStart ?? v.length);
                setMentionOff(false);
                if (v && !editing) typing(true);
              }}
              onSelect={(e) => setCaret(e.currentTarget.selectionStart ?? text.length)}
              onKeyDown={onKeyDown}
              onPaste={onPaste}
              onBlur={() => typing(false)}
              enterKeyHint={coarsePointer() ? 'enter' : 'send'}
              aria-label="Сообщение"
            />
            {kb && !editing && (
              <Button
                variant="ghost"
                icon
                className={`composer__kb-toggle${kbOpen ? ' is-active' : ''}`}
                aria-label={kbOpen ? 'Скрыть клавиатуру бота' : 'Показать клавиатуру бота'}
                aria-pressed={kbOpen}
                onClick={() => setKbOverride({ id: kb.id, open: !kbOpen })}
              >
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <rect x="2" y="6" width="20" height="12" rx="2" />
                  <path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10" />
                </svg>
              </Button>
            )}
          </>
        )}

        {showSend && !recording ? (
          <Button variant="primary" icon round aria-label={editing ? 'Сохранить' : 'Отправить'} onClick={() => void submitText()} disabled={!text.trim() || tooLong}>
            <Icon name="send" />
          </Button>
        ) : recording && rec.locked ? (
          <Button variant="primary" icon round aria-label="Отправить голосовое" onClick={() => void finish(true)}>
            <Icon name="send" />
          </Button>
        ) : (
          <div className="mic-wrap">
            {recording && (
              <span className="mic-lock" style={{ transform: `translateY(${rec.dy * 0.5}px)` }} aria-hidden="true">
                <Icon name="lock" size={16} />
                <Icon name="chevronUp" size={14} />
              </span>
            )}
            <button
              type="button"
              className={`mic-btn${recording ? ' is-recording' : ''}${rec.kind === 'starting' ? ' is-starting' : ''}`}
              aria-label="Удерживайте для записи голосового"
              onPointerDown={onMicDown}
              onPointerMove={onMicMove}
              onPointerUp={onMicUp}
              onPointerCancel={onMicCancel}
              onContextMenu={(e) => e.preventDefault()}
              style={recording && !rec.locked ? { transform: `translate(${rec.dx}px, 0) scale(1.35)` } : undefined}
            >
              <Icon name="mic" />
            </button>
          </div>
        )}
      </div>

      <Modal
        open={attachOpen}
        onClose={closeAttachPreview}
        title={attachItems.length > 1 ? `Отправить ${attachItems.length} файл(ов)` : 'Отправить файл'}
        className="attach-modal"
        actions={
          <>
            <Button variant="ghost" onClick={closeAttachPreview} disabled={attachSending}>Отмена</Button>
            <Button variant="primary" onClick={() => void sendAttach()} disabled={attachSending || !attachItems.length || tooBig.length > 0} busy={attachSending}>
              {attachItems.length > 1 ? `Отправить ${attachItems.length}` : 'Отправить'}
            </Button>
          </>
        }
      >
        <div className="attach-sheet">
          <div className="attach-grid" aria-label="Выбранные файлы">
            {attachItems.map((it) => (
              <div key={it.id} className={`attach-tile${tooBig.includes(it) ? ' attach-tile--too-big' : ''}`}>
                {it.kind === 'image' && it.url ? (
                  <img className="attach-tile__preview" src={it.url} alt={it.file.name} />
                ) : it.kind === 'video' && it.url ? (
                  <div className="attach-tile__preview attach-tile__video">
                    <video src={it.url} muted preload="metadata" />
                    <span className="attach-tile__play"><Icon name="play" size={20} /></span>
                  </div>
                ) : (
                  <div className="attach-tile__file">
                    <FileGlyph size={28} />
                    <span className="attach-tile__name" title={it.file.name}>{it.file.name}</span>
                    <span className="attach-tile__size">{formatSize(it.file.size)}</span>
                  </div>
                )}
                {it.kind === 'image' && it.file.type !== 'image/gif' && (
                  <button type="button" className="attach-tile__crop" aria-label="Кадрировать" onClick={() => setCropId(it.id)}>
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M6 2v14a2 2 0 0 0 2 2h14" />
                      <path d="M18 22V8a2 2 0 0 0-2-2H2" />
                    </svg>
                  </button>
                )}
                <button type="button" className="attach-tile__remove" aria-label={`Убрать ${it.file.name}`} onClick={() => removeAttachItem(it.id)}>
                  <Icon name="close" size={14} />
                </button>
              </div>
            ))}
            <button type="button" className="attach-tile attach-tile--add" onClick={() => attachMoreInput.current?.click()} aria-label="Добавить ещё">
              <Icon name="plus" size={24} />
              <span>Добавить</span>
            </button>
            <input ref={attachMoreInput} type="file" multiple hidden onChange={(e) => addMoreAttach(e.target.files)} />
          </div>
          {cropItem && (
            <PhotoCrop file={cropItem.file} onCancel={() => setCropId(null)} onDone={(f) => cropDone(cropItem.id, f)} />
          )}
          {tooBig.length > 0 && maxBytes && (
            <p className="attach-error" role="alert">
              {tooBig.length === 1
                ? `«${tooBig[0].file.name}» — ${formatSize(tooBig[0].file.size)}, а можно не больше ${formatSize(maxBytes)}. Уберите его или обрежьте видео.`
                : `${tooBig.length} файла больше ${formatSize(maxBytes)} — уберите их или обрежьте видео.`}
            </p>
          )}
          <textarea
            className="rl-input attach-caption"
            rows={2}
            placeholder="Подпись…"
            value={attachCaption}
            onChange={(e) => setAttachCaption(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !coarsePointer() && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void sendAttach();
              }
            }}
            aria-label="Подпись"
          />
        </div>
      </Modal>
    </div>
  );
}
