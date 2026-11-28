/** Красный свет за курсором: rAF крутится, только пока точка догоняет мышь. */
export function startGlow(): void {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  if (!matchMedia('(hover: hover) and (pointer: fine)').matches) return;
  if (document.getElementById('chat-glow-overlay')) return;

  const overlay = document.createElement('div');
  overlay.id = 'chat-glow-overlay';
  const dot = document.createElement('div');
  dot.className = 'chat-glow-dot';
  const bright = document.createElement('div');
  bright.className = 'chat-glow-dot__bright';
  dot.appendChild(bright);
  overlay.appendChild(dot);
  document.body.appendChild(overlay);
  document.body.classList.add('chat-glow-hidden');

  const interactive = 'a, button, summary, [data-copy], [role="menuitem"]';
  let mx = 0;
  let my = 0;
  let cx = 0;
  let cy = 0;
  let scale = 1;
  let targetScale = 1;
  let running = false;
  let started = false;

  const render = () => {
    dot.style.transform = `translate3d(${cx}px, ${cy}px, 0) scale(${scale})`;
  };
  const tick = () => {
    cx += (mx - cx) * 0.1;
    cy += (my - cy) * 0.1;
    scale += (targetScale - scale) * 0.1;
    const moving = Math.abs(mx - cx) + Math.abs(my - cy) > 0.5;
    const scaling = Math.abs(targetScale - scale) > 0.003;
    if (!moving && !scaling) {
      cx = mx;
      cy = my;
      scale = targetScale;
      render();
      running = false;
      return;
    }
    render();
    requestAnimationFrame(tick);
  };
  const kick = () => {
    if (running) return;
    running = true;
    requestAnimationFrame(tick);
  };
  const show = () => document.body.classList.remove('chat-glow-hidden');
  const hide = () => document.body.classList.add('chat-glow-hidden');

  document.addEventListener('pointermove', (e) => {
    if (e.pointerType !== 'mouse') return;
    if (!started) {
      mx = cx = e.clientX;
      my = cy = e.clientY;
      started = true;
      render();
    } else {
      mx = e.clientX;
      my = e.clientY;
    }
    show();
    const over = e.target instanceof Element && !!e.target.closest(interactive);
    document.body.classList.toggle('chat-glow-hovering', over);
    targetScale = over ? 1.25 : 1;
    kick();
  }, { passive: true });

  document.documentElement.addEventListener('pointerleave', hide);
  document.documentElement.addEventListener('pointerenter', () => { if (started) show(); });
  window.addEventListener('blur', hide);
  window.addEventListener('focus', () => { if (started) show(); });
}
