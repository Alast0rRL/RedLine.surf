// Лёгкий Home для старого iPad (iOS 10.3): только ES5, без flex/grid на кнопках, без анимаций.
(function () {
  'use strict';

  window.onerror = function (msg, src, line) {
    try {
      var x = new XMLHttpRequest();
      x.open('POST', '/api/client-error', true);
      x.send(String(msg) + ' @' + (src || '') + ':' + line);
    } catch (e) {}
  };

  var AUTH_URL = 'https://home.redline.surf/auth/?rd=' + encodeURIComponent(location.href);
  var cameraBusy = false;
  var videoWantedId = '';
  var videoOk = false;
  var videoStartedAt = 0;
  var cameraListSig = '';
  var archiveHours = 0;
  var archiveFrom = 0;
  var smartData = null;
  var smartSig = '';
  var smartBusyUntil = 0;

  function byId(id) { return document.getElementById(id); }

  function goAuth() {
    location.replace(AUTH_URL);
  }

  function isAuthRedirect(res) {
    if (!res) return false;
    if (res.status === 401) return true;
    var url = res.responseURL || '';
    if (url.indexOf('/auth/') !== -1 && url.indexOf('/api/') === -1) return true;
    // fallback: XHR followed redirect to auth page (responseURL may be unavailable)
    if (res.status === 200 && res.data === null && typeof res._text === 'string') {
      if (res._text.indexOf('Redline ID') !== -1 || res._text.indexOf('/auth/api/login') !== -1) return true;
    }
    return false;
  }

  function requestJson(method, url, body, headers) {
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      xhr.open(method, url, true);
      xhr.withCredentials = true;
      xhr.setRequestHeader('Accept', 'application/json');
      if (headers) {
        for (var k in headers) {
          if (Object.prototype.hasOwnProperty.call(headers, k)) {
            xhr.setRequestHeader(k, headers[k]);
          }
        }
      }
      xhr.onreadystatechange = function () {
        if (xhr.readyState !== 4) return;
        var data = null;
        var text = xhr.responseText || '';
        if (text) {
          try { data = JSON.parse(text); } catch (e) { data = null; }
        }
        var res = { status: xhr.status, ok: xhr.status >= 200 && xhr.status < 300, data: data, responseURL: xhr.responseURL || '', _text: text };
        if (isAuthRedirect(res)) { goAuth(); return; }
        resolve(res);
      };
      xhr.onerror = function () { reject(new Error('network')); };
      xhr.send(body ? JSON.stringify(body) : null);
    });
  }

  function getJson(url) { return requestJson('GET', url, null, null); }
  function postJson(url, body) {
    return requestJson('POST', url, body, { 'Content-Type': 'application/json', 'X-Home': '1' });
  }

  function pad2(n) { n = Number(n); return (n < 10 ? '0' : '') + n; }

  function updateClock() {
    var now = new Date();
    var h = pad2(now.getHours());
    var m = pad2(now.getMinutes());
    var timeEl = byId('clockTime');
    var dateEl = byId('clockDate');
    if (timeEl) timeEl.textContent = h + ':' + m;
    if (dateEl) {
      var days = ['воскресенье', 'понедельник', 'вторник', 'среда', 'четверг', 'пятница', 'суббота'];
      var months = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
      var dayName = days[now.getDay()];
      dayName = dayName.charAt(0).toUpperCase() + dayName.slice(1);
      dateEl.textContent = dayName + ', ' + now.getDate() + ' ' + months[now.getMonth()];
    }
  }

  function fmtTemp(v) {
    var n = Number(v);
    if (!isFinite(n)) return '—';
    var r = Math.round(n);
    var sign = r > 0 ? '+' : (r < 0 ? '−' : '');
    var abs = Math.abs(r);
    return sign + abs + '°';
  }

  function weatherText(code) {
    code = Number(code);
    if (code === 0) return 'Ясно';
    if (code >= 1 && code <= 3) return 'Облачно';
    if (code === 45 || code === 48) return 'Туман';
    if (code >= 51 && code <= 57) return 'Морось';
    if (code >= 61 && code <= 67) return 'Дождь';
    if (code >= 71 && code <= 77) return 'Снег';
    if (code >= 80 && code <= 82) return 'Ливень';
    if (code === 85 || code === 86) return 'Снегопад';
    if (code >= 95 && code <= 99) return 'Гроза';
    return 'Облачно';
  }

  function renderCity(i, d) {
    var temp = byId('w' + i + 'temp');
    var desc = byId('w' + i + 'desc');
    var day = byId('w' + i + 'day');
    var night = byId('w' + i + 'night');
    if (!temp || !desc || !day || !night) return;
    if (!d || !d.current) {
      temp.textContent = '—';
      desc.textContent = 'нет данных';
      day.textContent = 'День —';
      night.textContent = 'Ночь —';
      return;
    }
    var cur = d.current;
    temp.textContent = fmtTemp(cur.temperature_2m);
    var wind = Math.round(Number(cur.wind_speed_10m) || 0);
    desc.textContent = weatherText(cur.weather_code) + ', ' + wind + ' м/с';

    var H = d.hourly || {};
    var times = H.time || [];
    var temps = H.temperature_2m || [];
    var codes = H.weather_code || [];
    var isDayArr = H.is_day || [];
    var curTime = (cur.time || '').slice(0, 13);
    var start = 0;
    var j;
    for (j = 0; j < times.length; j++) {
      if (String(times[j]) >= curTime) { start = j; break; }
    }
    function pick(dayFlag) {
      var idx = [];
      var k = start;
      while (k < times.length && !!isDayArr[k] !== dayFlag) k++;
      while (k < times.length && !!isDayArr[k] === dayFlag) { idx.push(k); k++; }
      if (!idx.length) return null;
      var vals = [];
      var cList = [];
      for (var p = 0; p < idx.length; p++) { vals.push(Number(temps[idx[p]])); cList.push(codes[idx[p]]); }
      var t = dayFlag ? Math.max.apply(null, vals) : Math.min.apply(null, vals);
      var best = cList[0];
      var bestCount = -1;
      for (var a = 0; a < cList.length; a++) {
        var cnt = 0;
        for (var b = 0; b < cList.length; b++) { if (cList[b] === cList[a]) cnt++; }
        if (cnt > bestCount) { bestCount = cnt; best = cList[a]; }
      }
      return { t: t, code: best };
    }
    var dPick = pick(true);
    var nPick = pick(false);
    day.textContent = 'День ' + (dPick ? fmtTemp(dPick.t) : '—');
    night.textContent = 'Ночь ' + (nPick ? fmtTemp(nPick.t) : '—');
  }

  function loadWeather() {
    getJson('/api/weather').then(function (r) {
      if (r.status === 401) { goAuth(); return; }
      if (!r.ok || !r.data) throw new Error('bad');
      var list = r.data;
      if (Object.prototype.toString.call(list) !== '[object Array]') list = [list];
      for (var i = 0; i < 3; i++) renderCity(i, list[i] || null);
      var note = byId('weatherNote');
      if (note) note.textContent = '';
    }).catch(function () {
      for (var i = 0; i < 3; i++) {
        var desc = byId('w' + i + 'desc');
        if (desc && desc.textContent === 'загрузка…') desc.textContent = 'нет данных';
      }
      var note = byId('weatherNote');
      if (note) note.textContent = 'не обновилось';
    });
  }

  function fmtRoomTemp(v) {
    var n = Number(v);
    if (!isFinite(n)) return '—';
    var rounded = Math.round(n * 10) / 10;
    var sign = rounded > 0 ? '+' : (rounded < 0 ? '−' : '');
    var abs = Math.abs(rounded);
    var text = (abs % 1 === 0) ? String(abs) : String(abs).replace('.', ',');
    return sign + text + '°';
  }

  function fmtRoomHum(v) {
    var n = Number(v);
    if (!isFinite(n)) return '—';
    return Math.round(n) + '%';
  }

  function renderRoom(climate) {
    if (!climate) return;
    var north = climate.north || {};
    function has(v) { return v !== null && v !== undefined && isFinite(Number(v)); }
    byId('roomTemp').textContent = has(climate.temp) ? fmtRoomTemp(climate.temp) : '—';
    byId('roomHum').textContent = has(climate.hum) ? fmtRoomHum(climate.hum) : '—';
    if (climate.room) byId('roomTitle').textContent = climate.room;
    byId('northTemp').textContent = has(north.temp) ? fmtRoomTemp(north.temp) : '—';
    byId('northHum').textContent = has(north.hum) ? fmtRoomHum(north.hum) : '—';
    byId('northNote').hidden = has(north.temp) || has(north.hum);
  }

  // ----- Меню сервисов с логотипа: по нажатию и по долгому нажатию, закрывается касанием мимо -----
  function bindMenu() {
    var brand = byId('brand'), menu = byId('menu');
    var timer = null, held = false;
    function open(on) { menu.hidden = !on; }
    brand.addEventListener('touchstart', function () {
      held = false;
      clearTimeout(timer);
      timer = setTimeout(function () { held = true; open(true); }, 450);
    });
    brand.addEventListener('touchend', function (e) {
      clearTimeout(timer);
      if (held) e.preventDefault();
    });
    brand.addEventListener('contextmenu', function (e) { e.preventDefault(); });
    brand.onclick = function () { open(menu.hidden); };
    function outside(e) {
      var n = e.target;
      while (n) { if (n === menu || n === brand) return; n = n.parentNode; }
      open(false);
    }
    document.addEventListener('touchstart', outside);
    document.addEventListener('mousedown', outside);
    byId('menuLogout').onclick = function () {
      postJson('/auth/api/logout', {}).then(goAuth, goAuth);
    };
  }

  function setCameraStatus(text, isError) {
    var s = byId('cameraStatus');
    var msg = byId('cameraMsg');
    var frame = byId('cameraFrame');
    if (s) s.textContent = text || '';
    if (msg) msg.textContent = text || '';
    if (frame) {
      if (isError) {
        if (frame.className.indexOf('has-error') === -1) frame.className += ' has-error';
      } else {
        frame.className = frame.className.replace(/\s*has-error/g, '');
      }
    }
  }

  function stopVideo() {
    var v = byId('cameraVideo');
    videoWantedId = '';
    videoOk = false;
    if (v) {
      try { v.pause(); } catch (e) {}
      v.removeAttribute('src');
      try { v.load(); } catch (e2) {}
    }
    var frame = byId('cameraFrame');
    if (frame) frame.className = frame.className.replace(/\s*is-ready/g, '').replace(/\s*show-play/g, '');
  }

  function showPlayButton(show) {
    var frame = byId('cameraFrame');
    if (!frame) return;
    var has = frame.className.indexOf('show-play') !== -1;
    if (show && !has) frame.className += ' show-play';
    if (!show && has) frame.className = frame.className.replace(/\s*show-play/g, '');
  }

  function startCameraVideo(id) {
    var v = byId('cameraVideo');
    var frame = byId('cameraFrame');
    if (!v || !id) return;
    var key = String(id) + (archiveFrom ? '@' + archiveFrom : '');
    if (videoWantedId === key && videoOk) return;
    // не перезагружаем тот же поток, пока он ещё подключается
    if (videoWantedId === key && Date.now() - videoStartedAt < 20000) return;
    videoStartedAt = Date.now();
    videoWantedId = key;
    videoOk = false;
    if (frame) frame.className = frame.className.replace(/\s*is-ready/g, '').replace(/\s*has-error/g, '');
    showPlayButton(false);
    setCameraStatus('Подключаем видео…', false);
    var src = '/api/camera/' + encodeURIComponent(String(id)) + (archiveFrom ? '/archive.m3u8?from=' + archiveFrom + '&dur=3600' : '/live.m3u8');
    v.controls = !!archiveFrom;
    try { v.pause(); } catch (e0) {}
    v.muted = true;
    v.autoplay = true;
    v.setAttribute('playsinline', '');
    v.setAttribute('webkit-playsinline', '');
    v.src = src;
    try { v.load(); } catch (e1) {}

    var onPlaying = function () {
      if (videoWantedId !== key) return;
      videoOk = true;
      var f = byId('cameraFrame');
      if (f && f.className.indexOf('is-ready') === -1) f.className += ' is-ready';
      showPlayButton(false);
      setCameraStatus(archiveFrom ? 'Архив' : 'В эфире', false);
    };
    var onError = function () {
      if (videoWantedId !== key) return;
      videoOk = false;
      if (frame) frame.className = frame.className.replace(/\s*is-ready/g, '');
      showPlayButton(true);
      setCameraStatus('Видео не запустилось. Нажмите «Смотреть».', true);
    };

    v.onplaying = onPlaying;
    v.onerror = onError;

    var p;
    try {
      p = v.play();
      if (p && p.then) {
        p.then(function () { /* playing event will mark ready */ }).catch(function () {
          if (videoWantedId !== key) return;
          showPlayButton(true);
          setCameraStatus('Нажмите «Смотреть»', false);
        });
      }
    } catch (e2) {
      showPlayButton(true);
      setCameraStatus('Нажмите «Смотреть»', false);
    }

    // If no progress after a while, show manual play.
    setTimeout(function () {
      if (videoWantedId !== key || videoOk) return;
      showPlayButton(true);
      if (byId('cameraStatus') && byId('cameraStatus').textContent === 'Подключаем видео…') {
        setCameraStatus('Нажмите «Смотреть»', false);
      }
    }, 5000);
  }

  function selectedCamera(cameras) {
    var sel = byId('cameraSelect');
    var wanted = '';
    try { wanted = localStorage.getItem('rl.home.camera') || ''; } catch (e) {}

    var i;
    for (i = 0; i < cameras.length; i++) {
      if (String(cameras[i].id) === wanted) return cameras[i];
    }
    // default to entrance 3 when present
    for (i = 0; i < cameras.length; i++) {
      if (/^\s*3\s*,/.test(String(cameras[i].title || ''))) return cameras[i];
    }
    return cameras[0];
  }

  function cameraLabel(c, i) {
    var m = String(c.title || '').match(/^\s*(\d+)\s*,/);
    if (m) return m[1] + ' подъезд';
    return c.title ? String(c.title) : ('Камера ' + (i + 1));
  }

  function fillCameraSelect(cameras) {
    var sel = byId('cameraSelect');
    var wrap = byId('cameraSelectWrap');
    if (!sel) return;
    var sig = '';
    for (var i = 0; i < cameras.length; i++) sig += String(cameras[i].id) + '|' + String(cameras[i].title || '') + ';';
    if (sig === cameraListSig) return;
    cameraListSig = sig;
    sel.innerHTML = '';
    for (var j = 0; j < cameras.length; j++) {
      var opt = document.createElement('option');
      opt.value = String(cameras[j].id);
      opt.textContent = cameraLabel(cameras[j], j);
      sel.appendChild(opt);
    }
    var home = document.createElement('option');
    home.value = 'pc';
    home.textContent = 'Камера дома';
    sel.appendChild(home);
  }

  function loadCameras() {
    if (cameraBusy || byId('cameraSelect').value === 'pc') return;
    cameraBusy = true;
    getJson('/api/camera').then(function (r) {
      if (r.status === 401) { goAuth(); return; }
      if (r.status === 403) { setCameraStatus('Камера недоступна этому аккаунту', true); return; }
      var data = r.data || {};
      if (r.status === 503 || data.error === 'not logged in') {
        stopVideo();
        setCameraStatus('Камера не подключена', true);
        return;
      }
      if (!r.ok || !data.cameras || !data.cameras.length) {
        if (!videoOk) setCameraStatus('Камера недоступна', true);
        return;
      }
      var cameras = data.cameras;
      if (byId('panelMain').className.indexOf('is-active') === -1 || byId('cameraSelect').value === 'pc') return;
      fillCameraSelect(cameras);
      var cam = selectedCamera(cameras);
      if (!cam) return;
      var sel = byId('cameraSelect');
      if (sel && sel.value !== String(cam.id)) sel.value = String(cam.id);
      startCameraVideo(String(cam.id));
    }).catch(function () {
      if (!videoOk) setCameraStatus('Нет связи с сервером', true);
    }).then(function () { cameraBusy = false; });
  }

  // ----- Камера дома: кадры по одному — старый iPad не тянет непрерывный поток -----
  var pcTry = 0;
  var pcTimer = null;
  function pcSay(text, again) {
    byId('pcText').textContent = text;
    byId('pcRetry').hidden = !again;
    byId('pcGate').hidden = !text;
    byId('cameraStatus').textContent = '';
    byId('cameraMsg').textContent = '';
  }
  function stopPc(text) {
    pcTry++;
    clearTimeout(pcTimer);
    var img = byId('pcImage');
    img.onload = img.onerror = null;
    img.hidden = true;
    img.removeAttribute('src');
    byId('pcNumber').textContent = '';
    pcSay(text || '', !!text);
  }
  function startPc() {
    stopVideo();
    stopPc('');
    var mine = pcTry;
    pcSay('Открываю камеру дома…');
    getJson('/api/camera/pc/access').then(function (r) {
      if (mine !== pcTry) return;
      if (!r.ok || !r.data) throw new Error('access');
      if (r.data.paired) pcPlay(mine); else pcPair(mine);
    }).catch(function () { if (mine === pcTry) pcSay('Камера дома не отвечает', true); });
  }
  function pcPlay(mine) {
    var img = byId('pcImage');
    var until = Date.now() + 5 * 60 * 1000;
    var fails = 0;
    function next() {
      if (mine !== pcTry) return;
      if (Date.now() > until) { stopPc('Пауза, чтобы не сажать батарею'); return; }
      img.src = '/api/camera/pc/frame.jpg?t=' + Date.now();
    }
    img.onload = function () {
      if (mine !== pcTry) return;
      fails = 0;
      img.hidden = false;
      byId('pcGate').hidden = true;
      pcTimer = setTimeout(next, 700);
    };
    img.onerror = function () {
      if (mine !== pcTry) return;
      if (++fails > 3) { stopPc('Камера дома сейчас занята звонком или выключена'); return; }
      pcTimer = setTimeout(next, 1500);
    };
    next();
  }
  function pcPair(mine) {
    postJson('/auth/api/stepup/start', { purpose: 'camera' }).then(function (r) {
      if (mine !== pcTry) return;
      if (!r.ok || !r.data || !r.data.id) throw new Error('start');
      var id = r.data.id, left = 60;
      pcSay('Один раз для этого iPad: нажмите это число в Redline или RedHead на телефоне');
      byId('pcNumber').textContent = r.data.number;
      function poll() {
        if (mine !== pcTry) return;
        getJson('/auth/api/stepup/status?id=' + encodeURIComponent(id)).then(function (s) {
          if (mine !== pcTry) return;
          var state = s.data && s.data.status;
          if (state === 'approved') {
            byId('pcNumber').textContent = '';
            postJson('/api/camera/pc/pair', { stepup: id }).then(function (p) {
              if (mine !== pcTry) return;
              if (p.ok) pcPlay(mine); else pcSay('Не получилось привязать iPad', true);
            });
            return;
          }
          if (state !== 'waiting' || !left--) { byId('pcNumber').textContent = ''; pcSay('Не подтверждено', true); return; }
          pcTimer = setTimeout(poll, 2000);
        }).catch(function () { if (mine === pcTry) pcTimer = setTimeout(poll, 3000); });
      }
      poll();
    }).catch(function () { if (mine === pcTry) pcSay('Не удалось отправить запрос', true); });
  }

  // ----- Фото из Nextcloud: только просмотр -----
  var PH = '/api/camera/pc/photos';
  var phData = null, phAlbum = -1, phPageNo = 0, phPer = 1, phAt = -1, phTimer = null;
  function phItems() {
    if (!phData) return [];
    if (phAlbum < 0) return phData.items;
    return phData.items.filter(function (i) { return i[1] === phAlbum; });
  }
  function phSay(text, label, action) {
    var box = byId('phBody');
    box.innerHTML = '';
    var say = el('div', 'ph__say', text);
    if (label) { say.appendChild(el('br')); say.appendChild(button('pill', label, action)); }
    box.appendChild(say);
    return say;
  }
  function phOpen() {
    byId('ph').hidden = false;
    byId('phView').hidden = true;
    phPageNo = 0; phAlbum = -1; phData = null;
    byId('phAlbum').textContent = 'Все фото';
    byId('phPage').textContent = '';
    phLoad();
  }
  function phClose() {
    clearTimeout(phTimer);
    byId('ph').hidden = true;
    byId('phBody').innerHTML = '';
    byId('phImg').removeAttribute('src');
    phData = null;
  }
  function phLoad() {
    phSay('Открываю фото…');
    getJson(PH).then(function (r) {
      if (byId('ph').hidden) return;
      if (r.status === 403) { phSay('Фото открываются только на привязанном iPad.', 'Привязать этот iPad', phPair); return; }
      if (!r.ok || !r.data) throw new Error('list');
      phData = r.data;
      phRender();
    }).catch(function () { if (!byId('ph').hidden) phSay('Фото не отвечают', 'Повторить', phLoad); });
  }
  function phPair() {
    var say = phSay('Отправляю запрос…');
    function fail() { if (!byId('ph').hidden) phSay('Не получилось', 'Повторить', phPair); }
    postJson('/auth/api/stepup/start', { purpose: 'camera' }).then(function (r) {
      if (!r.ok || !r.data || !r.data.id) throw new Error('start');
      var id = r.data.id, left = 60;
      say.textContent = 'Один раз для этого iPad: нажмите это число в Redline или RedHead на телефоне';
      say.appendChild(el('span', 'ph__big', r.data.number));
      function poll() {
        if (byId('ph').hidden) return;
        getJson('/auth/api/stepup/status?id=' + encodeURIComponent(id)).then(function (s) {
          var state = s.data && s.data.status;
          if (state === 'approved') {
            postJson('/api/camera/pc/pair', { stepup: id }).then(function (p) { if (p.ok) phLoad(); else fail(); }).catch(fail);
            return;
          }
          if (state !== 'waiting' || !left--) { fail(); return; }
          phTimer = setTimeout(poll, 2000);
        }).catch(function () { phTimer = setTimeout(poll, 3000); });
      }
      poll();
    }).catch(fail);
  }
  function phRender() {
    if (!phData) return;
    var box = byId('phBody');
    var list = phItems();
    var w = box.clientWidth - 8, h = box.clientHeight - 8;
    var cols = Math.max(3, Math.round(w / 180));
    var size = Math.floor(w / cols) - 4;
    var rows = Math.max(1, Math.floor(h / (size + 4)));
    phPer = cols * rows;
    var pages = Math.max(1, Math.ceil(list.length / phPer));
    phPageNo = Math.min(Math.max(phPageNo, 0), pages - 1);
    byId('phPage').textContent = (phPageNo + 1) + ' / ' + pages;
    // в памяти только одна страница: старые картинки отпускаем сразу
    var old = box.getElementsByTagName('img');
    for (var i = 0; i < old.length; i++) old[i].removeAttribute('src');
    box.innerHTML = '';
    if (!list.length) { phSay('Здесь пусто'); return; }
    var wrap = el('div');
    wrap.style.width = (cols * (size + 4)) + 'px';
    wrap.style.margin = '2px auto 0';
    wrap.style.textAlign = 'left';
    list.slice(phPageNo * phPer, (phPageNo + 1) * phPer).forEach(function (item, n) {
      var cell = button('ph__cell', item[2] ? '▶ видео' : '', function () { phShow(phPageNo * phPer + n); });
      cell.style.width = cell.style.height = size + 'px';
      if (!item[2]) {
        var img = el('img');
        img.onerror = function () { cell.textContent = 'не открылось'; };
        img.src = PH + '/thumb/' + item[0] + '.jpg';
        cell.appendChild(img);
      }
      wrap.appendChild(cell);
    });
    box.appendChild(wrap);
  }
  function phShow(n) {
    var list = phItems();
    if (n < 0 || n >= list.length) return;
    phAt = n;
    var item = list[n], img = byId('phImg'), msg = byId('phMsg');
    byId('phView').hidden = false;
    img.removeAttribute('src');
    img.hidden = true;
    msg.textContent = item[2] ? 'Видео на этом iPad пока не открывается' : 'Загружаю…';
    if (item[2]) return;
    img.onload = function () { msg.textContent = ''; img.hidden = false; };
    img.onerror = function () { msg.textContent = 'Это фото не открылось'; };
    img.src = PH + '/view/' + item[0] + '.jpg';
  }
  function phBack() {
    byId('phView').hidden = true;
    byId('phImg').removeAttribute('src');
    var page = Math.floor(phAt / phPer);
    if (page !== phPageNo) { phPageNo = page; phRender(); }
  }
  function phAlbums() {
    if (!phData) return;
    var box = byId('phBody');
    box.innerHTML = '';
    var wrap = el('div', 'ph__albums');
    [-1].concat(phData.albums.map(function (a, i) { return i; })).forEach(function (i) {
      var name = i < 0 ? 'Все фото' : phData.albums[i];
      wrap.appendChild(button('pill' + (i === phAlbum ? ' is-on' : ''), name, function () {
        phAlbum = i; phPageNo = 0;
        byId('phAlbum').textContent = name.length > 22 ? name.slice(0, 21) + '…' : name;
        phRender();
      }));
    });
    box.appendChild(wrap);
    byId('phPage').textContent = '';
  }
  function phStep(by) {
    if (!byId('phView').hidden) phShow(phAt + by);
    else if (phData) { phPageNo += by; phRender(); }
  }
  function bindPhotos() {
    byId('appPhotos').onclick = phOpen;
    byId('phClose').onclick = phClose;
    byId('phBack').onclick = phBack;
    byId('phAlbum').onclick = phAlbums;
    byId('phPrev').onclick = function () { phStep(-1); };
    byId('phNext').onclick = function () { phStep(1); };
    var x = 0, y = 0;
    byId('ph').addEventListener('touchstart', function (e) { x = e.touches[0].clientX; y = e.touches[0].clientY; });
    byId('ph').addEventListener('touchend', function (e) {
      var dx = e.changedTouches[0].clientX - x, dy = e.changedTouches[0].clientY - y;
      if (Math.abs(dx) > 70 && Math.abs(dx) > Math.abs(dy) * 1.5) { e.preventDefault(); phStep(dx < 0 ? 1 : -1); }
    });
    window.addEventListener('resize', function () { if (!byId('ph').hidden && byId('phView').hidden) phRender(); });
  }

  // ----- RedHead: только вода и еда -----
  function rhLiters(ml) { return String(Math.round(ml / 100) / 10).replace('.', ','); }
  // полоска к норме и «осталось …»
  function rhBar(key, value, goal, left) {
    var pct = goal > 0 ? Math.min(100, Math.round(value / goal * 100)) : 0;
    var stat = byId('rh' + key + 'Stat');
    byId('rh' + key + 'Bar').style.width = pct + '%';
    byId('rh' + key + 'Left').textContent = left;
    stat.className = 'rh__stat' + (goal > 0 && value >= goal ? ' is-done' : '') + (goal > 0 ? '' : ' no-goal');
  }
  function rhShow(d) {
    var w = d.water, f = d.food, rest;
    if (w) {
      rest = w.goal - w.ml;
      byId('rhWater').textContent = rhLiters(w.ml);
      byId('rhWaterGoal').textContent = w.goal > 0 ? ' / ' + rhLiters(w.goal) + ' л' : ' л';
      rhBar('Water', w.ml, w.goal, !(w.goal > 0) ? '' : rest > 0 ? 'осталось ' + (rest < 1000 ? rest + ' мл' : rhLiters(rest) + ' л') : 'норма выпита');
    }
    if (f) {
      rest = f.goal - f.kcal;
      byId('rhFood').textContent = String(Math.round(f.kcal));
      byId('rhFoodGoal').textContent = f.goal > 0 ? ' / ' + f.goal + ' ккал' : ' ккал';
      rhBar('Food', f.kcal, f.goal, !(f.goal > 0) ? '' : rest > 0 ? 'осталось ' + Math.round(rest) + ' ккал' : rest === 0 ? 'норма съедена' : 'больше нормы на ' + Math.round(-rest) + ' ккал');
    }
  }
  function loadRh() {
    getJson('/api/redhead/quick').then(function (r) {
      if (r.status === 403) { byId('cardRh').style.display = 'none'; return; }
      if (!r.ok || !r.data) throw new Error('bad');
      rhShow(r.data);
    }).catch(function () { byId('rhNote').textContent = 'не отвечает'; });
  }
  function rhSend(url, body, done) {
    byId('rhNote').textContent = 'Отправляю…';
    postJson(url, body).then(function (r) {
      if (r.status === 202 && r.data && r.data.pending) {
        byId('rhNote').textContent = 'Отправила, RedHead ещё считает';
        if (done) done();
        setTimeout(loadRh, 20000); setTimeout(function () { byId('rhNote').textContent = ''; loadRh(); }, 60000);
        return;
      }
      if (!r.ok || !r.data) throw new Error('bad');
      byId('rhNote').textContent = 'Записано';
      rhShow(r.data);
      if (done) done();
      setTimeout(function () { byId('rhNote').textContent = ''; loadRh(); }, 3000);
    }).catch(function () { byId('rhNote').textContent = 'Не записалось'; });
  }

  // ----- Расстановка «Главной» -----
  var camRatio = 0.75;
  function box(id, x, y, w, h) {
    var s = byId(id).style;
    s.left = x + 'px'; s.top = y + 'px'; s.width = w + 'px'; s.height = h + 'px';
  }
  function layoutMain() {
    var p = byId('panelMain');
    if (p.className.indexOf('is-active') === -1) return;
    var W = p.clientWidth, H = p.clientHeight, g = 12;
    if (W > H) {
      var cw = Math.round(W * 0.6), ch = Math.min(Math.round(cw * camRatio), H - g * 3 - 226); // RedHead с полосками — не меньше 226 px
      var rx = cw + g * 2, rw = W - rx - g;
      box('cardCamera', g, g, cw, ch);
      box('cardRh', g, ch + g * 2, cw, H - ch - g * 3);
      var wh = 180, rh = 132;
      box('cardWeather', rx, g, rw, wh);
      box('cardRoom', rx, wh + g * 2, rw, rh);
      box('cardMon', rx, wh + rh + g * 3, rw, H - wh - rh - g * 4);
    } else {
      var w = W - g * 2, h = Math.min(Math.round(w * camRatio), H - g * 4 - 410);
      var half = Math.floor((w - g) / 2), y = h + g * 2, h2 = 214, h1 = H - y - h2 - g * 2;
      box('cardCamera', g, g, w, h);
      box('cardWeather', g, y, half, h1);
      box('cardMon', g * 2 + half, y, half, h1);
      box('cardRoom', g, y + h1 + g, half, h2);
      box('cardRh', g * 2 + half, y + h1 + g, half, h2);
    }
    renderMonCard();
  }

  // ----- Мониторинг: только состояние -----
  function monRow(name, ok, text) {
    return '<div class="mon__row' + (ok ? '' : ' is-bad') + '"><span class="mon__dot"></span><span class="mon__name">' + name +
      '</span><span class="mon__val">' + text + '</span></div>';
  }
  // Карточка на главной: слева сайты, справа VPN; проблемные первыми, что не влезло — «ещё N»
  var monData = null;
  var SHORT = {
    'Сайт Minecraft': 'Minecraft', 'Obsidian LiveSync': 'Obsidian',
    'Выход в интернет через VPN': 'Выход VPN', 'Через CDN Яндекса': 'CDN Яндекса', 'Через СПб (REALITY)': 'СПб REALITY',
    'Через СПб (Hysteria2)': 'СПб Hysteria'
  };
  function renderMonCard() {
    var d = monData;
    if (!d) return;
    function node(name, n) {
      return '<i' + (n.ok ? '' : ' class="is-bad"') + '></i>' + name + ' ' + (n.ok ? (n.ms === null ? '' : Number(n.ms) + ' мс') : 'нет связи');
    }
    byId('monNodes').innerHTML = node('Fornex', d.fornex) + node('Relay', d.relay);
    var list = byId('monList');
    list.innerHTML = '';
    var head = list.previousElementSibling.previousElementSibling;
    var h = byId('cardMon').clientHeight - head.offsetHeight - 24;
    if (h < 60) h = 60;
    list.style.position = 'relative';
    list.style.height = h + 'px';
    function rank(x) { return x.ok === false ? 0 : x.ok === null ? 2 : 1; }
    function column(cls, title, items) {
      var sorted = items.map(function (x, i) { return [rank(x), i, x]; }).sort(function (a, b) { return a[0] - b[0] || a[1] - b[1]; });
      var rowH = Math.max(17, Math.min(30, Math.floor((h - 16) / (sorted.length || 1))));
      var fit = Math.floor((h - 16) / rowH);
      var shown = sorted.length > fit ? fit - 1 : sorted.length;
      var html = '<div class="mon__col mon__col--' + cls + '"><div class="mon__cap">' + title + '</div>';
      for (var i = 0; i < shown; i++) {
        var x = sorted[i][2];
        var state = x.ok === null ? ' is-off' : x.ok ? '' : ' is-bad';
        var val = x.ok === null ? 'UDP' : !x.ok ? 'сбой' : x.ms === null ? 'есть' : Number(x.ms) + ' мс';
        html += '<div class="mon__row' + state + '" style="height:' + rowH + 'px;line-height:' + rowH + 'px"><span class="mon__dot"></span><span class="mon__name">' +
          (SHORT[x.name] || x.name) + '</span><span class="mon__val">' + val + '</span></div>';
      }
      if (shown < sorted.length) html += '<div class="mon__more">ещё ' + (sorted.length - shown) + '</div>';
      return html + '</div>';
    }
    list.innerHTML = column('sites', 'Сайты', d.siteList || []) + column('vpn', 'VPN', d.ways || []);
  }
  function loadMonitor() {
    getJson('/api/monitor/summary').then(function (r) {
      if (!r.ok || !r.data) throw new Error('bad');
      var d = r.data;
      function ping(s) { return s.ok ? (s.ms === null ? 'онлайн' : Number(s.ms) + ' мс') : 'нет связи'; }
      var waysAll = d.ways || [], sitesAll = d.siteList || [];
      function bad(list) { return list.filter(function (x) { return x.ok === false; }).map(function (x) { return x.name; }); }
      var badWays = bad(waysAll), badSites = bad(sitesAll);
      monData = d;
      renderMonCard();
      byId('monNote').textContent = '';
      function box(cls, name, ok, inner) {
        return '<div class="mbox mbox--' + cls + (ok ? '' : ' is-bad') + '"><div class="mbox__in"><h2 class="card__title">' + name + '</h2>' + inner + '</div></div>';
      }
      function node(cls, name, n) {
        var lines = ['Отклик: ' + ping(n)];
        if (n.cpu !== null && n.cpu !== undefined) lines.push('Процессор ' + Number(n.cpu) + '% · память ' + Math.round(n.mem) + '%', 'Диск ' + Math.round(n.disk) + '%');
        if (n.uptime) lines.push('Без перезагрузки: ' + Math.floor(n.uptime / 86400) + ' дн.');
        return box(cls, name, n.ok, '<div class="mbox__state">' + (n.ok ? 'Работает' : 'Нет связи') + '</div>' +
          lines.map(function (l) { return '<div class="mbox__line">' + l + '</div>'; }).join(''));
      }
      function row(x) {
        if (x.ok === null) return '<div class="mon__row is-off"><span class="mon__dot"></span><span class="mon__name">' + x.name + '</span><span class="mon__val">UDP</span></div>';
        return monRow(x.name, x.ok, x.ok ? (x.ms === null ? 'есть' : Number(x.ms) + ' мс') : 'нет связи');
      }
      byId('monBig').innerHTML = node('fornex', 'Fornex', d.fornex) + node('relay', 'RU relay', d.relay) +
        box('vpn', 'VPN', !badWays.length, waysAll.map(row).join('') + '<div class="mbox__line">Серые (UDP) отсюда не проверяются.</div>') +
        box('sites', 'Сайты', !badSites.length, sitesAll.map(row).join(''));
    }).catch(function () { byId('monNote').textContent = 'не обновилось'; });
  }

  // ----- Умный дом -----
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = text;
    return n;
  }
  function button(cls, text, onTap) {
    var b = el('button', cls, text);
    b.type = 'button';
    b.onclick = onTap;
    return b;
  }
  function note(text) { byId('smartNote').textContent = text || ''; }

  function send(url, body, failText) {
    // Плитка уже переключена у нас; Яндекс подтверждает новое состояние через 2–3 с — до этого не перерисовываем
    note('Отправляю…');
    var started = Date.now();
    smartBusyUntil = started + 3500;
    postJson(url, body).then(function (r) {
      if (!r.ok) throw new Error((r.data && r.data.error) || failText);
      note('Готово');
      setTimeout(function () { smartSig = ''; loadSmart(); }, Math.max(200, started + 3600 - Date.now()));
    }).catch(function (e) {
      note(e && e.message && e.message !== 'network' ? e.message : 'Нет связи');
      smartSig = '';
      loadSmart(true);
    });
  }
  function set(id, action, value) { send('/api/smart/set', { id: id, action: action, value: value }, 'Не получилось'); }

  function row(label, control) {
    var r = el('div', 'ctl');
    r.appendChild(el('span', 'ctl__label', label));
    var box = el('span', 'ctl__box');
    for (var i = 0; i < control.length; i++) box.appendChild(control[i]);
    r.appendChild(box);
    return r;
  }
  function stepper(label, o, send_) {
    var has = o.value !== null && o.value !== undefined && isFinite(Number(o.value));
    var value = has ? Number(o.value) : null;
    var out = el('span', 'ctl__value', has ? value + (o.unit || '') : '—');
    var timer = null;
    function move(dir) {
      var from = value === null ? (dir > 0 ? o.min : o.max) : value + dir * o.step;
      value = Math.min(o.max, Math.max(o.min, from));
      out.textContent = value + (o.unit || '');
      smartBusyUntil = Date.now() + 2000;
      clearTimeout(timer);
      timer = setTimeout(function () { send_(value); }, 700);
    }
    return row(label, [button('step', '−', function () { move(-1); }), out, button('step', '+', function () { move(1); })]);
  }
  function choice(label, options, current, send_) {
    var sel = el('select', 'select select--small');
    var found = false;
    for (var i = 0; i < options.length; i++) {
      var o = typeof options[i] === 'string' ? { v: options[i], t: options[i] } : options[i];
      var opt = el('option', '', o.t);
      opt.value = o.v;
      if (String(o.v) === String(current)) { opt.selected = true; found = true; }
      sel.appendChild(opt);
    }
    if (!found) {
      var none = el('option', '', '—');
      none.value = '';
      none.selected = true;
      sel.insertBefore(none, sel.firstChild);
    }
    sel.onchange = function () { if (sel.value !== '') send_(sel.value); };
    return row(label, [sel]);
  }
  function onOff(label, on, send_) {
    return row(label, [button('pill' + (on ? ' is-on' : ''), on ? 'Вкл' : 'Выкл', function () { send_(!on); })]);
  }

  var COLORS = [{ v: 0, t: 'Красный' }, { v: 30, t: 'Оранжевый' }, { v: 55, t: 'Жёлтый' }, { v: 120, t: 'Зелёный' },
    { v: 185, t: 'Бирюзовый' }, { v: 230, t: 'Синий' }, { v: 275, t: 'Фиолетовый' }, { v: 320, t: 'Розовый' }];
  var TV_KEYS = [['DPAD_UP', '▲'], ['DPAD_DOWN', '▼'], ['DPAD_LEFT', '◀'], ['DPAD_RIGHT', '▶'], ['DPAD_CENTER', 'OK'], ['BACK', 'Назад'], ['HOME', 'Домой']];

  function controls(tile, dev) {
    var c = dev.controls || {};
    var id = dev.id;
    var f = function (action) { return function (v) { set(id, action, v); }; };
    if (c.brightness !== undefined) tile.appendChild(stepper('Яркость', { value: c.brightness, step: 10, min: 1, max: 100, unit: '%' }, f('brightness')));
    if (c.kelvin) tile.appendChild(stepper('Оттенок', { value: c.kelvin.value, step: 500, min: c.kelvin.min, max: c.kelvin.max, unit: ' K' }, f('kelvin')));
    if (c.color !== undefined) tile.appendChild(choice('Цвет', COLORS, '', function (v) { set(id, 'hue', Number(v)); }));
    if (c.effects && c.effects.length) tile.appendChild(choice('Режим света', c.effects, c.effect, f('effect')));
    if (c.speed) tile.appendChild(stepper('Скорость', { value: c.speed.value, step: c.speed.step || 10, min: 1, max: 100, unit: '%' }, f('speed')));
    if (c.oscillating !== undefined) tile.appendChild(onOff('Поворот', c.oscillating, f('oscillate')));
    if (c.humidity) tile.appendChild(stepper('Влажность', { value: c.humidity.value, step: 5, min: c.humidity.min, max: c.humidity.max, unit: '%' }, f('humidity')));
    if (c.temperature) tile.appendChild(stepper('Температура', { value: c.temperature.value, step: c.temperature.step || 1, min: c.temperature.min, max: c.temperature.max, unit: '°' }, f('temperature')));
    if (c.modes && c.modes.length) tile.appendChild(choice('Режим', c.modes, c.mode, f('mode')));
    if (c.position !== undefined) tile.appendChild(stepper('Положение', { value: c.position, step: 10, min: 0, max: 100, unit: '%' }, f('position')));
    if (c.volume !== undefined) tile.appendChild(stepper('Громкость', { value: c.volume, step: 5, min: 0, max: 100, unit: '%' }, f('volume')));
    if (c.muted !== undefined) tile.appendChild(onOff('Без звука', c.muted, f('mute')));
    if (dev.remote && dev.state !== 'unavailable') {
      var pad = el('div', 'remote');
      for (var i = 0; i < TV_KEYS.length; i++) {
        (function (k) { pad.appendChild(button('pill', k[1], function () { set(dev.remote, 'key', k[0]); })); })(TV_KEYS[i]);
      }
      tile.appendChild(pad);
    }
  }

  // Расположение по макету: климат и сценарии сверху, ниже устройства по комнатам; всё на один экран
  function svg(d) {
    return '<svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">' + d + '</svg>';
  }
  var ICONS = {
    humidifier: svg('<path d="M12 3s6 6.6 6 11a6 6 0 0 1-12 0c0-4.4 6-11 6-11z"/>'),
    fan: svg('<circle cx="12" cy="12" r="2"/><path d="M12 10c-1-4 1-7 4-6s1 5-2.5 7M14 12c4-1 7 1 6 4s-5 1-7-2.5M12 14c1 4-1 7-4 6s-1-5 2.5-7M10 12c-4 1-7-1-6-4s5-1 7 2.5"/>'),
    light: svg('<path d="M9 18h6M10 21h4M12 3a6 6 0 0 0-3.5 11c.8.7 1 1.4 1 2h5c0-.6.2-1.3 1-2A6 6 0 0 0 12 3z"/>'),
    server: svg('<rect x="4" y="4" width="16" height="7" rx="1.5"/><rect x="4" y="13" width="16" height="7" rx="1.5"/><path d="M8 7.5h.01M8 16.5h.01"/>'),
    coffee: svg('<path d="M5 9h11v5a5 5 0 0 1-5 5h-1a5 5 0 0 1-5-5zM16 10h1.5a2.5 2.5 0 0 1 0 5H16M8 3v3M12 3v3"/>'),
    media_player: svg('<rect x="3" y="5" width="18" height="12" rx="1.5"/><path d="M8 21h8M12 17v4"/>'),
    alarm: svg('<circle cx="12" cy="13" r="7"/><path d="M12 9.5V13l2.5 1.5M5 4L2.5 6.5M19 4l2.5 2.5"/>'),
    switch: svg('<path d="M12 3v8M7 6a8 8 0 1 0 10 0"/>')
  };
  function isServer(dev) { return /server$/.test(dev.id) || dev.name === 'Сервер'; }
  function icon(dev) {
    if (isServer(dev)) return ICONS.server;
    if (/кофе/i.test(dev.name)) return ICONS.coffee;
    if (/будильник/i.test(dev.name)) return ICONS.alarm;
    return ICONS[dev.domain] || ICONS.switch;
  }
  function hasSettings(dev, extras) {
    if (dev.state === 'unavailable') return false;
    var c = dev.controls || {};
    for (var k in c) if (c.hasOwnProperty(k)) return true;
    return !!dev.remote || extras.length > 0;
  }

  var sheetId = '';
  var mainsById = {};
  function fillSheet() {
    var drinks = sheetId.indexOf('drinks:') === 0;
    var item = mainsById[drinks ? sheetId.slice(7) : sheetId];
    if (!item || item[0].state === 'unavailable') { closeSheet(); return; }
    var dev = item[0], extras = item[1];
    var body = byId('sheetBody');
    byId('sheetTitle').textContent = drinks ? 'Выберите напиток' : dev.name;
    body.innerHTML = '';
    if (isServer(dev)) { fillServer(body); return; }
    if (drinks) {
      var sel = coffeeSelect(extras);
      if (!sel) { closeSheet(); return; }
      var list = el('div', 'drinks');
      for (var n = 0; n < sel.options.length; n++) {
        (function (o) { list.appendChild(button('pill', COFFEE[o] || o, function () { closeSheet(); brew(dev, sel, o); })); })(sel.options[n]);
      }
      body.appendChild(list);
      return;
    }
    body.appendChild(onOff('Питание', dev.on, function () { toggle(dev); }));
    controls(body, dev);
    for (var i = 0; i < extras.length; i++) {
      if (extras[i] === coffeeSelect(extras)) continue;
      (function (x) {
        var label = String(x.name).slice(dev.name.length + 1) || x.name;
        if (x.domain === 'select' && x.options) body.appendChild(choice(label, x.options, x.state, function (v) { set(x.id, 'option', v); }));
        else if (x.domain === 'number' && x.controls) body.appendChild(stepper(label, { value: Number(x.state), step: x.controls.step || 1, min: x.controls.min, max: x.controls.max, unit: ' ' + (x.controls.unit || '') }, function (v) { set(x.id, 'value', v); }));
        else if (x.state !== 'unavailable') body.appendChild(onOff(label, x.on, function () { x.on = !x.on; fillSheet(); send('/api/smart/toggle', { id: x.id }, 'Не ответил'); }));
      })(extras[i]);
    }
  }
  function openSheet(id) { sheetId = id; byId('sheet').hidden = false; fillSheet(); }
  function closeSheet() { sheetId = ''; byId('sheet').hidden = true; }

  var confirmAction = null;
  function ask(title, text, yes, action) {
    confirmAction = action;
    byId('askTitle').textContent = title;
    byId('askText').textContent = text;
    byId('confirmYes').textContent = yes;
    byId('confirm').hidden = false;
  }
  function closeConfirm() { confirmAction = null; byId('confirm').hidden = true; }
  function doToggle(dev) {
    dev.on = !dev.on;
    layoutSmart();
    send('/api/smart/toggle', { id: dev.id }, 'Не ответил');
  }
  function toggle(dev) {
    if (isServer(dev) && dev.on) {
      ask('Выключить сервер?', 'Эта страница и камера дома могут перестать работать, пока сервер не включат снова.', 'Выключить', function () { doToggle(dev); });
      return;
    }
    doToggle(dev);
  }

  // ----- Быстрые действия прямо на плитке -----
  // ----- Сервер: показатели на плитке, выключение только отдельной кнопкой -----
  var serverData = null;
  function loadServer() {
    getJson('/api/server-stats').then(function (r) {
      if (!r.ok || !r.data) return;
      serverData = r.data;
      layoutSmart();
    }).catch(function () {});
  }
  function show(v, unit) { return v === null || v === undefined ? '—' : v + unit; }
  function since(s) {
    if (!s) return '—';
    var d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600);
    return d ? d + ' дн. ' + h + ' ч' : h + ' ч ' + Math.floor(s % 3600 / 60) + ' мин';
  }
  function serverStats() {
    var s = serverData || {};
    var box = el('div', 'stats');
    var items = [['Темп. ', show(s.temp, '°')], ['Проц. ', show(s.cpu, '%')], ['Память ', show(s.mem, '%')], ['Своб. ', show(s.diskFree, ' ГБ')]];
    for (var i = 0; i < items.length; i++) {
      var span = el('span', '', items[i][0]);
      span.appendChild(el('b', '', items[i][1]));
      box.appendChild(span);
    }
    return box;
  }
  function fillServer(body) {
    var s = serverData || {};
    var rows = [['Температура процессора', show(s.temp, ' °C')], ['Загрузка процессора', show(s.cpu, '%')], ['Занято памяти', show(s.mem, '%')],
      ['Свободно на диске', s.diskFree === null || s.diskFree === undefined ? '—' : s.diskFree + ' из ' + s.diskTotal + ' ГБ'],
      ['Работает без перезагрузки', since(s.uptime)], ['Потребление', 'розетка не сообщает']];
    for (var i = 0; i < rows.length; i++) {
      var r = el('div', 'info', '');
      r.appendChild(el('span', '', rows[i][0]));
      r.appendChild(el('b', '', rows[i][1]));
      body.appendChild(r);
    }
  }

  // ----- Экран домашнего компьютера на телевизоре -----
  var castState = {};
  var castTimer = null;
  function tvKey(dev) { return /кухн/i.test(dev.name) ? 'kitchen' : /спальн/i.test(dev.name) ? 'bedroom' : ''; }
  function castBusy() {
    for (var k in castState) if (castState[k] && castState[k].state !== 'off') return true;
    return false;
  }
  function loadCast() {
    clearTimeout(castTimer);
    getJson('/api/homescreen').then(function (r) {
      if (!r.ok || !r.data) return;
      castState = r.data;
      layoutSmart();
      // опрашиваем только пока идёт запуск или трансляция
      if (castBusy() && !document.hidden && byId('panelSmart').className.indexOf('is-active') !== -1) castTimer = setTimeout(loadCast, 2500);
    }).catch(function () {});
  }
  function cast(tv, stop) {
    castState[tv] = { state: stop ? 'off' : 'starting', error: '' };
    layoutSmart();
    postJson('/api/homescreen/' + (stop ? 'stop' : 'start'), { tv: tv }).then(function (r) {
      if (!r.ok) throw new Error((r.data && r.data.error) || '');
      clearTimeout(castTimer);
      castTimer = setTimeout(loadCast, stop ? 500 : 2000);
    }).catch(function (e) {
      castState[tv] = { state: 'off', error: e && e.message && e.message !== 'network' ? e.message : 'Служба трансляции не отвечает' };
      layoutSmart();
    });
  }
  function castAct(dev) {
    var tv = tvKey(dev);
    var s = castState[tv] || { state: 'off', error: '' };
    var label = s.state === 'on' ? 'Остановить трансляцию' : s.state === 'starting' ? 'Запускаю… (отменить)' : 'Транслировать экран';
    var out = [act([button(s.state === 'off' ? '' : 'is-sel', label, function () { cast(tv, s.state !== 'off'); })])];
    if (s.error) out.push(el('div', 'cast__error', s.error));
    return out;
  }

  var COFFEE = { cappuccino: 'Капучино', espresso: 'Эспрессо', double_espresso: 'Двойной эспрессо', americano: 'Американо', latte: 'Латте' };
  function isCoffee(dev) { return /кофе/i.test(dev.name); }
  function coffeeSelect(extras) {
    for (var i = 0; i < extras.length; i++) if (extras[i].domain === 'select' && extras[i].options && /кофе$/i.test(extras[i].name)) return extras[i];
    return null;
  }
  // сначала выбираем напиток, потом включаем кофеварку; уже включённую не трогаем
  function brew(dev, sel, drink) {
    ask('Чашка стоит?', 'Кофеварка начнёт готовить: ' + (COFFEE[drink] || drink).toLowerCase() + '.', 'Сделать', function () {
      note('Отправляю…');
      smartBusyUntil = Date.now() + 4000;
      postJson('/api/smart/set', { id: sel.id, action: 'option', value: drink }).then(function (r) {
        if (!r.ok) throw new Error('bad');
        if (!dev.on) setTimeout(function () { send('/api/smart/toggle', { id: dev.id }, 'Кофеварка не ответила'); }, 1200);
        else note('Кофеварка уже включена, напиток выбран');
      }).catch(function () { note('Кофеварка не ответила'); });
    });
  }
  function act(children) {
    var box = el('div', 'act');
    for (var i = 0; i < children.length; i++) box.appendChild(children[i]);
    return box;
  }
  function pick(label, selected, onTap) { return button(selected ? 'is-sel' : '', label, onTap); }
  function nudge(dev, action, current, step, min, max) {
    var value = current === null || current === undefined ? null : Number(current);
    var out = el('span', 'act__value', value === null ? '—' : value + '%');
    var timer = null;
    function move(dir) {
      value = Math.min(max, Math.max(min, value === null ? (dir > 0 ? 50 : min) : value + dir * step));
      out.textContent = value + '%';
      smartBusyUntil = Date.now() + 2000;
      clearTimeout(timer);
      timer = setTimeout(function () { set(dev.id, action, value); }, 700);
    }
    return act([button('', '−', function () { move(-1); }), out, button('', '+', function () { move(1); })]);
  }
  function quick(dev, extras) {
    var c = dev.controls || {};
    var off = dev.state === 'unavailable';
    var out = [];
    if (dev.domain === 'media_player') {
      if (!off && c.volume !== undefined) out.push(nudge(dev, 'volume', c.volume, 5, 0, 100));
      if (tvKey(dev)) out = out.concat(castAct(dev));
      return out;
    }
    if (isServer(dev)) { out.push(serverStats()); return out; }
    if (off) return out;
    if (isCoffee(dev)) {
      var sel = coffeeSelect(extras);
      if (!sel) return out;
      // двойного капучино кофеварка не умеет — закреплён обычный
      var both = [];
      if (sel.options.indexOf('cappuccino') !== -1) both.push(button('is-sel', 'Капучино', function () { brew(dev, sel, 'cappuccino'); }));
      both.push(button('', 'Выбрать', function () { openSheet('drinks:' + dev.id); }));
      out.push(act(both));
    } else if (dev.domain === 'light') {
      if (c.brightness !== undefined) out.push(nudge(dev, 'brightness', c.brightness, 10, 1, 100));
      if (c.kelvin) {
        var k = Number(c.kelvin.value) || 0;
        var tone = function (label, v, lo, hi) { return pick(label, dev.on && k >= lo && k < hi, function () { set(dev.id, 'kelvin', Math.min(c.kelvin.max, Math.max(c.kelvin.min, v))); }); };
        out.push(act([tone('Тёплый', 2700, 1, 3500), tone('Белый', 4500, 3500, 5500), tone('Холод', 6500, 5500, 99999)]));
      }
    } else if (dev.domain === 'fan') {
      if (c.speed) {
        var step = c.speed.step || 25;
        var range = el('input', '');
        range.type = 'range';
        range.min = step;
        range.max = 100;
        range.step = step;
        range.value = dev.on && c.speed.value ? c.speed.value : step;
        var shown = el('span', 'act__value', range.value + '%');
        range.oninput = function () { shown.textContent = range.value + '%'; smartBusyUntil = Date.now() + 2000; };
        range.onchange = function () { set(dev.id, 'speed', Number(range.value)); };
        out.push(act([range, shown]));
      }
      if (c.oscillating !== undefined) out.push(act([pick('Поворот', c.oscillating, function () { set(dev.id, 'oscillate', !c.oscillating); })]));
    } else if (dev.domain === 'humidifier' && c.modes) {
      var names = { auto: 'Авто', low: 'Тихо', medium: 'Средне', high: 'Сильно' };
      var buttons = [];
      for (var j = 0; j < c.modes.length; j++) {
        (function (m) { buttons.push(pick(names[m] || m, c.mode === m, function () { set(dev.id, 'mode', m); })); })(c.modes[j]);
      }
      out.push(act(buttons));
    }
    return out;
  }

  function stateLine(dev, extras) {
    if (dev.state === 'unavailable') return 'не в сети';
    var a = /а$/i.test(String(dev.name).split(' ')[0]) ? 'а' : '';
    var text = dev.on ? 'включ' + (a ? 'ена' : 'ён') : 'выключен' + a;
    var c = dev.controls || {};
    if (dev.on && dev.domain === 'light' && c.brightness) text += ' · ' + c.brightness + '%';
    if (dev.domain === 'humidifier' && smartData.climate && smartData.climate.hum !== undefined) text += ' · ' + fmtRoomHum(smartData.climate.hum);
    return text;
  }

  function deviceTile(dev, extras) {
    var off = dev.state === 'unavailable';
    var tile = el('div', 'dtile' + (dev.on && !off ? ' is-on' : '') + (off && !tvKey(dev) ? ' is-off' : ''));
    var top = el('div', 'dtile__top');
    var pic = el('span', 'dtile__icon');
    pic.innerHTML = icon(dev);
    top.appendChild(pic);
    var text = el('div', 'dtile__text');
    text.appendChild(el('b', '', String(dev.name || dev.id).replace('Телевизор', 'ТВ')));
    text.appendChild(el('small', '', stateLine(dev, extras)));
    top.appendChild(text);
    if (isServer(dev)) {
      if (!off) top.appendChild(button('dtile__set', dev.on ? 'Выключить' : 'Включить', function (e) { e.stopPropagation(); toggle(dev); }));
    } else if (hasSettings(dev, extras)) {
      top.appendChild(button('dtile__set', 'Ещё', function (e) { e.stopPropagation(); openSheet(dev.id); }));
    }
    tile.appendChild(top);
    var acts = quick(dev, extras);
    if (acts.length) {
      var area = el('div', 'dtile__acts');
      area.onclick = function (e) { e.stopPropagation(); };
      for (var i = 0; i < acts.length; i++) area.appendChild(acts[i]);
      tile.appendChild(area);
    }
    tile.onclick = function () { if (isServer(dev)) openSheet(dev.id); else if (!off) toggle(dev); };
    return tile;
  }

  function climate(title, c) {
    var box = el('div', 'sbox sbox--clim');
    box.appendChild(el('h4', '', title));
    function value(v, fmt, low, high, lowText, highText) {
      var has = v !== null && v !== undefined && isFinite(Number(v));
      var wrap = el('div', 'sval');
      wrap.appendChild(el('b', '', has ? fmt(v) : '—'));
      var bad = has && (Number(v) < low || Number(v) > high);
      wrap.appendChild(el('span', 'tag' + (has ? (bad ? ' tag--warn' : ' tag--ok') : ''),
        !has ? 'нет датчика' : Number(v) < low ? lowText : Number(v) > high ? highText : 'норма'));
      box.appendChild(wrap);
    }
    value(c.temp, fmtRoomTemp, 20, 25, 'холодно', 'жарко');
    value(c.hum, fmtRoomHum, 40, 60, 'сухо', 'влажно');
    return box;
  }

  function layoutSmart() {
    var box = byId('smartBox');
    var data = smartData;
    if (!data || byId('panelSmart').className.indexOf('is-active') === -1) return;
    var portrait = window.innerHeight > window.innerWidth;
    box.innerHTML = '';
    var i, j;

    // «Север» — другой дом. Часть сценариев скрыта только на этой странице.
    var HIDDEN = { 'авария': 1, 'баланс влажности': 1, 'очистка': 1 };
    var top = el('div', 'stop');
    var c = data.climate || {};
    var room = climate('Комната', c), north = climate('Север', c.north || {});
    if (portrait) { room.style.width = north.style.width = '0'; room.style.flex = north.style.flex = '1 1 0'; north.style.marginRight = '0'; }
    top.appendChild(room);
    top.appendChild(north);
    var sc = el('div', 'sbox sbox--sc');
    if (portrait) { sc.style.flex = 'none'; sc.style.width = '100%'; sc.style.marginRight = '0'; }
    sc.appendChild(el('h4', '', 'Сценарии'));
    var scRow = el('div', 'screen');
    var list = data.scenarios || [];
    for (i = 0; i < list.length; i++) {
      var key = String(list[i].name || '').toLowerCase().replace(/ё/g, 'е');
      if (HIDDEN[key]) continue;
      (function (s, name) {
        scRow.appendChild(button('pill', '▶ ' + name, function () { send('/api/smart/scenario', { id: s.id }, 'Сценарий не запустился'); }));
      })(list[i], key === 'световой будильник' ? 'Будильник' : list[i].name || 'Сценарий');
    }
    sc.appendChild(scRow);
    top.appendChild(sc);
    box.appendChild(top);

    var devs = data.devices || [];
    var used = {};
    var rooms = {}, order = [];
    mainsById = {};
    for (i = 0; i < devs.length; i++) {
      if (used[devs[i].id]) continue;
      var extras = [];
      for (j = 0; j < devs.length; j++) {
        if (i !== j && devs[j].place === devs[i].place && String(devs[j].name).indexOf(devs[i].name + ' ') === 0 &&
            /^(switch|select|number)$/.test(devs[j].domain)) { extras.push(devs[j]); used[devs[j].id] = true; }
      }
      mainsById[devs[i].id] = [devs[i], extras];
    }
    for (i = 0; i < devs.length; i++) {
      var d = devs[i];
      if (used[d.id] || !mainsById[d.id]) continue;
      // телевизоры в Яндексе без комнаты — берём из названия
      var place = d.place || (/кухн/i.test(d.name) ? 'Кухня' : /спальн/i.test(d.name) ? 'Спальня' : 'Другое');
      if (!rooms[place]) { rooms[place] = []; order.push(place); }
      rooms[place].push(mainsById[d.id]);
    }
    var RANK = { 'Комната': 0, 'Кухня': 1, 'Спальня': 2, 'Север': 9 };
    order.sort(function (a, b) {
      var x = RANK[a] === undefined ? 5 : RANK[a], y = RANK[b] === undefined ? 5 : RANK[b];
      return x - y || (a < b ? -1 : 1);
    });
    // порядок как на макете: увлажнитель, вентилятор, лампочка, сервер
    function weight(item) { var d = item[0]; return isServer(d) ? 3 : d.domain === 'humidifier' ? 0 : d.domain === 'fan' ? 1 : d.domain === 'media_player' ? 4 : 2; }
    for (var r in rooms) rooms[r].sort(function (a, b) { return weight(a) - weight(b); });
    function group(name, items, grow, titled) {
      var g = el('div', 'sroom');
      g.style.flex = grow + ' ' + grow + ' 0';
      if (titled) g.appendChild(el('h4', '', name));
      var tiles = el('div', 'dtiles');
      for (var n = 0; n < items.length; n++) tiles.appendChild(deviceTile(items[n][0], items[n][1]));
      g.appendChild(tiles);
      return g;
    }
    function line(groups) {
      var r = el('div', 'srow');
      for (var n = 0; n < groups.length; n++) r.appendChild(groups[n]);
      box.appendChild(r);
    }
    if (!order.length) return;
    if (!portrait) {
      line([group(order[0], rooms[order[0]], rooms[order[0]].length, true)]);
      var rest = [];
      for (i = 1; i < order.length; i++) rest.push(group(order[i], rooms[order[i]], rooms[order[i]].length, true));
      if (rest.length) line(rest);
    } else {
      var single = [];
      var flush = function () { if (single.length) { line(single); box.lastChild.style.flex = '1 1 40px'; single = []; } };
      for (i = 0; i < order.length; i++) {
        var items = rooms[order[i]];
        if (items.length === 1) {
          single.push(group(order[i], items, 1, true));
          if (single.length === 2) flush();
          continue;
        }
        flush();
        var g = group(order[i], items.slice(0, 2), 1, true);
        var rows = 1;
        for (j = 2; j < items.length; j += 2) {
          var more = group(order[i], items.slice(j, j + 2), 1, false).firstChild;
          more.style.marginTop = '8px';
          g.appendChild(more);
          rows++;
        }
        line([g]);
        box.lastChild.style.flex = rows + ' ' + rows + ' ' + (40 + 8 * (rows - 1)) + 'px';
      }
      flush();
    }
    if (sheetId) fillSheet();
  }

  function loadSmart(keepNote) {
    getJson('/api/smart').then(function (r) {
      if (!r.ok || !r.data) throw new Error((r.data && r.data.error) || 'Не отвечает');
      var data = r.data;
      renderRoom(data.configured ? data.climate : null);
      if (!data.configured) { note('Умный дом не настроен'); return; }
      smartData = data;
      var sig = JSON.stringify([data.devices, data.scenarios, data.climate]);
      if (sig !== smartSig && Date.now() > smartBusyUntil) { smartSig = sig; layoutSmart(); }
      if (!keepNote) note('');
    }).catch(function () { note('Нет связи с умным домом'); });
  }

  // ----- Вкладки, тема, запуск -----
  function onMain() { return byId('panelMain').className.indexOf('is-active') !== -1; }
  var TABS = { main: ['panelMain', 'tabMain'], smart: ['panelSmart', 'tabSmart'], mon: ['panelMon', 'tabMon'], proj: ['panelProj', 'tabProj'] };
  function showPanel(name) {
    if (!TABS[name]) name = 'main';
    for (var k in TABS) {
      byId(TABS[k][0]).className = 'panel' + (k === name ? ' is-active' : '');
      byId(TABS[k][1]).className = 'tab' + (k === name ? ' is-active' : '');
    }
    try { localStorage.setItem('home-tab', name); } catch (e) {}
    closeSheet();
    closeConfirm();
    // камера играет только на открытой вкладке: бережём память и батарею
    if (name === 'main') { layoutMain(); loadCameras(); }
    else { stopVideo(); videoStartedAt = 0; leavePc(); }
    if (name === 'smart') { layoutSmart(); loadSmart(); loadServer(); loadCast(); }
    if (name === 'mon') loadMonitor();
  }
  function leavePc() {
    if (byId('cameraSelect').value !== 'pc') return;
    stopPc('');
    byId('cameraSelect').selectedIndex = 0;
    byId('archiveSelect').style.display = '';
    byId('cameraFull').style.display = '';
    byId('cameraSound').style.display = '';
    cameraListSig = '';
    byId('cameraSelect').innerHTML = '';
  }

  function setTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
  }

  function bindSwipe() {
    var ORDER = ['main', 'smart', 'mon', 'proj'];
    var x = 0, y = 0, dir = '', scroller = null, skip = false;
    function inside(node, cls) {
      while (node && node !== document.body) {
        if (node.className && String(node.className).indexOf(cls) !== -1) return node;
        node = node.parentNode;
      }
      return null;
    }
    document.addEventListener('touchstart', function (e) {
      var t = e.touches[0];
      x = t.clientX; y = t.clientY; dir = '';
      skip = !byId('ph').hidden || !byId('menu').hidden || !byId('sheet').hidden || !byId('confirm').hidden || e.touches.length > 1 || /^(SELECT|INPUT|VIDEO)$/.test(e.target.tagName);
      scroller = inside(e.target, 'sheet');
      if (scroller && scroller.scrollHeight <= scroller.clientHeight) scroller = null;
    });
    document.addEventListener('touchmove', function (e) {
      var t = e.touches[0];
      var dx = t.clientX - x, dy = t.clientY - y;
      if (!dir) dir = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
      // страница не тянется вверх-вниз; листается только длинная панель настроек
      if (e.target.type !== 'range' && !(scroller && dir === 'y')) e.preventDefault();
    }, { passive: false });
    document.addEventListener('touchend', function (e) {
      var t = e.changedTouches[0];
      var dx = t.clientX - x, dy = t.clientY - y;
      if (skip || Math.abs(dx) < 90 || Math.abs(dx) < Math.abs(dy) * 2) return;
      var now = 0;
      for (var i = 0; i < ORDER.length; i++) if (byId(TABS[ORDER[i]][0]).className.indexOf('is-active') !== -1) now = i;
      var next = now + (dx < 0 ? 1 : -1);
      if (next >= 0 && next < ORDER.length) showPanel(ORDER[next]);
    });
  }

  function init() {
    bindSwipe();
    bindPhotos();
    byId('sheetClose').onclick = closeSheet;
    byId('sheet').onclick = function (e) { if (e.target === byId('sheet')) closeSheet(); };
    byId('confirmNo').onclick = closeConfirm;
    byId('confirmYes').onclick = function () { var action = confirmAction; closeConfirm(); if (action) action(); };
    bindMenu();
    var theme = 'dark', panel = 'main';
    try { theme = localStorage.getItem('theme') || 'dark'; panel = localStorage.getItem('home-tab') || 'main'; } catch (e) {}
    setTheme(theme);
    byId('themeBtn').onclick = function () {
      var next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
      try { localStorage.setItem('theme', next); } catch (e) {}
      setTheme(next);
    };
    byId('tabProj').onclick = function () { showPanel('proj'); };
    // DvAI, как в обычном Home, только владельцу
    getJson('/api/me').then(function (r) { var admin = !!(r.data && r.data.user === 'admin');
      var links = document.querySelectorAll('.app--admin');
      for (var i = 0; i < links.length; i++) links[i].hidden = !admin;
      byId('appDvai').hidden = !admin; }).catch(function () {});
    byId('tabMain').onclick = function () { showPanel('main'); };
    byId('tabSmart').onclick = function () { showPanel('smart'); };
    byId('tabMon').onclick = function () { showPanel('mon'); };
    byId('pcRetry').onclick = startPc;
    byId('rhW100').onclick = function () { rhSend('/api/redhead/quick/water', { ml: 100 }); };
    byId('rhW250').onclick = function () { rhSend('/api/redhead/quick/water', { ml: 250 }); };
    byId('rhW500').onclick = function () { rhSend('/api/redhead/quick/water', { ml: 500 }); };
    byId('rhForm').onsubmit = function () {
      var input = byId('rhInput'), text = input.value.replace(/^\s+|\s+$/g, '');
      if (text.length > 1) rhSend('/api/redhead/quick/food', { text: text }, function () { input.value = ''; });
      input.blur();
      return false;
    };
    byId('rhInput').onblur = function () { window.scrollTo(0, 0); };
    byId('cameraVideo').addEventListener('loadedmetadata', function () {
      var v = byId('cameraVideo');
      if (v.videoWidth && v.videoHeight) { camRatio = v.videoHeight / v.videoWidth; layoutMain(); }
    });
    bindCameraControls();
    updateClock();
    loadWeather();
    loadMonitor();
    loadSmart();
    loadRh();
    showPanel(panel);

    setInterval(updateClock, 10000);
    setInterval(loadWeather, 15 * 60 * 1000);
    setInterval(function () { if (!document.hidden) loadSmart(); }, 60000);
    setInterval(function () { if (!document.hidden && byId('panelSmart').className.match('is-active')) loadServer(); }, 10000);
    setInterval(function () { if (!document.hidden && !byId('panelSmart').className.match('is-active')) loadMonitor(); }, 120000);
    setInterval(function () { if (!document.hidden && onMain()) loadRh(); }, 300000);
    setInterval(function () { if (!videoOk && !document.hidden && onMain()) loadCameras(); }, 10000);
    window.addEventListener('resize', function () { layoutMain(); layoutSmart(); });
    document.addEventListener('visibilitychange', function () {
      var v = byId('cameraVideo');
      if (document.hidden) { v.pause(); leavePc(); return; }
      if (videoOk && !archiveFrom) { videoOk = false; videoWantedId = ''; }
      if (onMain()) loadCameras();
      loadSmart();
    });
  }

  function bindCameraControls() {
    var sel = byId('cameraSelect');
    var arc = byId('archiveSelect');
    var video = byId('cameraVideo');
    function restart() { stopVideo(); cameraBusy = false; loadCameras(); }
    sel.onchange = function () {
      var pc = sel.value === 'pc';
      arc.style.display = pc ? 'none' : '';
      byId('cameraFull').style.display = pc ? 'none' : '';
      byId('cameraSound').style.display = pc ? 'none' : '';
      byId('cameraDoor').style.display = pc ? 'none' : '';
      if (pc) { startPc(); return; }
      stopPc('');
      try { localStorage.setItem('rl.home.camera', sel.value); } catch (e) {}
      restart();
    };
    arc.onchange = function () {
      archiveHours = Number(arc.value) || 0;
      archiveFrom = archiveHours ? Math.floor(Date.now() / 1000) - archiveHours * 3600 : 0;
      restart();
    };
    var snd = byId('cameraSound');
    function soundLabel() { snd.textContent = video.muted ? 'Звук выкл' : 'Звук вкл'; }
    snd.onclick = function () { video.muted = !video.muted; soundLabel(); };
    video.addEventListener('volumechange', soundLabel);
    // Дверь подъезда: два нажатия. Под home работает только на привязанном iPad (проверяет сервер).
    var door = byId('cameraDoor');
    var doorArm = 0, doorBusy = false;
    function doorLabel(text, cls) { door.textContent = text; door.className = 'camera__tool camera__door' + (cls ? ' ' + cls : ''); }
    function doorReset() { doorArm = 0; doorLabel('Открыть дверь', ''); }
    door.onclick = function () {
      if (doorBusy) return;
      if (!doorArm) {
        doorLabel('Точно открыть?', 'is-armed');
        doorArm = setTimeout(doorReset, 4000);
        return;
      }
      clearTimeout(doorArm); doorArm = 0;
      doorBusy = true;
      doorLabel('Открываю…', 'is-armed');
      postJson('/api/camera/pc/door', {}).then(function (r) {
        doorBusy = false;
        if (r.ok) doorLabel('Дверь открыта', 'is-ok');
        else if (r.status === 403) doorLabel(r.data && r.data.error === 'это устройство не привязано' ? 'Сначала привяжите iPad' : 'Нет доступа', 'is-bad');
        else doorLabel('Не открылась', 'is-bad');
        doorArm = setTimeout(doorReset, 4000);
      }).catch(function () {
        doorBusy = false;
        doorLabel('Нет связи', 'is-bad');
        doorArm = setTimeout(doorReset, 4000);
      });
    };
    byId('cameraFull').onclick = function () {
      // на iOS 10 весь экран умеет только само видео, через свой плеер
      var go = video.webkitEnterFullscreen || video.requestFullscreen || video.webkitRequestFullscreen;
      try { if (go) go.call(video); } catch (e) {}
    };
    byId('cameraPlay').onclick = function () {
      showPlayButton(false);
      var p = video.play();
      if (p && p.catch) p.catch(function () { showPlayButton(true); });
    };
  }

  init();
})();
