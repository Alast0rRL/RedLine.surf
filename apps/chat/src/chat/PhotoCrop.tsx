import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent as RPointerEvent } from 'react';

type Rect = { x: number; y: number; w: number; h: number }; // в px экрана, внутри картинки
type Corner = 'nw' | 'ne' | 'sw' | 'se';
type Decoded = { src: CanvasImageSource; w: number; h: number; close?: () => void };

const MIN = 40;

async function decode(file: File): Promise<Decoded> {
  try {
    const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
    return { src: bmp, w: bmp.width, h: bmp.height, close: () => bmp.close() };
  } catch {
    // запасной путь через <img>
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      return { src: img, w: img.naturalWidth, h: img.naturalHeight };
    } finally {
      URL.revokeObjectURL(url);
    }
  }
}

const clamp = (v: number, a: number, b: number) => Math.min(Math.max(v, a), b);

export function PhotoCrop({ file, onCancel, onDone }: {
  file: File;
  onCancel: () => void;
  onDone: (file: File) => void;
}) {
  const stageRef = useRef<HTMLDivElement>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [dec, setDec] = useState<Decoded | null>(null);
  const [failed, setFailed] = useState(false);
  const [rot, setRot] = useState(0); // 0..3 четвертей по часовой
  const [square, setSquare] = useState(false);
  const [img, setImg] = useState<Rect>({ x: 0, y: 0, w: 0, h: 0 }); // область картинки на сцене
  const [rect, setRect] = useState<Rect>({ x: 0, y: 0, w: 0, h: 0 });
  const [busy, setBusy] = useState(false);
  const drag = useRef<{ mode: 'move' | Corner; px: number; py: number; r: Rect } | null>(null);
  const prevImg = useRef<Rect>(img);
  const rectRef = useRef(rect);
  rectRef.current = rect;

  useEffect(() => {
    const u = URL.createObjectURL(file);
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [file]);

  useEffect(() => {
    let dead = false;
    let d: Decoded | null = null;
    decode(file).then(
      (x) => { if (dead) x.close?.(); else { d = x; setDec(x); } },
      () => { if (!dead) setFailed(true); },
    );
    return () => { dead = true; d?.close?.(); };
  }, [file]);

  // размеры с учётом поворота
  const nw = dec ? (rot % 2 ? dec.h : dec.w) : 0;
  const nh = dec ? (rot % 2 ? dec.w : dec.h) : 0;

  // раскладка: картинка по центру сцены (contain); рамка масштабируется вместе с ней
  const layout = useCallback((resetRect: boolean) => {
    const st = stageRef.current;
    if (!st || !nw || !nh) return;
    const sw = st.clientWidth;
    const sh = st.clientHeight;
    if (sw < 2 || sh < 2) return;
    const s = Math.min(sw / nw, sh / nh);
    const next: Rect = { w: nw * s, h: nh * s, x: (sw - nw * s) / 2, y: (sh - nh * s) / 2 };
    const old = prevImg.current;
    prevImg.current = next;
    setImg(next);
    if (resetRect || !old.w) {
      setRect({ x: next.x, y: next.y, w: next.w, h: next.h });
    } else {
      const k = next.w / old.w;
      const r = rectRef.current;
      setRect({ x: next.x + (r.x - old.x) * k, y: next.y + (r.y - old.y) * k, w: r.w * k, h: r.h * k });
    }
  }, [nw, nh]);

  // смена картинки/поворота — рамка на всё изображение
  useLayoutEffect(() => {
    prevImg.current = { x: 0, y: 0, w: 0, h: 0 };
    layout(true);
  }, [layout]);

  useEffect(() => {
    const st = stageRef.current;
    if (!st) return;
    const ro = new ResizeObserver(() => layout(false));
    ro.observe(st);
    return () => ro.disconnect();
  }, [layout]);

  // Escape = отмена, не закрывая диалог под нами
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopImmediatePropagation();
      onCancel();
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [onCancel]);

  const down = (mode: 'move' | Corner) => (e: RPointerEvent<HTMLElement>) => {
    if (busy || e.button > 0) return;
    e.preventDefault();
    e.stopPropagation();
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* синтетическое событие */ }
    drag.current = { mode, px: e.clientX, py: e.clientY, r: rect };
  };

  const move = (e: RPointerEvent<HTMLElement>) => {
    const d = drag.current;
    if (!d) return;
    const dx = e.clientX - d.px;
    const dy = e.clientY - d.py;
    const { r } = d;
    const L = img.x, T = img.y, R = img.x + img.w, B = img.y + img.h;
    if (d.mode === 'move') {
      setRect({ ...r, x: clamp(r.x + dx, L, R - r.w), y: clamp(r.y + dy, T, B - r.h) });
      return;
    }
    // противоположный угол неподвижен
    const left = d.mode === 'nw' || d.mode === 'sw';
    const top = d.mode === 'nw' || d.mode === 'ne';
    const ax = left ? r.x + r.w : r.x;
    const ay = top ? r.y + r.h : r.y;
    let w = clamp(left ? r.w - dx : r.w + dx, MIN, left ? ax - L : R - ax);
    let h = clamp(top ? r.h - dy : r.h + dy, MIN, top ? ay - T : B - ay);
    if (square) {
      const maxS = Math.min(left ? ax - L : R - ax, top ? ay - T : B - ay);
      const s = clamp(Math.max(w, h), MIN, Math.max(MIN, maxS));
      w = s;
      h = s;
    }
    setRect({ x: left ? ax - w : ax, y: top ? ay - h : ay, w, h });
  };

  const up = () => { drag.current = null; };

  const toggleSquare = () => {
    const next = !square;
    setSquare(next);
    if (!next) return;
    // наибольший квадрат по центру текущей рамки
    const s = Math.min(rect.w, rect.h);
    setRect({ x: rect.x + (rect.w - s) / 2, y: rect.y + (rect.h - s) / 2, w: s, h: s });
  };

  const reset = () => {
    setSquare(false);
    if (rot) setRot(0);
    else layout(true);
  };

  const rotate = () => {
    setRot((r) => (r + 1) % 4);
    setSquare(false);
  };

  const done = async () => {
    if (!dec || busy || !img.w) return;
    const full = rot === 0 && Math.abs(rect.x - img.x) < 1 && Math.abs(rect.y - img.y) < 1
      && Math.abs(rect.w - img.w) < 1 && Math.abs(rect.h - img.h) < 1;
    if (full) { onCancel(); return; }
    setBusy(true);
    try {
      const k = nw / img.w; // экран → натуральные px (в повёрнутой системе)
      const sx = Math.round(clamp((rect.x - img.x) * k, 0, nw - 1));
      const sy = Math.round(clamp((rect.y - img.y) * k, 0, nh - 1));
      const sw = Math.max(1, Math.min(Math.round(rect.w * k), nw - sx));
      const sh = Math.max(1, Math.min(Math.round(rect.h * k), nh - sy));
      // рисуем повёрнутое изображение целиком, затем берём из него вырезку
      const full1 = document.createElement('canvas');
      full1.width = nw;
      full1.height = nh;
      const fx = full1.getContext('2d');
      if (!fx) throw new Error('canvas');
      fx.translate(nw / 2, nh / 2);
      fx.rotate((rot * Math.PI) / 2);
      fx.drawImage(dec.src, -dec.w / 2, -dec.h / 2);
      const out = document.createElement('canvas');
      out.width = sw;
      out.height = sh;
      const ox = out.getContext('2d');
      if (!ox) throw new Error('canvas');
      ox.drawImage(full1, sx, sy, sw, sh, 0, 0, sw, sh);
      full1.width = 0;
      const keep = file.type === 'image/png' || file.type === 'image/webp';
      const type = keep ? file.type : 'image/jpeg';
      const blob = await new Promise<Blob | null>((res) => out.toBlob(res, type, 0.92));
      out.width = 0;
      if (!blob) throw new Error('blob');
      const ext = type === 'image/png' ? 'png' : type === 'image/webp' ? 'webp' : 'jpg';
      const base = file.name.replace(/\.[^./\\]+$/, '') || 'photo';
      onDone(new File([blob], `${base}.${ext}`, { type, lastModified: Date.now() }));
    } catch {
      setFailed(true);
      setBusy(false);
    }
  };

  const rotStyle = dec && url ? (() => {
    // исходная картинка в нативной ориентации, повернутая внутри области `img`
    const w = rot % 2 ? img.h : img.w;
    const h = rot % 2 ? img.w : img.h;
    return {
      width: w, height: h,
      left: img.x + (img.w - w) / 2, top: img.y + (img.h - h) / 2,
      transform: `rotate(${rot * 90}deg)`,
    };
  })() : null;

  return (
    <div className="photo-crop" role="dialog" aria-modal="true" aria-label="Кадрирование фото">
      {failed ? (
        <>
          <p className="photo-crop__msg" role="alert">Этот формат нельзя кадрировать</p>
          <div className="photo-crop__bar">
            <button type="button" className="photo-crop__btn" onClick={onCancel}>Отмена</button>
          </div>
        </>
      ) : (
        <>
          <div className="photo-crop__stage" ref={stageRef}>
            {rotStyle && url && (
              <img className="photo-crop__img" src={url} alt="" draggable={false} style={rotStyle} />
            )}
            {img.w > 0 && (
              <div
                className="photo-crop__rect"
                style={{ left: rect.x, top: rect.y, width: rect.w, height: rect.h }}
                onPointerDown={down('move')}
                onPointerMove={move}
                onPointerUp={up}
                onPointerCancel={up}
              >
                <i className="photo-crop__grid photo-crop__grid--v1" />
                <i className="photo-crop__grid photo-crop__grid--v2" />
                <i className="photo-crop__grid photo-crop__grid--h1" />
                <i className="photo-crop__grid photo-crop__grid--h2" />
                {(['nw', 'ne', 'sw', 'se'] as Corner[]).map((c) => (
                  <span
                    key={c}
                    className={`photo-crop__handle photo-crop__handle--${c}`}
                    onPointerDown={down(c)}
                    onPointerMove={move}
                    onPointerUp={up}
                    onPointerCancel={up}
                  />
                ))}
              </div>
            )}
          </div>
          <div className="photo-crop__bar">
            <button type="button" className="photo-crop__btn" onClick={onCancel} disabled={busy}>Отмена</button>
            <button type="button" className="photo-crop__btn" onClick={toggleSquare} aria-pressed={square} disabled={busy || !dec}>
              {square ? 'Свободно' : 'Квадрат'}
            </button>
            <button type="button" className="photo-crop__btn photo-crop__btn--icon" onClick={rotate} aria-label="Повернуть" disabled={busy || !dec}>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M21 12a9 9 0 1 1-3-6.7" />
                <path d="M21 4v5h-5" />
              </svg>
            </button>
            <button type="button" className="photo-crop__btn" onClick={reset} disabled={busy || !dec}>Сбросить</button>
            <button type="button" className="photo-crop__btn photo-crop__btn--primary" onClick={() => void done()} disabled={busy || !dec}>Готово</button>
          </div>
        </>
      )}
    </div>
  );
}
