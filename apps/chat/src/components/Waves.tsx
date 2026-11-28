import { useId } from 'react';

/** Четыре слоя волны как на сайте; id уникален для каждого экземпляра. */
export function Waves({ subtle = false, className = '' }: { subtle?: boolean; className?: string }) {
  const raw = useId();
  const id = `rl-wave-${raw.replace(/[^a-zA-Z0-9_-]/g, '')}`;
  return (
    <svg
      className={`waves${subtle ? ' waves--subtle' : ''}${className ? ` ${className}` : ''}`}
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 24 150 28"
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      <defs>
        <path id={id} d="M-160 44c30 0 58-18 88-18s 58 18 88 18 58-18 88-18 58 18 88 18 v44h-352z" />
      </defs>
      <g className="parallax">
        <use href={`#${id}`} x="48" y="0" className="wave-layer wave-layer--1" />
        <use href={`#${id}`} x="48" y="3" className="wave-layer wave-layer--2" />
        <use href={`#${id}`} x="48" y="5" className="wave-layer wave-layer--3" />
        <use href={`#${id}`} x="48" y="7" className="wave-layer wave-layer--4" />
      </g>
    </svg>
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
