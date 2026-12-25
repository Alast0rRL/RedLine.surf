/**
 * Меню сервисов Redline с логотипа.
 * Наведение мыши (~350 мс), удержание кнопки/долгое нажатие (~450 мс), клавиатура.
 * Подключение: const detach = attachServiceMenu(anchor, { items: [...], header });
 * header — шапка сайта: меню выезжает из её нижней границы и берёт её фон.
 * item.logo — логотип сервиса как на его сайте: [{ text, accent }] (accent — красная часть).
 */
const HOVER_OPEN = 350;
const HOLD_OPEN = 450;
const LEAVE_CLOSE = 250;
const MOVE_CANCEL = 10;

let active = null;

export function attachServiceMenu(anchor, { items = [], header = null } = {}) {
  let detached = false;
  let opened = false;
  let overAnchor = false;
  let overMenu = false;
  let openTimer = 0;
  let closeTimer = 0;
  let suppressTimer = 0;
  let suppressClick = false;
  let clickCapture = false;
  let blockingTouch = false;
  let gesture = null;

  const saved = {
    haspopup: anchor.getAttribute('aria-haspopup'),
    expanded: anchor.getAttribute('aria-expanded'),
    tabindex: anchor.getAttribute('tabindex'),
    userSelect: anchor.style.userSelect,
    webkitUserSelect: anchor.style.webkitUserSelect,
    webkitTouchCallout: anchor.style.webkitTouchCallout,
    touchAction: anchor.style.touchAction,
  };
  anchor.setAttribute('aria-haspopup', 'menu');
  anchor.setAttribute('aria-expanded', 'false');
  if (anchor.tabIndex < 0) anchor.tabIndex = 0;
  anchor.style.userSelect = 'none';
  anchor.style.webkitUserSelect = 'none';
  anchor.style.webkitTouchCallout = 'none';
  anchor.style.touchAction = 'manipulation';

  const menu = document.createElement('div');
  menu.className = 'rl-svcmenu';
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', 'Сервисы Redline');
  menu.dataset.state = 'closed';
  if (header) menu.classList.add('rl-svcmenu--header');

  const menuItems = items.map((item) => {
    const isLink = typeof item.href === 'string' && item.href.length > 0;
    const el = document.createElement(isLink ? 'a' : 'button');
    el.className = 'rl-svcmenu__item';
    if (item.separated) el.classList.add('rl-svcmenu__item--separated');
    el.setAttribute('role', 'menuitem');
    el.tabIndex = -1;
    if (isLink) {
      el.href = item.href;
      if (new URL(item.href, location.href).origin !== location.origin) {
        el.target = '_blank';
        el.rel = 'noopener';
      }
    } else {
      el.type = 'button';
    }

    const label = document.createElement('span');
    if (Array.isArray(item.logo) && item.logo.length) {
      label.className = 'rl-svcmenu__logo';
      label.setAttribute('aria-label', item.label || item.logo.map((p) => p.text).join(''));
      for (const part of item.logo) {
        const span = document.createElement('span');
        if (part.accent) span.className = 'rl-svcmenu__accent';
        span.textContent = part.text;
        label.append(span);
      }
    } else {
      label.className = 'rl-svcmenu__label';
      label.textContent = item.label;
    }
    el.append(label);
    if (item.hint) {
      const hint = document.createElement('span');
      hint.className = 'rl-svcmenu__hint';
      hint.textContent = item.hint;
      el.append(hint);
    }
    if (item.current) {
      el.classList.add('rl-svcmenu__item--current');
      el.setAttribute('aria-current', 'page');
      const mark = document.createElement('span');
      mark.className = 'rl-svcmenu__mark';
      mark.setAttribute('aria-hidden', 'true');
      el.append(mark);
    }
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      dismiss();
      if (item.onSelect) {
        e.preventDefault();
        item.onSelect();
      }
    });
    menu.append(el);
    return el;
  });

  function cancelGesture() {
    if (gesture) {
      clearTimeout(gesture.timer);
      gesture = null;
    }
  }

  function clearTimers() {
    clearTimeout(openTimer);
    clearTimeout(closeTimer);
    cancelGesture();
  }

  // Цвет шапки без прозрачности: меню не просвечивает.
  function opaque(color) {
    const m = /rgba?\(([^)]+)\)/.exec(color || '');
    if (!m) return '';
    const p = m[1].split(/[\s,/]+/).filter(Boolean).slice(0, 3);
    return `rgb(${p.join(', ')})`;
  }

  function positionUnderHeader() {
    const r = anchor.getBoundingClientRect();
    const h = header.getBoundingClientRect();
    const cs = getComputedStyle(header);
    const vw = document.documentElement.clientWidth;
    const w = menu.offsetWidth;
    // Логотипы в меню — того же размера, что логотип шапки (на телефоне он меньше).
    const logo = getComputedStyle(anchor);
    menu.style.setProperty('--rl-svcmenu-logo-size', logo.fontSize);
    menu.style.setProperty('--rl-svcmenu-logo-lh', logo.lineHeight);
    // Текст логотипов в меню стоит ровно под логотипом шапки.
    menu.style.left = '0px';
    const text = menu.querySelector('.rl-svcmenu__logo, .rl-svcmenu__label');
    const offset = text ? text.getBoundingClientRect().left - menu.getBoundingClientRect().left : 0;
    const left = Math.max(0, Math.min(r.left - offset, vw - w));
    menu.style.left = `${left}px`;
    // Нижняя граница меню в закрытом виде лежит ровно на линии шапки и при открытии уезжает вниз.
    const line = parseFloat(cs.borderBottomWidth) || 0;
    menu.style.top = `${Math.round(h.bottom - line)}px`;
    menu.style.setProperty('--rl-svcmenu-bg', opaque(cs.backgroundColor));
    // Высота открытого меню: меряем без анимации, затем возвращаем прежнее состояние.
    const state = menu.dataset.state;
    menu.style.transition = 'none';
    menu.dataset.state = 'open';
    menu.style.height = 'auto';
    // Шаг между логотипами: от логотипа шапки до первого пункта столько же, сколько между пунктами.
    // Если шапка высокая (на телефоне под логотипом ещё ряд кнопок), шаг не раздуваем.
    menu.style.gap = '';
    const logos = menu.querySelectorAll('.rl-svcmenu__logo');
    if (logos.length > 1) {
      const a = anchor.getBoundingClientRect();
      const r0 = logos[0].getBoundingClientRect();
      const r1 = logos[1].getBoundingClientRect();
      const toFirst = r0.top - a.bottom;
      const between = r1.top - r0.bottom;
      const gap = (parseFloat(getComputedStyle(menu).rowGap) || 0) + toFirst - between;
      if (gap >= 0 && gap <= 40) menu.style.gap = `${gap}px`;
    }
    const full = menu.offsetHeight;
    menu.style.height = '';
    menu.dataset.state = state;
    void menu.offsetHeight;
    menu.style.transition = '';
    menu.style.setProperty('--rl-svcmenu-h', `${full}px`);
    menu.style.setProperty('--rl-svcmenu-border', cs.borderBottomColor);
  }

  function position() {
    if (header) {
      positionUnderHeader();
      return;
    }
    const r = anchor.getBoundingClientRect();
    const vw = document.documentElement.clientWidth;
    const vh = document.documentElement.clientHeight;
    const w = menu.offsetWidth;
    const h = menu.offsetHeight;
    const pad = 8;
    const gap = 6;
    const left = Math.max(pad, Math.min(r.left, vw - w - pad));
    let top = r.bottom + gap;
    if (top + h > vh - pad) {
      const above = r.top - h - gap;
      top = above >= pad ? above : Math.max(pad, vh - h - pad);
    }
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;
  }

  function open() {
    if (detached || opened) return;
    clearTimers();
    if (active && active !== api) active.close();
    active = api;
    opened = true;
    if (header) position();
    menu.dataset.state = 'open';
    anchor.setAttribute('aria-expanded', 'true');
    if (!header) position();
  }

  function close(restoreFocus = false) {
    if (detached) return;
    clearTimers();
    if (opened && active === api) active = null;
    const wasOpen = opened;
    opened = false;
    overMenu = false;
    menu.dataset.state = 'closed';
    anchor.setAttribute('aria-expanded', 'false');
    if (wasOpen && restoreFocus) anchor.focus({ preventScroll: true });
  }

  const dismiss = () => close();

  function scheduleClose() {
    clearTimeout(closeTimer);
    if (!opened) return;
    closeTimer = setTimeout(() => {
      if (!overAnchor && !overMenu) dismiss();
    }, LEAVE_CLOSE);
  }

  function unarmClick() {
    clearTimeout(suppressTimer);
    suppressClick = false;
    if (clickCapture) {
      window.removeEventListener('click', onWindowClick, true);
      clickCapture = false;
    }
  }

  function armClick() {
    suppressClick = true;
    clearTimeout(suppressTimer);
    suppressTimer = setTimeout(unarmClick, 1500);
    if (!clickCapture) {
      window.addEventListener('click', onWindowClick, true);
      clickCapture = true;
    }
  }

  function onWindowClick(e) {
    if (!suppressClick) {
      unarmClick();
      return;
    }
    if (e.target === anchor || anchor.contains(e.target)) {
      e.preventDefault();
      e.stopPropagation();
      unarmClick();
    }
  }

  function onBlockedTouch(e) {
    e.stopPropagation();
  }

  function unblockTouch() {
    if (!blockingTouch) return;
    blockingTouch = false;
    window.removeEventListener('touchmove', onBlockedTouch, true);
    window.removeEventListener('touchend', unblockTouch, true);
    window.removeEventListener('touchcancel', unblockTouch, true);
  }

  function blockTouch() {
    if (blockingTouch) return;
    blockingTouch = true;
    window.addEventListener('touchmove', onBlockedTouch, { capture: true, passive: false });
    window.addEventListener('touchend', unblockTouch, { capture: true, passive: true });
    window.addEventListener('touchcancel', unblockTouch, { capture: true, passive: true });
  }

  const onAnchorEnter = (e) => {
    overAnchor = true;
    clearTimeout(closeTimer);
    if (e.pointerType === 'mouse') {
      clearTimeout(openTimer);
      if (!opened && !gesture) openTimer = setTimeout(open, HOVER_OPEN);
    }
  };
  const onAnchorLeave = (e) => {
    overAnchor = false;
    if (e.pointerType === 'mouse') {
      clearTimeout(openTimer);
      scheduleClose();
    }
  };
  const onAnchorDown = (e) => {
    cancelGesture();
    clearTimeout(openTimer);
    clearTimeout(closeTimer);
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const hold = {
      pointerId: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      touch: e.pointerType !== 'mouse',
      timer: 0,
    };
    hold.timer = setTimeout(() => {
      gesture = null;
      armClick();
      if (hold.touch) blockTouch();
      open();
    }, HOLD_OPEN);
    gesture = hold;
  };
  const onAnchorMove = (e) => {
    const g = gesture;
    if (g && g.pointerId === e.pointerId && Math.hypot(e.clientX - g.x, e.clientY - g.y) > MOVE_CANCEL) {
      cancelGesture();
    }
    if (e.pointerType === 'mouse' && !gesture && !opened && overAnchor) {
      clearTimeout(openTimer);
      openTimer = setTimeout(open, HOVER_OPEN);
    }
  };
  const onAnchorUp = (e) => {
    if (gesture && gesture.pointerId === e.pointerId) cancelGesture();
  };
  const onAnchorContext = (e) => e.preventDefault();
  const onAnchorKey = (e) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    e.stopPropagation();
    open();
    const idx = e.key === 'ArrowDown' ? 0 : menuItems.length - 1;
    menuItems[idx]?.focus();
  };

  const onMenuEnter = () => {
    overMenu = true;
    clearTimeout(closeTimer);
  };
  const onMenuLeave = (e) => {
    overMenu = false;
    if (e.pointerType === 'mouse') scheduleClose();
  };
  const stopBubble = (e) => e.stopPropagation();
  const onMenuKey = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close(true);
      return;
    }
    if (e.key === 'Tab') {
      dismiss();
      return;
    }
    const idx = menuItems.indexOf(document.activeElement);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopPropagation();
      const dir = e.key === 'ArrowDown' ? 1 : -1;
      const next = idx < 0 ? (dir > 0 ? 0 : menuItems.length - 1) : (idx + dir + menuItems.length) % menuItems.length;
      menuItems[next]?.focus();
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      e.stopPropagation();
      menuItems[e.key === 'Home' ? 0 : menuItems.length - 1]?.focus();
    }
  };

  const onDocPointerDown = (e) => {
    if (!menu.contains(e.target) && !anchor.contains(e.target)) dismiss();
  };
  const onWindowKey = (e) => {
    if (e.key === 'Escape' && opened) {
      e.stopPropagation();
      close(true);
    }
  };

  const menuEvents = ['pointerdown', 'pointerup', 'click', 'touchstart', 'touchmove', 'touchend', 'contextmenu'];
  anchor.addEventListener('pointerenter', onAnchorEnter);
  anchor.addEventListener('pointerleave', onAnchorLeave);
  anchor.addEventListener('pointerdown', onAnchorDown);
  anchor.addEventListener('pointermove', onAnchorMove);
  anchor.addEventListener('pointerup', onAnchorUp);
  anchor.addEventListener('pointercancel', onAnchorUp);
  anchor.addEventListener('contextmenu', onAnchorContext);
  anchor.addEventListener('keydown', onAnchorKey);
  menu.addEventListener('pointerenter', onMenuEnter);
  menu.addEventListener('pointerleave', onMenuLeave);
  menu.addEventListener('keydown', onMenuKey);
  menuEvents.forEach((type) => menu.addEventListener(type, stopBubble));
  document.addEventListener('pointerdown', onDocPointerDown, true);
  window.addEventListener('keydown', onWindowKey, true);
  window.addEventListener('scroll', dismiss, { capture: true, passive: true });
  window.addEventListener('resize', dismiss);
  window.addEventListener('hashchange', dismiss);
  document.body.append(menu);

  const api = {
    close() {
      close();
    },
    detach() {
      if (detached) return;
      close();
      unblockTouch();
      unarmClick();
      anchor.removeEventListener('pointerenter', onAnchorEnter);
      anchor.removeEventListener('pointerleave', onAnchorLeave);
      anchor.removeEventListener('pointerdown', onAnchorDown);
      anchor.removeEventListener('pointermove', onAnchorMove);
      anchor.removeEventListener('pointerup', onAnchorUp);
      anchor.removeEventListener('pointercancel', onAnchorUp);
      anchor.removeEventListener('contextmenu', onAnchorContext);
      anchor.removeEventListener('keydown', onAnchorKey);
      menu.removeEventListener('pointerenter', onMenuEnter);
      menu.removeEventListener('pointerleave', onMenuLeave);
      menu.removeEventListener('keydown', onMenuKey);
      menuEvents.forEach((type) => menu.removeEventListener(type, stopBubble));
      document.removeEventListener('pointerdown', onDocPointerDown, true);
      window.removeEventListener('keydown', onWindowKey, true);
      window.removeEventListener('scroll', dismiss, true);
      window.removeEventListener('resize', dismiss);
      window.removeEventListener('hashchange', dismiss);
      menu.remove();
      for (const [attr, value] of [
        ['aria-haspopup', saved.haspopup],
        ['aria-expanded', saved.expanded],
        ['tabindex', saved.tabindex],
      ]) {
        if (value === null) anchor.removeAttribute(attr);
        else anchor.setAttribute(attr, value);
      }
      anchor.style.userSelect = saved.userSelect;
      anchor.style.webkitUserSelect = saved.webkitUserSelect;
      anchor.style.webkitTouchCallout = saved.webkitTouchCallout;
      anchor.style.touchAction = saved.touchAction;
    },
  };
  return api.detach;
}
