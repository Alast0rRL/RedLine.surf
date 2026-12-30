(function () {
  'use strict';

  var loginView = document.getElementById('view-login');
  var mfaView = document.getElementById('view-mfa');
  var enrollView = document.getElementById('view-enroll');
  var loginInput = document.getElementById('login');
  var pinInput = document.getElementById('pin');
  var loginBtn = document.getElementById('login-btn');
  var loginError = document.getElementById('login-error');
  var mfaLead = document.getElementById('mfa-lead');
  var mfaNumber = document.getElementById('mfa-number');
  var mfaStatus = document.getElementById('mfa-status');
  var mfaError = document.getElementById('mfa-error');
  var mfaCodeWrap = document.getElementById('mfa-code-wrap');
  var totpPane = document.getElementById('totp-pane');
  var backupPane = document.getElementById('backup-pane');
  var totpInput = document.getElementById('totp-code');
  var backupInput = document.getElementById('backup-code');
  var totpBtn = document.getElementById('totp-btn');
  var backupBtn = document.getElementById('backup-btn');
  var modeTotp = document.getElementById('mode-totp');
  var modeBackup = document.getElementById('mode-backup');
  var mfaBack = document.getElementById('mfa-back');
  var enrollBack = document.getElementById('enroll-back');

  var pollTimer = null;
  var busy = false;

  function show(view) {
    loginView.hidden = view !== 'login';
    mfaView.hidden = view !== 'mfa';
    enrollView.hidden = view !== 'enroll';
  }

  function setError(el, msg) { el.textContent = msg || ''; }

  function target() {
    var rd = '';
    try { rd = new URLSearchParams(location.search).get('rd') || ''; } catch (e) { rd = ''; }
    try {
      var u = new URL(rd);
      var host = String(u.hostname || '').toLowerCase();
      var suf = '.redline.surf';
      if (u.protocol === 'https:' && (host === 'redline.surf' || host.slice(-suf.length) === suf)) {
        return u.href;
      }
    } catch (e2) {}
    return 'https://home.redline.surf/lite/';
  }

  function goTarget() { location.replace(target()); }

  function getJson(url) {
    return fetch(url, {
      method: 'GET',
      credentials: 'same-origin',
      headers: { 'accept': 'application/json' }
    }).then(function (res) {
      return res.text().then(function (text) {
        var data = null;
        try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
        return { res: res, data: data };
      });
    });
  }

  function postJson(url, body) {
    return fetch(url, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', 'x-home': '1' },
      body: JSON.stringify(body)
    }).then(function (res) {
      return res.text().then(function (text) {
        var data = null;
        try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
        return { res: res, data: data };
      });
    });
  }

  function errMsg(data, fallback) {
    if (data && typeof data.error === 'string' && data.error) return data.error;
    return fallback;
  }

  function setBusy(btn, on, text) {
    btn.disabled = !!on;
    if (on) {
      btn.setAttribute('data-label', btn.textContent);
      btn.textContent = text;
    } else {
      var old = btn.getAttribute('data-label');
      if (old) btn.textContent = old;
      btn.removeAttribute('data-label');
    }
  }

  function stopPoll() { if (pollTimer) { clearInterval(pollTimer); pollTimer = null; } }

  function resetMfa() {
    stopPoll();
    mfaNumber.textContent = '--';
    mfaStatus.textContent = 'Ждём подтверждения…';
    setError(mfaError, '');
    totpInput.value = '';
    backupInput.value = '';
    mfaCodeWrap.hidden = true;
    backupPane.hidden = true;
    totpPane.hidden = false;
    modeTotp.className = 'seg__btn is-on';
    modeBackup.className = 'seg__btn';
  }

  function showLogin(msg) {
    resetMfa();
    setError(loginError, msg || '');
    pinInput.value = '';
    busy = false;
    loginBtn.disabled = false;
    show('login');
  }

  function startPoll() {
    stopPoll();
    var tick = function () {
      getJson('/auth/api/mfa/status').then(function (r) {
        var data = r.data || {};
        if (r.res.status === 410 || data.status === 'expired') { showLogin('Время вышло, войдите снова'); return; }
        if (data.status === 'approved') { stopPoll(); goTarget(); return; }
        if (data.status === 'denied') { showLogin('Вход отклонён на телефоне'); return; }
      }).catch(function () {});
    };
    tick();
    pollTimer = setInterval(tick, 2000);
  }

  function showMfa(data) {
    resetMfa();
    mfaNumber.textContent = String(data.number);
    if (data.push) {
      mfaLead.textContent = 'В чате Redline или в RedHead на телефоне нажмите это число.';
      mfaStatus.textContent = 'Ждём подтверждения на телефоне…';
    } else {
      mfaLead.textContent = 'Введите код из приложения-аутентификатора.';
      mfaStatus.textContent = 'Подтверждение через код.';
    }
    mfaCodeWrap.hidden = !data.totp;
    show('mfa');
    startPoll();
  }

  function showEnroll() { resetMfa(); setError(loginError, ''); show('enroll'); }

  function submitLogin() {
    if (busy) return;
    setError(loginError, '');
    var login = String(loginInput.value || '').replace(/^\s+|\s+$/g, '');
    var pin = String(pinInput.value || '');
    if (!login) { setError(loginError, 'Введите логин или номер телефона'); return; }
    if (!/^[0-9]{4,6}$/.test(pin)) { setError(loginError, 'PIN — от 4 до 6 цифр'); return; }
    busy = true;
    setBusy(loginBtn, true, 'Входим…');
    postJson('/auth/api/login', { login: login, pin: pin }).then(function (r) {
      var data = r.data || {};
      if (!r.res.ok) { throw new Error(errMsg(data, 'Не удалось войти')); }
      if (data.ok) { goTarget(); return; }
      if (data.step === 'mfa') { busy = false; setBusy(loginBtn, false); showMfa(data); return; }
      if (data.step === 'enroll') { busy = false; setBusy(loginBtn, false); showEnroll(); return; }
      throw new Error('Неожиданный ответ сервера');
    }).catch(function (e) {
      busy = false;
      setBusy(loginBtn, false);
      setError(loginError, e && e.message ? e.message : 'Нет связи с сервером');
      pinInput.value = '';
    });
  }

  function submitTotp() {
    if (busy) return;
    setError(mfaError, '');
    var code = String(totpInput.value || '').replace(/[^0-9]/g, '');
    totpInput.value = code;
    if (!/^[0-9]{6}$/.test(code)) { setError(mfaError, 'Введите 6 цифр из приложения'); return; }
    busy = true;
    setBusy(totpBtn, true, 'Проверяем…');
    postJson('/auth/api/mfa/totp', { code: code }).then(function (r) {
      var data = r.data || {};
      if (r.res.ok && data.ok) { stopPoll(); goTarget(); return; }
      if (r.res.status === 410) { showLogin('Время вышло, войдите снова'); return; }
      throw new Error(errMsg(data, 'Неверный код'));
    }).catch(function (e) {
      setError(mfaError, e && e.message ? e.message : 'Нет связи с сервером');
      totpInput.value = '';
    }).then(function () { busy = false; setBusy(totpBtn, false); });
  }

  function submitBackup() {
    if (busy) return;
    setError(mfaError, '');
    var code = String(backupInput.value || '').replace(/^\s+|\s+$/g, '');
    if (!code) { setError(mfaError, 'Введите резервный код'); return; }
    busy = true;
    setBusy(backupBtn, true, 'Проверяем…');
    postJson('/auth/api/mfa/backup', { code: code }).then(function (r) {
      var data = r.data || {};
      if (r.res.ok && data.ok) { stopPoll(); goTarget(); return; }
      if (r.res.status === 410) { showLogin('Время вышло, войдите снова'); return; }
      throw new Error(errMsg(data, 'Неверный резервный код'));
    }).catch(function (e) {
      setError(mfaError, e && e.message ? e.message : 'Нет связи с сервером');
      backupInput.value = '';
    }).then(function () { busy = false; setBusy(backupBtn, false); });
  }

  function bind() {
    loginBtn.onclick = submitLogin;
    pinInput.onkeydown = function (e) { e = e || window.event; if (e.keyCode === 13 || e.key === 'Enter') submitLogin(); };
    loginInput.onkeydown = function (e) { e = e || window.event; if (e.keyCode === 13 || e.key === 'Enter') { if (pinInput && pinInput.focus) pinInput.focus(); } };
    totpBtn.onclick = submitTotp;
    backupBtn.onclick = submitBackup;
    totpInput.onkeydown = function (e) { e = e || window.event; if (e.keyCode === 13 || e.key === 'Enter') submitTotp(); };
    backupInput.onkeydown = function (e) { e = e || window.event; if (e.keyCode === 13 || e.key === 'Enter') submitBackup(); };
    modeTotp.onclick = function () { modeTotp.className = 'seg__btn is-on'; modeBackup.className = 'seg__btn'; totpPane.hidden = false; backupPane.hidden = true; setError(mfaError, ''); };
    modeBackup.onclick = function () { modeBackup.className = 'seg__btn is-on'; modeTotp.className = 'seg__btn'; backupPane.hidden = false; totpPane.hidden = true; setError(mfaError, ''); };
    mfaBack.onclick = function () { showLogin(''); };
    enrollBack.onclick = function () { showLogin(''); };
  }

  function init() {
    bind();
    show('login');
    getJson('/auth/api/me').then(function (r) {
      var data = r.data || {};
      if (r.res.ok && data.user) {
        var params;
        try { params = new URLSearchParams(location.search); } catch (e) { params = null; }
        var hasRd = params ? params.has('rd') : false;
        var reauth = params ? (params.get('reauth') === '1') : false;
        if (hasRd && !reauth) { goTarget(); }
      }
    }).catch(function () {});
  }

  if (document.readyState === 'loading') { document.addEventListener('DOMContentLoaded', init); } else { init(); }
})();
