import { useLayoutEffect, useRef } from 'react';
// волны — общие для всех сайтов Redline: разметка и стили из дизайн-системы
import { WAVE_PATH, WAVE_LAYERS as LAYERS, waveLayerTop, syncWaves } from '@redline/ui/waves.js';
import '@redline/ui/waves.css';

/**
 * Четыре слоя волны как на сайте. Каждый слой — свой маленький SVG, который двигает видеокарта
 * (transform у HTML-элемента), а не перерисовка SVG в каждом кадре: на телефоне это и давало рывки.
 */
export function Waves({ subtle = false, className = '' }: { subtle?: boolean; className?: string }) {
  const ref = useRef<HTMLDivElement | null>(null);
  // все волны на странице — на общих часах: анимация как будто идёт с загрузки страницы, а не с
  // появления этого экземпляра. Иначе при смене окна (заставка → чат, вход → чат) новая волна
  // начиналась в другой фазе и одна волна «перескакивала» в другую.
  useLayoutEffect(() => {
    if (ref.current) syncWaves(ref.current);
  }, []);
  return (
    <div ref={ref} className={`waves${subtle ? ' waves--subtle' : ''}${className ? ` ${className}` : ''}`} aria-hidden="true">
      {LAYERS.map((y, i) => (
        <svg
          key={i}
          className={`wave-layer wave-layer--${i + 1}`}
          style={{ top: waveLayerTop(y) }}
          xmlns="http://www.w3.org/2000/svg"
          viewBox="-160 24 352 28"
          preserveAspectRatio="none"
        >
          <path d={WAVE_PATH} />
        </svg>
      ))}
    </div>
  );
}
