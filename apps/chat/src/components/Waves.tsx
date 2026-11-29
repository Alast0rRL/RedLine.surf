const WAVE_PATH = 'M-160 44c30 0 58-18 88-18s 58 18 88 18 58-18 88-18 58 18 88 18 v44h-352z';
const LAYERS = [0, 3, 5, 7];

/**
 * Четыре слоя волны как на сайте. Каждый слой — свой маленький SVG, который двигает видеокарта
 * (transform у HTML-элемента), а не перерисовка SVG в каждом кадре: на телефоне это и давало рывки.
 */
export function Waves({ subtle = false, className = '' }: { subtle?: boolean; className?: string }) {
  return (
    <div className={`waves${subtle ? ' waves--subtle' : ''}${className ? ` ${className}` : ''}`} aria-hidden="true">
      {LAYERS.map((y, i) => (
        <svg
          key={i}
          className={`wave-layer wave-layer--${i + 1}`}
          style={{ top: `${((y / 28) * 100).toFixed(3)}%` }}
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

/** Два размытых красных пятна: под экранами входа и под всей оболочкой чата. */
export function Blobs({ className = '' }: { className?: string }) {
  return (
    <div className={`rl-blobs${className ? ` ${className}` : ''}`} aria-hidden="true">
      <span className="blob" />
      <span className="blob" />
    </div>
  );
}
