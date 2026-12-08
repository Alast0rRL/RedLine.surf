import { useEffect, useRef } from 'react';
import { reducedMotion } from '../../lib/motion';

/*
 * Фон за RedHead — «цифровое пространство»: колонки символов кода падают сверху вниз и тают
 * (просьба владельца 08.12.2026: «на заднем фоне за редхедой код, как в матрице»).
 *
 * Как рисуем: холст прозрачный, чтобы под ним была тема приложения (светлая или тёмная). Каждый кадр
 * старые символы чуть стираются (destination-out с прозрачностью FADE) — так получается хвост,
 * затем в каждой колонке рисуется новый символ на строку ниже. Головной символ ярче хвоста.
 * Экономия: не чаще FPS кадров в секунду, вне экрана и в фоне вкладки — стоп; при «меньше движения»
 * в системе — один неподвижный кадр.
 */

const GLYPHS = 'アイウエオカキクケコサシスセソタチツテトナニヌネノ0123456789ABCDEF<>/{}[]=+*#$%&;:'.split('');
const CELL = 15; // шаг колонок и строк, px
const FONT = 13; // размер символа, px
const FPS = 22; // кадров в секунду: глазу хватает, батарее легче
const FADE = 0.09; // сколько хвоста стирается за кадр (меньше — длиннее хвосты)

export function CodeRain() {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1); // больше 2 не нужно: символы и так чёткие
    let cols: number[] = []; // номер строки, где сейчас голова каждой колонки
    let w = 0;
    let h = 0;
    let raf = 0;
    let last = 0;
    let visible = true;

    // цвета берём из темы Redline, чтобы код был «фирменно» красным и в светлой, и в тёмной теме
    const css = getComputedStyle(canvas);
    const rgb = (css.getPropertyValue('--rl-red-500-rgb') || '229 57 53').trim().replace(/\s+/g, ',');
    const headRgb = (css.getPropertyValue('--rl-red-400-rgb') || '255 107 107').trim().replace(/\s+/g, ',');

    const resize = () => {
      const r = canvas.getBoundingClientRect();
      w = Math.max(1, Math.round(r.width));
      h = Math.max(1, Math.round(r.height));
      canvas.width = w * dpr;
      canvas.height = h * dpr;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.font = `${FONT}px ui-monospace, 'JetBrains Mono', monospace`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      // колонки стартуют в случайной высоте — экран сразу «живой», а не с пустой строки
      cols = Array.from({ length: Math.ceil(w / CELL) }, () => Math.floor(Math.random() * (h / CELL)));
    };

    const frame = (prefill = false) => {
      // стираем часть старого: хвосты тают
      ctx.globalCompositeOperation = 'destination-out';
      ctx.fillStyle = `rgba(0,0,0,${FADE})`;
      ctx.fillRect(0, 0, w, h);
      ctx.globalCompositeOperation = 'source-over';
      for (let i = 0; i < cols.length; i++) {
        const x = i * CELL + CELL / 2;
        const y = cols[i] * CELL;
        const ch = GLYPHS[(Math.random() * GLYPHS.length) | 0];
        // символ над головой перекрашиваем в обычный цвет хвоста, голову — ярче
        ctx.fillStyle = `rgba(${rgb},0.55)`;
        ctx.fillText(GLYPHS[(Math.random() * GLYPHS.length) | 0], x, y - CELL);
        ctx.fillStyle = `rgba(${headRgb},0.95)`;
        ctx.fillText(ch, x, y);
        // дошла до низа — с небольшой вероятностью начинает сначала (колонки не синхронны)
        cols[i] = y > h && Math.random() > (prefill ? 0.9 : 0.975) ? 0 : cols[i] + 1;
      }
    };

    const loop = (now: number) => {
      raf = requestAnimationFrame(loop);
      if (now - last < 1000 / FPS) return;
      last = now;
      frame();
    };

    const start = () => {
      cancelAnimationFrame(raf);
      if (visible && document.visibilityState === 'visible') raf = requestAnimationFrame(loop);
    };

    resize();
    for (let i = 0; i < 60; i++) frame(true); // заранее «нарисовать» хвосты, чтобы не начинать с пустоты
    const ro = new ResizeObserver(() => {
      resize();
      for (let i = 0; i < 60; i++) frame(true);
    });
    ro.observe(canvas);
    if (reducedMotion()) return () => ro.disconnect(); // один неподвижный кадр — без анимации

    // не крутим, когда сцена вне экрана или вкладка в фоне
    const io = new IntersectionObserver(([e]) => {
      visible = e.isIntersecting;
      start();
    });
    io.observe(canvas);
    const onVis = () => start();
    document.addEventListener('visibilitychange', onVis);
    start();
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      io.disconnect();
      document.removeEventListener('visibilitychange', onVis);
    };
  }, []);

  return <canvas ref={ref} className="mari3-rain" aria-hidden="true" />;
}
