import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '../components/ui';
import { FileGlyph, formatSize } from '../room/FileMessage';
import { useBackClose } from '../hooks/useBackClose';
import { PhotoCrop } from './PhotoCrop';

export interface AttachItem {
  id: string;
  file: File;
  url: string | null;
  kind: 'image' | 'video' | 'file';
}

const coarsePointer = () => window.matchMedia('(pointer: coarse)').matches;

/**
 * Отправка вложений как в Telegram: фото на весь экран на тёмном фоне, листаются пальцем,
 * снизу миниатюры и строка подписи с круглой кнопкой отправки. Кадрирование — поверх.
 */
export function AttachSheet({
  items,
  caption,
  onCaption,
  sending,
  tooBig,
  maxBytes,
  onClose,
  onSend,
  onRemove,
  onAddMore,
  onCrop,
}: {
  items: AttachItem[];
  caption: string;
  onCaption: (v: string) => void;
  sending: boolean;
  tooBig: AttachItem[];
  maxBytes?: number;
  onClose: () => void;
  onSend: () => void;
  onRemove: (id: string) => void;
  onAddMore: (files: FileList | null) => void;
  onCrop: (id: string, file: File) => void;
}) {
  const close = useBackClose(onClose);
  const stage = useRef<HTMLDivElement>(null);
  const moreInput = useRef<HTMLInputElement>(null);
  const [index, setIndex] = useState(0);
  const [cropId, setCropId] = useState<string | null>(null);
  const prevCount = useRef(items.length);

  const current = items[Math.min(index, items.length - 1)];
  const cropItem = cropId ? items.find((x) => x.id === cropId) ?? null : null;
  const blocked = tooBig.length > 0;

  // добавили ещё — показываем первое из новых
  useEffect(() => {
    const el = stage.current;
    if (el && items.length > prevCount.current) {
      el.scrollTo({ left: prevCount.current * el.clientWidth, behavior: 'smooth' });
    }
    prevCount.current = items.length;
    if (index > items.length - 1) setIndex(Math.max(0, items.length - 1));
  }, [items.length, index]);

  const onScroll = () => {
    const el = stage.current;
    if (!el || !el.clientWidth) return;
    setIndex(Math.max(0, Math.min(items.length - 1, Math.round(el.scrollLeft / el.clientWidth))));
  };
  const go = (i: number) => {
    const el = stage.current;
    if (el) el.scrollTo({ left: i * el.clientWidth, behavior: 'smooth' });
  };

  const send = () => {
    if (sending || blocked || !items.length) return;
    onSend();
  };

  const media = items.filter((x) => x.kind !== 'file').length;
  const title = items.length === 1
    ? (current?.kind === 'image' ? 'Фото' : current?.kind === 'video' ? 'Видео' : 'Файл')
    : `${index + 1} из ${items.length}`;

  return createPortal(
    <div className="asheet" role="dialog" aria-modal="true" aria-label="Отправить вложения">
      <div className="asheet__top">
        <button type="button" className="asheet__icon" aria-label="Отмена" onClick={() => close()} disabled={sending}>
          <Icon name="close" size={22} />
        </button>
        <span className="asheet__title">{title}</span>
        {current?.kind === 'image' && current.file.type !== 'image/gif' && (
          <button type="button" className="asheet__icon" aria-label="Кадрировать" onClick={() => setCropId(current.id)} disabled={sending}>
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M6 2v14a2 2 0 0 0 2 2h14" />
              <path d="M18 22V8a2 2 0 0 0-2-2H2" />
            </svg>
          </button>
        )}
        {current && (
          <button type="button" className="asheet__icon" aria-label={`Убрать ${current.file.name}`} onClick={() => onRemove(current.id)} disabled={sending}>
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
            </svg>
          </button>
        )}
      </div>

      <div className="asheet__stage" ref={stage} onScroll={onScroll}>
        {items.map((it) => (
          <figure key={it.id} className={`asheet__slide${tooBig.includes(it) ? ' is-too-big' : ''}`}>
            {it.kind === 'image' && it.url ? (
              <img src={it.url} alt={it.file.name} draggable={false} />
            ) : it.kind === 'video' && it.url ? (
              <video src={it.url} controls playsInline preload="metadata" />
            ) : (
              <div className="asheet__file">
                <FileGlyph size={40} />
                <span className="asheet__file-name">{it.file.name}</span>
                <span className="asheet__file-size">{formatSize(it.file.size)}</span>
              </div>
            )}
          </figure>
        ))}
      </div>

      {blocked && maxBytes ? (
        <p className="asheet__error" role="alert">
          {tooBig.length === 1
            ? `«${tooBig[0].file.name}» — ${formatSize(tooBig[0].file.size)}, а можно не больше ${formatSize(maxBytes)}. Уберите его или обрежьте видео.`
            : `${tooBig.length} файла больше ${formatSize(maxBytes)} — уберите их или обрежьте видео.`}
        </p>
      ) : null}

      <div className="asheet__thumbs" aria-label="Выбранные файлы">
        {items.length > 1 && items.map((it, i) => (
          <button
            key={it.id}
            type="button"
            className={`asheet__thumb${i === index ? ' is-current' : ''}${tooBig.includes(it) ? ' is-too-big' : ''}`}
            aria-label={`Показать ${it.file.name}`}
            onClick={() => go(i)}
          >
            {it.kind === 'image' && it.url ? <img src={it.url} alt="" /> : it.kind === 'video' && it.url ? <video src={it.url} muted preload="metadata" /> : <FileGlyph size={20} />}
          </button>
        ))}
        <button type="button" className="asheet__thumb asheet__thumb--add" aria-label="Добавить ещё" onClick={() => moreInput.current?.click()} disabled={sending}>
          <Icon name="plus" size={22} />
        </button>
        <input ref={moreInput} type="file" multiple hidden onChange={(e) => { onAddMore(e.target.files); e.target.value = ''; }} />
      </div>

      <div className="asheet__bar">
        <textarea
          className="asheet__caption"
          rows={1}
          placeholder={media ? 'Добавить подпись…' : 'Комментарий…'}
          value={caption}
          onChange={(e) => {
            onCaption(e.target.value);
            const t = e.target;
            t.style.height = 'auto';
            t.style.height = `${Math.min(t.scrollHeight, 140)}px`;
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !coarsePointer() && !e.nativeEvent.isComposing) {
              e.preventDefault();
              send();
            }
          }}
          aria-label="Подпись"
        />
        <button type="button" className="asheet__send" aria-label={items.length > 1 ? `Отправить ${items.length}` : 'Отправить'} onClick={send} disabled={sending || blocked || !items.length}>
          {sending ? <span className="rl-spinner" /> : <Icon name="send" size={22} />}
          {items.length > 1 && !sending && <span className="asheet__badge">{items.length}</span>}
        </button>
      </div>

      {cropItem && (
        <PhotoCrop file={cropItem.file} onCancel={() => setCropId(null)} onDone={(f) => { setCropId(null); onCrop(cropItem.id, f); }} />
      )}
    </div>,
    document.body,
  );
}
