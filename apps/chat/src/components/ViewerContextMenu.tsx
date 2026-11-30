import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Icon, type IconName } from './ui';

export interface ViewerMenuItem {
  label: string;
  icon: IconName;
  onSelect: () => void;
}

/**
 * Меню по правой кнопке в просмотре фото: вместо системного (оно открывало бы меню
 * прозрачного слоя, а не картинки). Закрывается кликом мимо, Esc, прокруткой колесом.
 */
export function ViewerContextMenu({ x, y, items, onClose }: { x: number; y: number; items: ViewerMenuItem[]; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });

  // не даём меню вылезти за край экрана
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const { width, height } = el.getBoundingClientRect();
    setPos({
      left: Math.max(8, Math.min(x, window.innerWidth - width - 8)),
      top: Math.max(8, Math.min(y, window.innerHeight - height - 8)),
    });
    el.querySelector<HTMLElement>('button')?.focus({ preventScroll: true });
  }, [x, y]);

  useEffect(() => {
    // Esc закрывает меню, а не весь просмотр: перехватываем раньше обработчика просмотрщика
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('wheel', onClose, { passive: true });
    window.addEventListener('resize', onClose);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('wheel', onClose);
      window.removeEventListener('resize', onClose);
    };
  }, [onClose]);

  return (
    <>
      <div
        className="mviewer__ctx-backdrop"
        onPointerDown={(e) => {
          e.stopPropagation();
          onClose();
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          onClose();
        }}
      />
      <div ref={ref} className="mviewer__ctx" role="menu" style={{ left: pos.left, top: pos.top }} onPointerDown={(e) => e.stopPropagation()}>
        {items.map((item) => (
          <button
            key={item.label}
            type="button"
            role="menuitem"
            className="mviewer__ctx-item"
            onClick={() => {
              onClose();
              item.onSelect();
            }}
          >
            <Icon name={item.icon} size={18} />
            {item.label}
          </button>
        ))}
      </div>
    </>
  );
}
