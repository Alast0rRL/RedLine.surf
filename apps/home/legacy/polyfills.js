(function () {
  'use strict';
  var doc = document;
  var win = window;

  if (!Element.prototype.replaceChildren) {
    Element.prototype.replaceChildren = function () {
      while (this.firstChild) this.removeChild(this.firstChild);
      for (var i = 0; i < arguments.length; i++) {
        var n = arguments[i];
        this.appendChild(typeof n === 'string' ? doc.createTextNode(n) : n);
      }
    };
  }

  if (!Element.prototype.toggleAttribute) {
    Element.prototype.toggleAttribute = function (name, force) {
      var on = force === undefined ? !this.hasAttribute(name) : !!force;
      if (on) this.setAttribute(name, '');
      else this.removeAttribute(name);
      return on;
    };
  }

  if (!Promise.prototype.finally) {
    Promise.prototype.finally = function (fn) {
      var P = this.constructor;
      return this.then(function (v) { return P.resolve(fn()).then(function () { return v; }); },
        function (e) { return P.resolve(fn()).then(function () { throw e; }); });
    };
  }

  if (!Object.fromEntries) {
    Object.fromEntries = function (entries) {
      var out = {};
      var it = entries[Symbol.iterator] ? entries[Symbol.iterator]() : null;
      var step;
      while (it && !(step = it.next()).done) out[step.value[0]] = step.value[1];
      return out;
    };
  }

  if (!win.Event) {
    win.Event = function (type, opts) {
      var e = doc.createEvent('Event');
      e.initEvent(type, !!(opts && opts.bubbles), !!(opts && opts.cancelable));
      return e;
    };
  }
  if (!win.CustomEvent) {
    win.CustomEvent = function (type, opts) {
      var e = doc.createEvent('CustomEvent');
      e.initCustomEvent(type, !!(opts && opts.bubbles), !!(opts && opts.cancelable), opts && opts.detail);
      return e;
    };
  }

  // Safari до 14: у MediaQueryList есть только addListener. Правим сам результат matchMedia:
  // правка MediaQueryList.prototype на iPad не сработала.
  if (win.matchMedia) {
    var nativeMM = win.matchMedia;
    win.matchMedia = function (query) {
      var m = nativeMM.call(win, query);
      if (!m.addEventListener) {
        m.addEventListener = function (type, fn) { if (type === 'change') m.addListener(fn); };
        m.removeEventListener = function (type, fn) { if (type === 'change') m.removeListener(fn); };
      }
      return m;
    };
  }

  function AbortError() {
    var e = new Error('The operation was aborted');
    e.name = 'AbortError';
    return e;
  }
  if (!win.AbortSignal) {
    function AbortSignalPoly() {
      this.aborted = false;
      this._listeners = [];
    }
    AbortSignalPoly.prototype.addEventListener = function (t, fn) {
      if (t === 'abort' && this._listeners.indexOf(fn) < 0) this._listeners.push(fn);
    };
    AbortSignalPoly.prototype.removeEventListener = function (t, fn) {
      var i = this._listeners.indexOf(fn);
      if (i >= 0) this._listeners.splice(i, 1);
    };
    AbortSignalPoly.prototype._abort = function () {
      if (this.aborted) return;
      this.aborted = true;
      for (var i = 0; i < this._listeners.length; i++) {
        try { this._listeners[i].call(this, { type: 'abort', target: this }); } catch (e) {}
      }
      this._listeners = [];
    };
    win.AbortSignal = AbortSignalPoly;
  }
  if (!AbortSignal.timeout) {
    AbortSignal.timeout = function (ms) {
      var c = new AbortController();
      setTimeout(function () { c.abort(); }, ms);
      return c.signal;
    };
  }
  if (!win.AbortController) {
    win.AbortController = function () {
      this.signal = new AbortSignal();
    };
    win.AbortController.prototype.abort = function () {
      if (this.signal._abort) this.signal._abort();
      else if (this.signal.dispatchEvent) {
        this.signal.aborted = true;
        this.signal.dispatchEvent({ type: 'abort' });
      }
    };
  }

  // iOS до 12: fetch по умолчанию НЕ отправляет куки (credentials: 'omit') — без них сервер
  // отвечает страницей входа (200, не JSON): «Ошибка 200», «не отвечает». Поэтому задаём 'same-origin'.
  if (win.fetch) {
    var nativeFetch = win.fetch;
    win.fetch = function (input, init) {
      var signal = init && init.signal;
      var opts = {};
      for (var k in init) if (k !== 'signal') opts[k] = init[k];
      if (!opts.credentials) opts.credentials = 'same-origin';
      if (!signal) return nativeFetch.call(win, input, opts);
      if (signal.aborted) return Promise.reject(AbortError());
      return new Promise(function (resolve, reject) {
        var done = false;
        var onAbort = function () { if (!done) { done = true; reject(AbortError()); } };
        if (signal.addEventListener) signal.addEventListener('abort', onAbort);
        nativeFetch.call(win, input, opts).then(function (r) {
          if (!done) { done = true; resolve(r); }
        }, function (e) { if (!done) { done = true; reject(e); } });
      });
    };
  }

  if (!win.ResizeObserver) {
    var roTargets = [];
    var roScheduled = false;
    function roFlush() {
      roScheduled = false;
      for (var i = 0; i < roTargets.length; i++) {
        var t = roTargets[i];
        var cs = getComputedStyle(t.el);
        var w = t.el.offsetWidth, h = t.el.offsetHeight;
        if (w !== t.w || h !== t.h || cs.display !== t.d) {
          t.w = w; t.h = h; t.d = cs.display;
          try { t.cb([{ target: t.el, contentRect: t.el.getBoundingClientRect() }], t.obs); } catch (e) {}
        }
      }
    }
    function roSchedule() {
      if (!roScheduled) { roScheduled = true; requestAnimationFrame(roFlush); }
    }
    win.ResizeObserver = function (cb) {
      this._cb = cb;
      this._targets = [];
      var obs = this;
      roTargets.push({ obs: obs, cb: cb, el: null, w: -1, h: -1, d: '' });
      this._rec = roTargets[roTargets.length - 1];
    };
    win.ResizeObserver.prototype.observe = function (el) {
      this._rec.el = el;
      this._rec.w = el.offsetWidth;
      this._rec.h = el.offsetHeight;
      this._rec.d = getComputedStyle(el).display;
      roSchedule();
    };
    win.ResizeObserver.prototype.unobserve = function () {};
    win.ResizeObserver.prototype.disconnect = function () {
      var i = roTargets.indexOf(this._rec);
      if (i >= 0) roTargets.splice(i, 1);
    };
    win.addEventListener('resize', roSchedule);
    var roMo = new MutationObserver(roSchedule);
    roMo.observe(doc.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style', 'hidden'] });
  }

  if (!win.IntersectionObserver) {
    win.IntersectionObserver = function (cb) {
      this._cb = cb;
      var obs = this;
      setTimeout(function () {
        try { cb([{ target: doc.body, isIntersecting: true, intersectionRatio: 1 }], obs); } catch (e) {}
      }, 0);
    };
    win.IntersectionObserver.prototype.observe = function () {};
    win.IntersectionObserver.prototype.unobserve = function () {};
    win.IntersectionObserver.prototype.disconnect = function () {};
  }

  if (!Element.prototype.animate) {
    Element.prototype.animate = function () {
      return { finished: Promise.resolve(), cancel: function () {}, play: function () {}, pause: function () {} };
    };
  }

  var dProto = win.HTMLDialogElement ? win.HTMLDialogElement.prototype : HTMLElement.prototype;
  if (!dProto.showModal) {
    if (!Object.getOwnPropertyDescriptor(dProto, 'open')) {
      Object.defineProperty(dProto, 'open', {
        get: function () { return this.hasAttribute('open'); },
        set: function (v) { if (v) this.setAttribute('open', ''); else this.removeAttribute('open'); }
      });
    }
    var activeDialog = null;
    dProto.showModal = function () {
      if (activeDialog && activeDialog !== this) activeDialog.close();
      activeDialog = this;
      this.setAttribute('open', '');
      this.removeAttribute('data-closing');
      var bd = doc.createElement('div');
      bd.className = '__lg-backdrop';
      doc.body.appendChild(bd);
      this.__lgBackdrop = bd;
      var self = this;
      function onKey(e) {
        if (e.key === 'Escape') {
          e.preventDefault();
          var c = doc.createEvent('Event');
          c.initEvent('cancel', true, true);
          if (self.dispatchEvent(c) && !c.defaultPrevented) self.close();
        }
      }
      this.__lgEsc = onKey;
      doc.addEventListener('keydown', onKey, true);
      if (this.querySelector('button, input, select')) this.querySelector('button, input, select').focus();
    };
    dProto.close = function (value) {
      if (!this.hasAttribute('open')) return;
      this.removeAttribute('open');
      if (value !== undefined) this.returnValue = String(value);
      if (this.__lgBackdrop && this.__lgBackdrop.parentNode) this.__lgBackdrop.parentNode.removeChild(this.__lgBackdrop);
      this.__lgBackdrop = null;
      if (activeDialog === this) activeDialog = null;
      if (this.__lgEsc) { doc.removeEventListener('keydown', this.__lgEsc, true); this.__lgEsc = null; }
      var e = doc.createEvent('Event');
      e.initEvent('close', false, false);
      this.dispatchEvent(e);
    };
  }

  if (!win.PointerEvent) {
    win.PointerEvent = function (type, opts) {
      var e = doc.createEvent('Event');
      e.initEvent(type, !!(opts && opts.bubbles), !!(opts && opts.cancelable));
      if (opts) for (var k in opts) e[k] = opts[k];
      return e;
    };
    function dispatchPointer(target, type, x, y, ptype, id, button, bubbles) {
      if (!target || !target.dispatchEvent) return;
      var e = doc.createEvent('Event');
      e.initEvent(type, !!bubbles, false);
      e.pointerType = ptype;
      e.pointerId = id;
      e.button = button || 0;
      e.buttons = ptype === 'mouse' ? 1 : 1;
      e.clientX = x || 0;
      e.clientY = y || 0;
      target.dispatchEvent(e);
    }
    doc.addEventListener('mousedown', function (e) {
      dispatchPointer(e.target, 'pointerdown', e.clientX, e.clientY, 'mouse', 1, e.button, true);
    }, true);
    doc.addEventListener('mousemove', function (e) {
      dispatchPointer(e.target, 'pointermove', e.clientX, e.clientY, 'mouse', 1, e.button, true);
    }, true);
    doc.addEventListener('mouseup', function (e) {
      dispatchPointer(e.target, 'pointerup', e.clientX, e.clientY, 'mouse', 1, e.button, true);
    }, true);
    doc.addEventListener('mouseover', function (e) {
      if (e.relatedTarget && (e.target === e.relatedTarget || (e.relatedTarget.contains && e.relatedTarget.contains(e.target)))) return;
      dispatchPointer(e.target, 'pointerenter', e.clientX, e.clientY, 'mouse', 1, 0, false);
    }, true);
    doc.addEventListener('mouseout', function (e) {
      if (e.relatedTarget && (e.target === e.relatedTarget || (e.target.contains && e.target.contains(e.relatedTarget)))) return;
      dispatchPointer(e.target, 'pointerleave', e.clientX, e.clientY, 'mouse', 1, 0, false);
    }, true);
    doc.addEventListener('touchstart', function (e) {
      var t = e.changedTouches[0];
      if (t) dispatchPointer(e.target, 'pointerdown', t.clientX, t.clientY, 'touch', t.identifier, 0, true);
    }, true);
    doc.addEventListener('touchmove', function (e) {
      var t = e.changedTouches[0];
      if (t) dispatchPointer(e.target, 'pointermove', t.clientX, t.clientY, 'touch', t.identifier, 0, true);
    }, true);
    doc.addEventListener('touchend', function (e) {
      var t = e.changedTouches[0];
      if (t) dispatchPointer(e.target, 'pointerup', t.clientX, t.clientY, 'touch', t.identifier, 0, true);
    }, true);
    doc.addEventListener('touchcancel', function (e) {
      var t = e.changedTouches[0];
      if (t) dispatchPointer(e.target, 'pointercancel', t.clientX, t.clientY, 'touch', t.identifier, 0, true);
    }, true);
  }

  doc.addEventListener('DOMContentLoaded', function () {
    var logo = doc.getElementById('redline-logo');
    if (logo) logo.addEventListener('click', function () {
      if (logo.getAttribute('aria-expanded') !== 'true') {
        var e = doc.createEvent('Event');
        e.initEvent('keydown', true, true);
        e.key = 'ArrowDown';
        logo.dispatchEvent(e);
      }
    });
  });

  var hasRules = win.__LG_HAS || [];
  var marginStore = '__lgMargin';

  function restoreMargins(k) {
    var s = k[marginStore];
    if (!s) return;
    k.style.marginTop = s[0];
    k.style.marginRight = s[1];
    k.style.marginBottom = s[2];
    k.style.marginLeft = s[3];
    delete k[marginStore];
  }
  function setMargins(k, mt, mr, mb, ml) {
    if (!k[marginStore]) {
      k[marginStore] = [k.style.marginTop, k.style.marginRight, k.style.marginBottom, k.style.marginLeft];
    }
    if (mt) k.style.marginTop = mt;
    if (mr) k.style.marginRight = mr;
    if (mb) k.style.marginBottom = mb;
    if (ml) k.style.marginLeft = ml;
  }

  var probeBox = null, pxCache = {};
  function toPx(cs, value) {
    var v = String(value).replace(/^\s+|\s+$/g, ''), n = 0, m;
    while ((m = /var\(\s*(--[\w-]+)\s*(?:,\s*([^()]*))?\)/.exec(v)) && n++ < 10) {
      var got = cs.getPropertyValue(m[1]).replace(/^\s+|\s+$/g, '') || m[2] || '0px';
      v = v.slice(0, m.index) + got + v.slice(m.index + m[0].length);
    }
    if (!v || v === '0px' || v === '0') return 0;
    if (/^-?[\d.]+px$/.test(v)) return parseFloat(v);
    if (pxCache[v] !== undefined) return pxCache[v];
    if (!doc.body) return 0;
    if (!probeBox) {
      probeBox = doc.createElement('div');
      probeBox.style.cssText = 'position:absolute;left:-9999px;top:0;height:0;visibility:hidden';
    }
    if (!probeBox.parentNode) doc.body.appendChild(probeBox);
    probeBox.style.width = '0px';
    probeBox.style.width = v;
    return (pxCache[v] = probeBox.offsetWidth);
  }

  // Safari до 11 не умеет flex и grid на самой кнопке: переносим раскладку на вложенный span
  var buttonFlexBroken = null;
  function detectButtonFlex() {
    if (win.__LG_WRAP) return true;
    var b = doc.createElement('button');
    b.style.cssText = 'display:-webkit-flex;display:flex;position:absolute;left:-9999px;top:0;width:100px';
    b.innerHTML = '<div style="width:10px;height:10px"></div><div style="width:10px;height:10px"></div>';
    doc.body.appendChild(b);
    var broken = b.firstChild.offsetTop !== b.lastChild.offsetTop;
    doc.body.removeChild(b);
    return broken;
  }
  var COPY = ['flex-direction', 'align-items', 'justify-content', 'flex-wrap', 'align-content',
    'grid-template-columns', 'grid-template-rows', 'grid-column-gap', 'grid-row-gap', '--lg-r', '--lg-c'];
  function wrapButtons() {
    if (!doc.body) return;
    if (buttonFlexBroken === null) buttonFlexBroken = detectButtonFlex();
    if (!buttonFlexBroken) return;
    var list = doc.querySelectorAll('button');
    for (var i = 0; i < list.length; i++) {
      var b = list[i];
      var first = b.firstElementChild;
      if (first && first.className === '__lg-btn') continue;
      if (!b.firstChild) continue;
      var cs = getComputedStyle(b);
      var d = cs.display || '';
      var grid = d.indexOf('grid') !== -1;
      if (!grid && d.indexOf('flex') === -1) continue;
      if (b.children.length + (b.textContent.replace(/\s/g, '') ? 1 : 0) < 2) continue;
      var span = doc.createElement('span');
      span.className = '__lg-btn';
      span.style.display = grid ? 'grid' : '-webkit-flex';
      for (var c = 0; c < COPY.length; c++) {
        var val = cs.getPropertyValue(COPY[c]) || cs.getPropertyValue('-webkit-' + COPY[c]);
        if (val) span.style.setProperty(COPY[c], val);
      }
      span.style.width = '100%';
      while (b.firstChild) span.appendChild(b.firstChild);
      b.appendChild(span);
    }
  }

  function applyFlexGaps() {
    var all = doc.querySelectorAll('*');
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      var cs = getComputedStyle(el);
      var disp = cs.display || '';
      var r = toPx(cs, cs.getPropertyValue('--lg-r'));
      var c = toPx(cs, cs.getPropertyValue('--lg-c'));
      var kids = [];
      if (disp.indexOf('flex') !== -1 && (r > 0 || c > 0)) {
        for (var j = 0; j < el.children.length; j++) {
          var k = el.children[j];
          if (k.hasAttribute && k.hasAttribute('hidden')) continue;
          if ((getComputedStyle(k).display || '').indexOf('none') !== -1) continue;
          kids.push(k);
        }
      }
      for (var p = 0; p < el.children.length; p++) {
        var child = el.children[p];
        var st = child[marginStore];
        if (st && kids.indexOf(child) < 0) restoreMargins(child);
      }
      if (!kids.length) continue;
      var dir = cs.webkitFlexDirection || cs.flexDirection || 'row';
      var wrap = cs.webkitFlexWrap || cs.flexWrap || 'nowrap';
      var groups = [];
      for (var n = 0; n < kids.length; n++) {
        var kid = kids[n];
        var pos = dir.indexOf('column') === 0 ? kid.offsetTop : kid.offsetLeft;
        var grp = null;
        for (var g = 0; g < groups.length; g++) {
          if (Math.abs(groups[g].pos - pos) <= 2) { grp = groups[g]; break; }
        }
        if (!grp) { grp = { pos: pos, items: [] }; groups.push(grp); }
        grp.items.push(kid);
      }
      var isColumn = dir.indexOf('column') === 0;
      for (var gi = 0; gi < groups.length; gi++) {
        var grpItems = groups[gi].items;
        var lastGroup = gi === groups.length - 1;
        for (var ki = 0; ki < grpItems.length; ki++) {
          var item = grpItems[ki];
          var mt = '', mr = '', mb = '', ml = '';
          if (!isColumn) {
            if (ki < grpItems.length - 1) mr = c + 'px';
            if (!lastGroup) mb = r + 'px';
          } else {
            if (ki < grpItems.length - 1) mb = r + 'px';
            if (!lastGroup && wrap.indexOf('wrap') !== -1) mr = c + 'px';
          }
          setMargins(item, mt, mr, mb, ml);
        }
      }
    }
  }

  function matchHas(el, cond) {
    cond = cond.replace(/^\s+|\s+$/g, '');
    var m = /^([>+~])\s*([\s\S]*)$/.exec(cond);
    if (m) {
      var combo = m[1], rest = m[2], i, nodes;
      if (combo === '>') {
        nodes = el.children;
        for (i = 0; i < nodes.length; i++) if (nodes[i].matches && nodes[i].matches(rest)) return true;
        return false;
      }
      var sib = combo === '+' ? el.nextElementSibling : el.nextSibling;
      while (sib) {
        if (sib.nodeType === 1) {
          if (sib.matches && sib.matches(rest)) return true;
          if (combo === '+') break;
        }
        sib = sib.nextSibling;
      }
      return false;
    }
    return !!el.querySelector(cond);
  }

  function applyHas() {
    for (var i = 0; i < hasRules.length; i++) {
      var rule = hasRules[i];
      var nodes;
      try { nodes = doc.querySelectorAll(rule.base); } catch (e) { continue; }
      for (var j = 0; j < nodes.length; j++) {
        var ok = matchHas(nodes[j], rule.cond);
        if (rule.neg) ok = !ok;
        if (ok) nodes[j].classList.add(rule.cls);
        else nodes[j].classList.remove(rule.cls);
      }
    }
  }

  var scheduled = false;
  function schedule() {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(function () {
      scheduled = false;
      try { wrapButtons(); } catch (e) {}
      try { applyFlexGaps(); } catch (e) {}
      try { applyHas(); } catch (e) {}
    });
  }
  var mo = new MutationObserver(schedule);
  mo.observe(doc.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style', 'hidden', 'open', 'data-state'] });
  win.addEventListener('resize', schedule);
  win.addEventListener('load', schedule);
  doc.addEventListener('DOMContentLoaded', schedule);
  schedule();
  setTimeout(schedule, 300);
  setTimeout(schedule, 1500);

  var probe = doc.createElement('video');
  if (!win.Hls && probe.canPlayType && probe.canPlayType('application/vnd.apple.mpegurl') && !win.MediaSource) {
    win.Hls = { isSupported: function () { return false; } };
  }
})();
