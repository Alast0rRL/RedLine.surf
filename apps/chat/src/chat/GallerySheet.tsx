import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '../components/ui';
import { FileGlyph } from '../room/FileMessage';
import { useBackClose } from '../hooks/useBackClose';
import { onNative, type GalleryAccess, type NativeGalleryItem } from '../lib/native';

const PAGE = 90;
const api = () => window.RedlineNative;
const thumbUrl = (it: NativeGalleryItem) => `/__rl_gallery/thumb/${it.kind}/${it.id}`;
const fileUrl = (it: NativeGalleryItem) => `/__rl_gallery/file/${it.kind}/${it.id}`;

/** Встроенная галерея есть только в оболочке сборки 6+. */
export function hasNativeGallery(): boolean {
  return typeof api()?.galleryList === 'function';
}

function readAccess(): GalleryAccess {
  const s = api()?.galleryState?.();
  return s === 'granted' || s === 'partial' ? s : 'denied';
}

function readPage(offset: number): NativeGalleryItem[] {
  try {
    const raw = JSON.parse(api()?.galleryList?.(offset, PAGE) ?? '[]');
    return Array.isArray(raw) ? (raw as NativeGalleryItem[]) : [];
  } catch {
    return [];
  }
}

function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/**
 * Скрепка как в Telegram: снизу выезжает сетка последних фото и видео прямо из памяти телефона,
 * нажатие отмечает номером, «Далее» — к окну отправки. Без системного окна выбора и подтверждений.
 */
export function GallerySheet({
  onClose,
  onPick,
  onPickFiles,
}: {
  onClose: () => void;
  onPick: (files: File[]) => void;
  /** Системные окна: «Файл» и запасной выбор фото, если доступа нет. */
  onPickFiles: (kind: 'media' | 'file') => void;
}) {
  const close = useBackClose(onClose);
  const [access, setAccess] = useState<GalleryAccess>(readAccess);
  const [items, setItems] = useState<NativeGalleryItem[]>([]);
  const [done, setDone] = useState(false);
  const [picked, setPicked] = useState<NativeGalleryItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [asked, setAsked] = useState(false);
  const [error, setError] = useState('');
  const grid = useRef<HTMLDivElement>(null);

  const reload = useCallback(() => {
    const first = readPage(0);
    setItems(first);
    setDone(first.length < PAGE);
  }, []);

  useEffect(() => {
    if (access !== 'denied') reload();
    else setItems([]);
  }, [access, reload]);

  // ответ на системный запрос разрешения
  useEffect(() => onNative('gallery', (e) => setAccess(e.state)), []);

  // вернулись из настроек — перечитываем доступ
  useEffect(() => {
    const onVis = () => { if (document.visibilityState === 'visible') setAccess(readAccess()); };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);

  const more = () => {
    if (done) return;
    const next = readPage(items.length);
    if (next.length < PAGE) setDone(true);
    if (next.length) setItems((prev) => [...prev, ...next]);
  };

  const onScroll = () => {
    const el = grid.current;
    if (el && el.scrollTop + el.clientHeight > el.scrollHeight - 600) more();
  };

  const toggle = (it: NativeGalleryItem) => {
    setPicked((prev) => (prev.some((p) => p.id === it.id && p.kind === it.kind)
      ? prev.filter((p) => !(p.id === it.id && p.kind === it.kind))
      : [...prev, it]));
    api()?.vibrate(8);
  };

  const ask = () => {
    setAsked(true);
    api()?.requestGallery?.();
  };

  const next = async () => {
    if (!picked.length || loading) return;
    setLoading(true);
    setError('');
    try {
      const files = await Promise.all(picked.map(async (it) => {
        const res = await fetch(fileUrl(it));
        if (!res.ok) throw new Error(it.name);
        const blob = await res.blob();
        return new File([blob], it.name, { type: it.mime || blob.type });
      }));
      // окно отправки открываем, когда запись галереи уже ушла из истории
      close(() => onPick(files));
    } catch {
      setError('Не удалось открыть файл из галереи. Попробуйте ещё раз.');
      setLoading(false);
    }
  };

  const numberOf = (it: NativeGalleryItem) => picked.findIndex((p) => p.id === it.id && p.kind === it.kind) + 1;

  return createPortal(
    <div className="gsheet" role="dialog" aria-modal="true" aria-label="Галерея">
      <div className="gsheet__backdrop" onPointerDown={() => close()} />
      <div className="gsheet__panel">
        <div className="gsheet__head">
          <span className="gsheet__grip" aria-hidden="true" />
          <button type="button" className="gsheet__x" aria-label="Закрыть" onClick={() => close()}>
            <Icon name="close" size={20} />
          </button>
          <span className="gsheet__title">{picked.length ? `Выбрано: ${picked.length}` : 'Галерея'}</span>
          <button type="button" className="gsheet__link" onClick={() => { onPickFiles('file'); close(); }}>
            <FileGlyph size={18} />
            <span>Файл</span>
          </button>
        </div>

        {access === 'partial' && (
          <button type="button" className="gsheet__note" onClick={ask}>
            Видны только выбранные фото. <b>Открыть доступ ко всем</b>
          </button>
        )}

        {access === 'denied' ? (
          <div className="gsheet__empty">
            <Icon name="image" size={36} />
            <p>Разрешите доступ к фото и видео — тогда галерея откроется прямо здесь.</p>
            <button type="button" className="gsheet__btn" onClick={ask}>Разрешить доступ</button>
            {asked && (
              <button type="button" className="gsheet__btn gsheet__btn--ghost" onClick={() => api()?.openAppSettings?.()}>
                Открыть настройки
              </button>
            )}
            <button type="button" className="gsheet__btn gsheet__btn--ghost" onClick={() => { onPickFiles('media'); close(); }}>
              Выбрать без доступа
            </button>
          </div>
        ) : (
          <div className="gsheet__grid" ref={grid} onScroll={onScroll}>
            {items.map((it) => {
              const n = numberOf(it);
              return (
                <button
                  key={`${it.kind}${it.id}`}
                  type="button"
                  className={`gsheet__cell${n ? ' is-picked' : ''}`}
                  aria-pressed={!!n}
                  aria-label={`${it.kind === 'video' ? 'Видео' : 'Фото'} ${it.name}`}
                  onClick={() => toggle(it)}
                >
                  <img src={thumbUrl(it)} alt="" loading="lazy" decoding="async" draggable={false} />
                  {it.kind === 'video' && <span className="gsheet__dur">{duration(it.duration)}</span>}
                  <span className="gsheet__check" aria-hidden="true">{n || ''}</span>
                </button>
              );
            })}
            {!items.length && <p className="gsheet__none">В галерее пока нет фото и видео.</p>}
          </div>
        )}

        {error && <p className="gsheet__error" role="alert">{error}</p>}

        {picked.length > 0 && (
          <div className="gsheet__bar">
            <button type="button" className="gsheet__next" onClick={next} disabled={loading}>
              {loading ? <span className="rl-spinner" /> : <>Далее <span className="gsheet__count">{picked.length}</span></>}
            </button>
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}
