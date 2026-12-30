(function () {
  'use strict';

  var AUTH_URL = 'https://home.redline.surf/auth/?rd=' + encodeURIComponent(location.href);
  var weatherTimer = null;
  var roomTimer = null;
  var smartTimer = null;
  var cameraTimer = null;
  var cameraBusy = false;
  var currentCameraId = '';
  var videoWantedId = '';
  var videoOk = false;
  var cameraListSig = '';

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
    var t = byId('roomTemp');
    var h = byId('roomHum');
    var note = byId('roomNote');
    var title = byId('roomTitle');
    var hasTemp = climate && isFinite(Number(climate.temp));
    var hasHum = climate && isFinite(Number(climate.hum));
    if (t) t.textContent = hasTemp ? fmtRoomTemp(climate.temp) : '—';
    if (h) h.textContent = hasHum ? fmtRoomHum(climate.hum) : '—';
    if (note) note.textContent = (hasTemp || hasHum) ? '' : 'нет данных';
    if (title && climate && climate.room) title.textContent = climate.room;
  }
  function loadRoom() {
    getJson('/api/smart').then(function (r) {
      if (r.status === 401) { goAuth(); return; }
      if (r.status === 403) { hideCard('roomCard'); return; }
      if (!r.ok || !r.data) { renderRoom(null); return; }
      var data = r.data;
      if (data.climate && data.climate.room) {
        var title = byId('roomTitle');
        if (title) title.textContent = data.climate.room;
      }
      if (!data.configured || !data.climate) { renderRoom(null); return; }
      renderRoom(data.climate);
    }).catch(function () { renderRoom(null); });
  }

  function hideCard(id) {
    var el = byId(id);
    if (el) el.style.display = 'none';
  }

  function setSmartNote(text) {
    var el = byId('smartNote');
    if (el) el.textContent = text || '';
  }

  function showSmartEmpty(text) {
    var el = byId('smartEmpty');
    var body = byId('smartBody');
    if (el) { el.textContent = text || ''; el.className = 'smart-empty' + (text ? ' is-show' : ''); }
    if (body) body.style.display = text ? 'none' : '';
  }

  function smartStateText(dev) {
    if (dev && dev._err) return dev._err;
    if (dev && dev.state === 'unavailable') return dev.tv ? 'Выключен · включите пультом' : 'Не в сети';
    if (dev && dev.on) return 'Включено';
    return 'Выключено';
  }

  function makeSmartButton(name, stateText, on, disabled, badge) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'smart-item' + (on ? ' is-on' : '');
    if (disabled) btn.disabled = true;
    var nameEl = document.createElement('span');
    nameEl.className = 'smart-item__name';
    nameEl.textContent = name;
    var stateEl = document.createElement('span');
    stateEl.className = 'smart-item__state';
    stateEl.textContent = stateText;
    var badgeEl = document.createElement('span');
    badgeEl.className = 'smart-item__badge';
    badgeEl.textContent = badge || (on ? 'Вкл' : 'Выкл');
    btn.appendChild(nameEl);
    btn.appendChild(stateEl);
    btn.appendChild(badgeEl);
    return { btn: btn, stateEl: stateEl, badgeEl: badgeEl, nameEl: nameEl };
  }

  function renderScenarios(list) {
    var box = byId('smartScenarios');
    var block = byId('smartScenariosBlock');
    if (!box) return;
    box.innerHTML = '';
    if (!list || !list.length) {
      if (block) block.style.display = 'none';
      return;
    }
    if (block) block.style.display = '';
    for (var i = 0; i < list.length; i++) {
      (function (sc) {
        var ui = makeSmartButton(sc.name || 'Сценарий', sc.off ? 'Автозапуск выключен' : 'Нажмите, чтобы запустить', false, false, 'Пуск');
        ui.btn.onclick = function () {
          if (ui.btn.disabled) return;
          ui.btn.disabled = true;
          ui.btn.className += ' is-busy';
          ui.stateEl.textContent = 'Запускаю…';
          postJson('/api/smart/scenario', { id: sc.id }).then(function (r) {
            if (r.status === 401) { goAuth(); return; }
            if (r.status === 403) { hideCard('smartCard'); return; }
            ui.stateEl.textContent = r.ok ? 'Запущено' : 'Не получилось';
            if (r.ok) setTimeout(function () { loadSmart(); }, 3000);
          }).catch(function () {
            ui.stateEl.textContent = 'Нет связи';
          }).then(function () {
            setTimeout(function () {
              ui.btn.disabled = false;
              ui.btn.className = 'smart-item';
              ui.badgeEl.textContent = 'Пуск';
              ui.stateEl.textContent = sc.off ? 'Автозапуск выключен' : 'Нажмите, чтобы запустить';
            }, 2500);
          });
        };
        box.appendChild(ui.btn);
      })(list[i]);
    }
  }

  function renderDevices(devices) {
    var box = byId('smartDevices');
    if (!box) return;
    box.innerHTML = '';
    if (!devices || !devices.length) {
      return;
    }
    for (var i = 0; i < devices.length; i++) {
      (function (dev) {
        var on = !!dev.on;
        var unavailable = dev.state === 'unavailable';
        var ui = makeSmartButton(dev.name || dev.id, smartStateText(dev), on, unavailable, on ? 'Вкл' : 'Выкл');
        function sync() {
          var isOn = !!dev.on;
          ui.btn.className = 'smart-item' + (isOn ? ' is-on' : '') + (dev.state === 'unavailable' ? '' : '');
          if (dev.state === 'unavailable') ui.btn.disabled = true;
          ui.stateEl.textContent = smartStateText(dev);
          ui.badgeEl.textContent = (dev.state === 'unavailable') ? '—' : (isOn ? 'Вкл' : 'Выкл');
        }
        ui.btn.onclick = function () {
          if (dev.state === 'unavailable' || ui.btn.disabled) return;
          ui.btn.disabled = true;
          ui.btn.className = ui.btn.className + ' is-busy';
          var prevOn = !!dev.on;
          var prevState = dev.state;
          dev.on = !prevOn;
          dev.state = dev.on ? 'on' : 'off';
          sync();
          ui.btn.disabled = true;
          postJson('/api/smart/toggle', { id: dev.id }).then(function (r) {
            if (r.status === 401) { goAuth(); return; }
            if (r.status === 403) { hideCard('smartCard'); return; }
            if (!r.ok) throw new Error('toggle');
            dev._err = '';
            return loadSmart(true);
          }).catch(function () {
            dev.on = prevOn;
            dev.state = prevState;
            dev._err = 'Не ответил';
            sync();
            setTimeout(function () { dev._err = ''; sync(); }, 4000);
          }).then(function () {
            ui.btn.disabled = (dev.state === 'unavailable');
            if (dev.state !== 'unavailable') sync();
          });
        };
        box.appendChild(ui.btn);
      })(devices[i]);
    }
  }

  function loadSmart(silent) {
    if (!silent) setSmartNote('');
    return getJson('/api/smart').then(function (r) {
      if (r.status === 401) { goAuth(); return; }
      if (r.status === 403) { hideCard('smartCard'); hideCard('roomCard'); return; }
      if (!r.ok || !r.data) {
        if (!silent) setSmartNote('не отвечает');
        return;
      }
      var data = r.data;
      // room card can also use climate
      if (data.climate) {
        if (data.climate.room) {
          var title = byId('roomTitle');
          if (title) title.textContent = data.climate.room;
        }
        renderRoom(data.configured ? data.climate : null);
      }
      if (!data.configured) {
        renderScenarios([]);
        renderDevices([]);
        showSmartEmpty('Умный дом не настроен');
        return;
      }
      showSmartEmpty('');
      setSmartNote('');
      renderScenarios(data.scenarios || []);
      renderDevices(data.devices || []);
      if ((!data.devices || !data.devices.length) && (!data.scenarios || !data.scenarios.length)) {
        showSmartEmpty('Устройства не найдены');
      }
    }).catch(function () {
      if (!silent) setSmartNote('нет связи');
    });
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
    var key = String(id);
    if (videoWantedId === key && videoOk) return;
    videoWantedId = key;
    videoOk = false;
    if (frame) frame.className = frame.className.replace(/\s*is-ready/g, '').replace(/\s*has-error/g, '');
    showPlayButton(false);
    setCameraStatus('Подключаем видео…', false);
    var src = '/api/camera/' + encodeURIComponent(key) + '/live.m3u8';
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
      setCameraStatus('В эфире', false);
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
    if (sel && sel.value) wanted = sel.value;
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
    if (wrap) wrap.style.display = cameras.length > 1 ? '' : 'none';
  }

  function loadCameras() {
    if (cameraBusy) return;
    cameraBusy = true;
    getJson('/api/camera').then(function (r) {
      if (r.status === 401) { goAuth(); return; }
      if (r.status === 403) { hideCard('cameraCard'); return; }
      var data = r.data || {};
      if (r.status === 503 || data.error === 'not logged in') {
        stopVideo();
        setCameraStatus('Камера не подключена', true);
        var title = byId('cameraTitle');
        if (title) title.textContent = 'Камера';
        return;
      }
      if (!r.ok || !data.cameras || !data.cameras.length) {
        if (!videoOk) setCameraStatus('Камера недоступна', true);
        return;
      }
      var cameras = data.cameras;
      fillCameraSelect(cameras);
      var cam = selectedCamera(cameras);
      if (!cam) return;
      var sel = byId('cameraSelect');
      if (sel && sel.value !== String(cam.id)) sel.value = String(cam.id);
      currentCameraId = String(cam.id);
      var titleEl = byId('cameraTitle');
      if (titleEl) titleEl.textContent = 'Камера · ' + cameraLabel(cam, 0);
      startCameraVideo(currentCameraId);
    }).catch(function () {
      if (!videoOk) setCameraStatus('Нет связи с сервером', true);
    }).then(function () { cameraBusy = false; });
  }

  function bindCameraControls() {
    var sel = byId('cameraSelect');
    var play = byId('cameraPlay');
    var video = byId('cameraVideo');
    if (sel) {
      sel.onchange = function () {
        try { localStorage.setItem('rl.home.camera', sel.value); } catch (e) {}
        currentCameraId = sel.value;
        stopVideo();
        loadCameras();
      };
    }
    if (play) {
      play.onclick = function () {
        var v = byId('cameraVideo');
        if (!v) return;
        showPlayButton(false);
        var p;
        try {
          p = v.play();
          if (p && p.catch) p.catch(function () {
            showPlayButton(true);
            setCameraStatus('Не удалось запустить видео', true);
          });
        } catch (e) {
          showPlayButton(true);
          setCameraStatus('Не удалось запустить видео', true);
        }
      };
    }
    if (video) {
      video.onclick = function () {
        if (video.paused) {
          try { video.play(); } catch (e) {}
        }
      };
    }
  }
  function init() {
    updateClock();
    setInterval(updateClock, 10000);
    bindCameraControls();
    loadWeather();
    loadSmart(false);
    loadCameras();

    weatherTimer = setInterval(loadWeather, 15 * 60 * 1000);
    roomTimer = setInterval(loadRoom, 5 * 60 * 1000);
    smartTimer = setInterval(function () { loadSmart(true); }, 30000);
    cameraTimer = setInterval(function () {
      if (!videoOk) loadCameras();
    }, 3000);
    if (typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', function () {
        if (document.hidden) {
          var v = byId('cameraVideo');
          if (v && videoOk) { try { v.pause(); } catch (e) {} }
        } else if (videoWantedId) {
          var v2 = byId('cameraVideo');
          if (v2) { try { v2.play(); } catch (e2) {} }
        } else {
          loadCameras();
        }
      });
    }

    loadRoom();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
