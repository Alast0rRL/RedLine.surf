const $ = (id) => document.getElementById(id);

const el = {
  loading: $('loading'),
  loadingText: $('loading-text'),
  prepareError: $('prepare-error'),
  prepareErrorText: $('prepare-error-text'),
  retryBtn: $('retry-btn'),
  confirm: $('confirm'),
  pushBox: $('push-box'),
  pushNumber: $('push-number'),
  passkeyBtn: $('passkey-btn'),
  totpForm: $('totp-form'),
  totpCode: $('totp-code'),
  totpSubmit: $('totp-submit'),
  confirmError: $('confirm-error'),
  ended: $('ended'),
  endedReason: $('ended-reason'),
  restartBtn: $('restart-btn'),
  live: $('live'),
  remoteVideo: $('remote-video'),
  liveStatus: $('live-status'),
  liveError: $('live-error'),
  soundBtn: $('sound-btn'),
  bindPasskeyBtn: $('bind-passkey-btn'),
  bindStatus: $('bind-status'),
  micBtn: $('mic-btn'),
  camBtn: $('cam-btn'),
  flipBtn: $('flip-btn'),
  endBtn: $('end-btn'),
  localWrap: $('local-wrap'),
  localVideo: $('local-video'),
};

const state = {
  stream: null,
  audioTrack: null,
  videoTrack: null,
  audioPub: null,
  videoPub: null,
  facingMode: 'user',
  micOn: true,
  camOn: true,
  session: null,
  livekitUrl: null,
  stepupId: null,
  lastPasskeyOptions: null,
  beat: null,
  preparedRoom: null,
  room: null,
  approved: false,
  confirmedViaPasskey: false,
  ending: false,
  endSent: false,
  redirecting: false,
  statusTimer: null,
  stateTimer: null,
  beatTimer: null,
  polling: false,
  preparePromise: null,
  failed: false,
  homeTimer: null,
};

function toBase64Url(buf) {
  if (buf == null) return '';
  const bytes = buf instanceof Uint8Array
    ? buf
    : buf instanceof ArrayBuffer
      ? new Uint8Array(buf)
      : new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(str) {
  const clean = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
  const pad = clean.length % 4 ? '='.repeat(4 - (clean.length % 4)) : '';
  const binary = atob(clean + pad);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function redirectToAuth() {
  if (state.redirecting) return;
  state.redirecting = true;
  location.href = '/auth/?rd=' + encodeURIComponent(location.href);
}

async function apiFetch(url, { method = 'GET', body } = {}) {
  const headers = { 'X-Home': '1' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(url, {
    method,
    headers,
    credentials: 'same-origin',
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401) {
    redirectToAuth();
    throw new Error('Требуется повторный вход');
  }
  return res;
}

async function postJson(url, body) {
  const res = await apiFetch(url, { method: 'POST', body });
  let data = {};
  try { data = await res.json(); } catch {}
  if (!res.ok) {
    const err = new Error(data.error || data.message || 'Ошибка запроса');
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

function isApproved(data) {
  return Boolean(data && (data.ok === true || data.approved === true || data.status === 'approved'));
}

function showPanel(name) {
  if (state.failed && name === 'confirm') return;
  el.loading.hidden = name !== 'loading';
  el.confirm.hidden = name !== 'confirm';
  el.live.hidden = name !== 'live';
  el.ended.hidden = name !== 'ended';
  el.localWrap.hidden = name === 'ended' || !state.stream;
  el.localWrap.classList.toggle('hl-local--live', name === 'live');
}

function showConfirmError(text) {
  if (!text) {
    el.confirmError.hidden = true;
    el.confirmError.textContent = '';
    return;
  }
  el.confirmError.textContent = text;
  el.confirmError.hidden = false;
}

function showPrepareError(text) {
  state.failed = true;
  stopStatusPolling();
  el.loadingText.textContent = 'Не удалось подключиться';
  el.prepareErrorText.textContent = text;
  el.prepareError.hidden = false;
  el.retryBtn.hidden = false;
  showPanel('loading');
}

function setConfirmBusy(busy) {
  el.passkeyBtn.setAttribute('aria-busy', busy ? 'true' : 'false');
  el.totpSubmit.setAttribute('aria-busy', busy ? 'true' : 'false');
}

function setTrackEnabled(track, pub, enabled) {
  if (track) track.enabled = enabled;
  const liveTrack = pub && pub.track;
  if (!liveTrack) return;
  if (typeof liveTrack.setEnabled === 'function') {
    liveTrack.setEnabled(enabled);
  } else if (typeof liveTrack.mute === 'function' && typeof liveTrack.unmute === 'function') {
    const action = enabled ? liveTrack.unmute() : liveTrack.mute();
    if (action && typeof action.catch === 'function') action.catch(() => {});
  }
  if (liveTrack.mediaStreamTrack) liveTrack.mediaStreamTrack.enabled = enabled;
}

async function acquireMedia() {
  if (state.stream && state.stream.active) {
    el.localWrap.hidden = false;
    el.localVideo.play().catch(() => {});
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user' }, audio: true });
    if (state.ending) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    state.stream = stream;
    state.audioTrack = stream.getAudioTracks()[0] || null;
    state.videoTrack = stream.getVideoTracks()[0] || null;
    state.facingMode = 'user';
    state.micOn = Boolean(state.audioTrack);
    state.camOn = Boolean(state.videoTrack);
    el.localVideo.srcObject = new MediaStream(state.videoTrack ? [state.videoTrack] : []);
    el.localWrap.classList.toggle('hl-local--mirror', true);
    el.localWrap.hidden = el.ended.hidden === false;
    el.localVideo.play().catch(() => {});
  } catch (err) {
    showPrepareError('Нет доступа к камере или микрофону');
  }
}

async function prepareCall() {
  try {
    const data = await postJson('api/prepare', {});
    if (state.ending) return;
    state.session = data.session || null;
    state.livekitUrl = data.livekitUrl || data.url || null;
    if (state.livekitUrl && window.LivekitClient) {
      const room = new LivekitClient.Room();
      try {
        await room.prepareConnection(state.livekitUrl);
        state.preparedRoom = room;
      } catch {
        state.preparedRoom = null;
      }
    }
    if (state.session) return;
    showPrepareError('Домашний экран не на связи');
  } catch {
    if (state.redirecting || state.ending) return;
    showPrepareError('Домашний экран не на связи');
  }
}

function stopStatusPolling() {
  if (state.statusTimer) {
    clearInterval(state.statusTimer);
    state.statusTimer = null;
  }
}

async function pollStepupStatus() {
  if (state.polling || state.approved || state.ending || !state.stepupId) return;
  state.polling = true;
  try {
    const res = await apiFetch('/auth/api/stepup/status?id=' + encodeURIComponent(state.stepupId));
    if (res.ok) {
      const data = await res.json();
      if (isApproved(data)) {
        onApproved(false);
        return;
      }
      if (data && (data.status === 'denied' || data.status === 'expired' || data.rejected === true)) {
        stopStatusPolling();
        showConfirmError('Подтверждение отклонено или срок истёк');
      }
    }
  } catch {
    if (state.redirecting) stopStatusPolling();
  } finally {
    state.polling = false;
  }
}

async function startStepup() {
  stopStatusPolling();
  showConfirmError('');
  el.pushBox.hidden = true;
  el.totpForm.hidden = true;
  el.passkeyBtn.hidden = true;
  setConfirmBusy(false);
  try {
    const data = await postJson('/auth/api/stepup/start', {});
    if (state.ending || state.failed) return;
    state.stepupId = data.id || null;
    state.lastPasskeyOptions = data.passkey || null;
    if (data.push && data.number != null) {
      el.pushNumber.textContent = String(data.number);
      el.pushBox.hidden = false;
    }
    if (data.totp) el.totpForm.hidden = false;
    showPanel('confirm');
    state.statusTimer = setInterval(pollStepupStatus, 600);
    const passkeyOptions = window.PublicKeyCredential ? extractPasskeyOptions(data.passkey) : null;
    if (passkeyOptions) {
      el.passkeyBtn.hidden = false;
      runPasskey(passkeyOptions);
    }
  } catch (err) {
    if (state.redirecting || state.ending) return;
    showPrepareError('Не удалось начать подтверждение');
  }
}

function extractPasskeyOptions(raw) {
  if (!raw) return null;
  let options = raw;
  if (typeof options === 'string') {
    try { options = JSON.parse(options); } catch { return null; }
  }
  if (options && options.options) options = options.options;
  if (!options || !options.challenge) return null;
  return options;
}

async function runPasskey(rawOptions) {
  const options = extractPasskeyOptions(rawOptions);
  if (!options) {
    showConfirmError('Отпечаток не настроен — подтвердите число в чате');
    return;
  }
  showConfirmError('');
  setConfirmBusy(true);
  try {
    const publicKey = {
      challenge: fromBase64Url(options.challenge),
      rpId: options.rpId || location.hostname,
      userVerification: 'required',
    };
    if (Array.isArray(options.allowCredentials)) {
      publicKey.allowCredentials = options.allowCredentials.map((id) => ({
        type: 'public-key',
        id: fromBase64Url(id),
      }));
    }
    const cred = await navigator.credentials.get({ publicKey });
    if (!cred) throw new Error('Отпечаток не подтверждён');
    const response = cred.response;
    const data = await postJson('/auth/api/stepup/passkey', {
      id: state.stepupId,
      credential: {
        id: cred.id,
        clientDataJSON: toBase64Url(response.clientDataJSON),
        authenticatorData: toBase64Url(response.authenticatorData),
        signature: toBase64Url(response.signature),
      },
    });
    if (isApproved(data)) onApproved(true);
  } catch (err) {
    if (state.redirecting || state.ending) return;
    if (err && err.name === 'NotAllowedError') {
      showConfirmError('Отпечаток не подтверждён — попробуйте ещё раз');
    } else {
      showConfirmError('Не удалось проверить отпечаток — подтвердите в чате');
    }
  } finally {
    setConfirmBusy(false);
  }
}

async function retryPasskey() {
  let options = extractPasskeyOptions(state.lastPasskeyOptions);
  if (!options) {
    try {
      const data = await postJson('/auth/api/stepup/start', {});
      if (state.ending) return;
      state.stepupId = data.id || state.stepupId;
      state.lastPasskeyOptions = data.passkey || null;
      if (data.push && data.number != null) {
        el.pushNumber.textContent = String(data.number);
        el.pushBox.hidden = false;
      }
      if (data.totp) el.totpForm.hidden = false;
      stopStatusPolling();
      state.statusTimer = setInterval(pollStepupStatus, 600);
      options = extractPasskeyOptions(data.passkey);
    } catch {
      if (!state.redirecting) showConfirmError('Не удалось запросить отпечаток');
      return;
    }
  }
  await runPasskey(options);
}

async function submitTotp(event) {
  event.preventDefault();
  const code = el.totpCode.value.replace(/\D/g, '');
  if (code.length !== 6) {
    showConfirmError('Введите шесть цифр');
    return;
  }
  showConfirmError('');
  el.totpSubmit.setAttribute('aria-busy', 'true');
  try {
    const data = await postJson('/auth/api/stepup/totp', { id: state.stepupId, code });
    if (isApproved(data)) onApproved(false);
    else showConfirmError('Код не подошёл');
  } catch (err) {
    if (!state.redirecting && !state.ending) showConfirmError('Код не подошёл');
  } finally {
    el.totpSubmit.setAttribute('aria-busy', 'false');
  }
}

async function onApproved(viaPasskey) {
  if (state.approved || state.ending) return;
  state.approved = true;
  state.confirmedViaPasskey = Boolean(viaPasskey);
  stopStatusPolling();
  try {
    await state.preparePromise;
    if (state.ending || state.failed) return;
    const data = await postJson('api/start', { session: state.session, stepup: state.stepupId });
    if (state.ending) return;
    state.beat = data.beat || null;
    const livekitUrl = data.url || state.livekitUrl;
    if (!livekitUrl) throw new Error('Нет адреса соединения');
    const room = state.preparedRoom || new LivekitClient.Room();
    state.room = room;
    state.preparedRoom = null;
    bindRoomEvents(room);
    await room.connect(livekitUrl, data.token);
    if (state.ending) return;
    for (const track of [state.audioTrack, state.videoTrack]) {
      if (!track) continue;
      try {
        const pub = await room.localParticipant.publishTrack(track, {
          source: track === state.audioTrack ? LivekitClient.Track.Source.Microphone : LivekitClient.Track.Source.Camera,
        });
        if (track === state.audioTrack) state.audioPub = pub;
        if (track === state.videoTrack) state.videoPub = pub;
      } catch {}
    }
    setTrackEnabled(state.audioTrack, state.audioPub, state.micOn);
    setTrackEnabled(state.videoTrack, state.videoPub, state.camOn);
    showPanel('live');
    el.liveStatus.textContent = el.remoteVideo.srcObject ? 'Дом в эфире' : 'Дом включает камеру…';
    el.liveError.hidden = true;
    if (!room.remoteParticipants.size) waitForHome('Дом включает камеру…');
    await startPlayback();
    startStatePolling();
    startBeating();
    maybeOfferPasskeyBinding();
  } catch (err) {
    if (state.redirecting || state.ending) return;
    finishCall('Не удалось подключиться к дому');
  }
}

function bindRoomEvents(room) {
  room.on(LivekitClient.RoomEvent.TrackSubscribed, (track) => {
    if (track.kind === 'video') {
      try {
        track.attach(el.remoteVideo);
        el.liveStatus.textContent = 'Дом в эфире';
        el.remoteVideo.play().catch((err) => {
          if (err && err.name === 'NotAllowedError') showSoundButton();
        });
      } catch {
        showSoundButton();
      }
    } else if (track.kind === 'audio') {
      try {
        const audioEl = track.attach();
        if (audioEl) {
          audioEl.autoplay = true;
          document.body.appendChild(audioEl);
          if (audioEl.play) audioEl.play().catch((err) => {
            if (err && err.name === 'NotAllowedError') showSoundButton();
          });
        }
      } catch {
        showSoundButton();
      }
    }
  });
  room.on(LivekitClient.RoomEvent.TrackUnsubscribed, (track) => {
    try { track.detach(); } catch {}
    if (track.kind === 'video') {
      el.remoteVideo.srcObject = null;
      el.liveStatus.textContent = 'Дом включает камеру…';
    }
  });
  room.on(LivekitClient.RoomEvent.ParticipantDisconnected, (participant) => {
    if (participant && participant.identity === room.localParticipant.identity) return;
    // окно дома могли закрыть — оно поднимается само, ждём его
    if (!state.ending) waitForHome('Дом переподключается…');
  });
  room.on(LivekitClient.RoomEvent.ParticipantConnected, () => stopWaitingForHome());
  room.on(LivekitClient.RoomEvent.Disconnected, () => {
    if (!state.ending) finishCall('Соединение с домом оборвалось');
  });
}

function stopWaitingForHome() {
  if (state.homeTimer) {
    clearTimeout(state.homeTimer);
    state.homeTimer = null;
  }
}

function waitForHome(text) {
  stopWaitingForHome();
  el.liveStatus.textContent = text;
  state.homeTimer = setTimeout(() => finishCall('Дом не отвечает'), 40000);
}

function showSoundButton() {
  el.soundBtn.hidden = false;
}

async function startPlayback() {
  let blocked = false;
  try {
    if (state.room) await state.room.startAudio();
  } catch (err) {
    if (err && err.name === 'NotAllowedError') blocked = true;
  }
  if (el.remoteVideo.srcObject) {
    try {
      await el.remoteVideo.play();
    } catch (err) {
      if (err && err.name === 'NotAllowedError') blocked = true;
    }
  }
  if (blocked) showSoundButton();
  else el.soundBtn.hidden = true;
}

function stopPolling() {
  stopStatusPolling();
  stopWaitingForHome();
  if (state.stateTimer) {
    clearInterval(state.stateTimer);
    state.stateTimer = null;
  }
  if (state.beatTimer) {
    clearInterval(state.beatTimer);
    state.beatTimer = null;
  }
}

function startStatePolling() {
  if (state.stateTimer) clearInterval(state.stateTimer);
  state.stateTimer = setInterval(async () => {
    if (!state.session || state.ending) return;
    try {
      const res = await apiFetch('api/state?session=' + encodeURIComponent(state.session));
      if (!res.ok) return;
      const data = await res.json();
      const error = data && data.home && data.home.error;
      if (error) {
        el.liveError.textContent = String(error);
        el.liveError.hidden = false;
      } else {
        el.liveError.hidden = true;
        el.liveError.textContent = '';
      }
    } catch {}
  }, 2000);
}

function startBeating() {
  if (state.beatTimer) clearInterval(state.beatTimer);
  let misses = 0;
  state.beatTimer = setInterval(async () => {
    if (!state.session || state.ending) return;
    try {
      await postJson('api/beat', { session: state.session, key: state.beat });
      misses = 0;
    } catch (err) {
      if (state.redirecting || state.ending) return;
      // сервер сам закрыл связь — ждать нечего
      if (err && err.status === 404) finishCall('Соединение с домом оборвалось');
      // одиночный сбой сети или прокси связь не рвёт; 4 подряд = 12 с (сервер ждёт 15 с)
      else if (++misses >= 4) finishCall('Сервер не отвечает');
    }
  }, 3000);
}

async function maybeOfferPasskeyBinding() {
  if (state.confirmedViaPasskey || !window.PublicKeyCredential) return;
  try {
    const available = await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
    if (!available || state.ending) return;
    el.bindPasskeyBtn.hidden = false;
  } catch {}
}

async function bindPasskey() {
  el.bindPasskeyBtn.hidden = true;
  el.bindStatus.hidden = true;
  try {
    const options = await postJson('/auth/api/passkey/register/options', {});
    const publicKey = {
      challenge: fromBase64Url(options.challenge),
      rp: { id: options.rpId || location.hostname, name: 'Redline' },
      user: {
        id: fromBase64Url(options.user && options.user.id),
        name: (options.user && options.user.name) || 'Владелец',
        displayName: (options.user && options.user.name) || 'Владелец',
      },
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -257 },
      ],
      authenticatorSelection: {
        authenticatorAttachment: 'platform',
        userVerification: 'required',
      },
      attestation: 'none',
    };
    if (Array.isArray(options.excludeCredentials)) {
      publicKey.excludeCredentials = options.excludeCredentials.map((id) => ({
        type: 'public-key',
        id: fromBase64Url(id),
      }));
    }
    const cred = await navigator.credentials.create({ publicKey });
    if (!cred || !cred.response) throw new Error('Отпечаток не создан');
    const response = cred.response;
    await postJson('/auth/api/passkey/register', {
      credential: {
        id: cred.id,
        clientDataJSON: toBase64Url(response.clientDataJSON),
        authenticatorData: toBase64Url(response.getAuthenticatorData()),
        publicKey: toBase64Url(response.getPublicKey()),
        alg: response.getPublicKeyAlgorithm(),
      },
    });
    el.bindStatus.textContent = 'Отпечаток привязан';
  } catch {
    el.bindStatus.textContent = 'Не удалось привязать отпечаток';
  }
  el.bindStatus.hidden = false;
}

function sendEnd() {
  if (!state.session || state.endSent) return;
  state.endSent = true;
  const body = { session: state.session, key: state.beat };
  postJson('api/end', body).catch(() => {});
}

function stopMedia() {
  if (state.stream) {
    state.stream.getTracks().forEach((track) => track.stop());
    state.stream = null;
  }
  state.audioTrack = null;
  state.videoTrack = null;
  state.audioPub = null;
  state.videoPub = null;
  el.localVideo.srcObject = null;
}

function disconnectRoom() {
  const room = state.preparedRoom || state.room;
  state.preparedRoom = null;
  state.room = null;
  if (room) {
    try { room.disconnect(); } catch {}
  }
  try { el.remoteVideo.srcObject = null; } catch {}
}

function finishCall(reason) {
  if (state.ending && el.ended.hidden === false) return;
  state.ending = true;
  sendEnd();
  stopPolling();
  disconnectRoom();
  stopMedia();
  el.endedReason.textContent = reason || '';
  el.bindPasskeyBtn.hidden = true;
  el.bindStatus.hidden = true;
  el.soundBtn.hidden = true;
  showPanel('ended');
}

// хозяин сбросил сам: экран «Связь завершена» не нужен, сразу на Home
function hangUp() {
  if (state.ending) return;
  state.ending = true;
  stopPolling();
  if (state.session && !state.endSent) {
    const body = new Blob([JSON.stringify({ session: state.session, key: state.beat })], { type: 'text/plain' });
    if (navigator.sendBeacon && navigator.sendBeacon('api/end', body)) state.endSent = true;
    else sendEnd();
  }
  disconnectRoom();
  stopMedia();
  location.replace('/');
}

function resetAll() {
  state.failed = false;
  state.ending = false;
  state.endSent = false;
  state.approved = false;
  state.confirmedViaPasskey = false;
  state.session = null;
  state.livekitUrl = null;
  state.stepupId = null;
  state.lastPasskeyOptions = null;
  state.beat = null;
  state.micOn = true;
  state.camOn = true;
  stopPolling();
  disconnectRoom();
  stopMedia();
  el.prepareError.hidden = true;
  el.confirmError.hidden = true;
  el.confirmError.textContent = '';
  el.liveError.hidden = true;
  el.liveError.textContent = '';
  el.liveStatus.textContent = 'Дом включает камеру…';
  el.totpCode.value = '';
  el.pushBox.hidden = true;
  el.totpForm.hidden = true;
  el.soundBtn.hidden = true;
  el.bindPasskeyBtn.hidden = true;
  el.bindStatus.hidden = true;
  el.localWrap.classList.remove('hl-local--live');
  el.localWrap.classList.toggle('hl-local--mirror', true);
  showPanel('loading');
}

function startFlow() {
  showPanel('loading');
  el.loadingText.textContent = 'Подключаем камеру…';
  el.prepareError.hidden = true;
  acquireMedia();
  state.preparePromise = prepareCall();
  startStepup();
}

function updateMicButton() {
  el.micBtn.setAttribute('aria-pressed', state.micOn ? 'true' : 'false');
  el.micBtn.setAttribute('aria-label', state.micOn ? 'Выключить микрофон' : 'Включить микрофон');
  el.micBtn.title = state.micOn ? 'Выключить микрофон' : 'Включить микрофон';
}

function updateCamButton() {
  el.camBtn.setAttribute('aria-pressed', state.camOn ? 'true' : 'false');
  el.camBtn.setAttribute('aria-label', state.camOn ? 'Выключить камеру' : 'Включить камеру');
  el.camBtn.title = state.camOn ? 'Выключить камеру' : 'Включить камеру';
}

function toggleMic() {
  state.micOn = !state.micOn;
  setTrackEnabled(state.audioTrack, state.audioPub, state.micOn);
  updateMicButton();
}

function toggleCam() {
  state.camOn = !state.camOn;
  setTrackEnabled(state.videoTrack, state.videoPub, state.camOn);
  updateCamButton();
}

async function flipCamera() {
  const next = state.facingMode === 'user' ? 'environment' : 'user';
  let newStream;
  try {
    newStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: next } }, audio: false });
  } catch {
    return;
  }
  const newTrack = newStream.getVideoTracks()[0];
  if (!newTrack || state.ending || !state.videoTrack) {
    newStream.getTracks().forEach((track) => track.stop());
    return;
  }
  newTrack.enabled = state.camOn;
  const oldTrack = state.videoTrack;
  const oldPub = state.videoPub;
  state.videoTrack = newTrack;
  state.videoPub = null;
  state.facingMode = next;
  state.stream.removeTrack(oldTrack);
  state.stream.addTrack(newTrack);
  el.localVideo.srcObject = new MediaStream([newTrack]);
  el.localWrap.classList.toggle('hl-local--mirror', next === 'user');
  el.localVideo.play().catch(() => {});
  if (state.room && oldPub) {
    try { await state.room.localParticipant.unpublishTrack(oldTrack); } catch {}
    try {
      state.videoPub = await state.room.localParticipant.publishTrack(newTrack, { source: LivekitClient.Track.Source.Camera });
    } catch {}
    setTrackEnabled(newTrack, state.videoPub, state.camOn);
  }
  oldTrack.stop();
}

el.retryBtn.addEventListener('click', () => {
  resetAll();
  startFlow();
});
el.passkeyBtn.addEventListener('click', retryPasskey);
el.totpForm.addEventListener('submit', submitTotp);
el.restartBtn.addEventListener('click', () => {
  resetAll();
  startFlow();
});
el.micBtn.addEventListener('click', toggleMic);
el.camBtn.addEventListener('click', toggleCam);
el.flipBtn.addEventListener('click', flipCamera);
el.endBtn.addEventListener('click', hangUp);
// «назад» из Home не должен показывать замершую страницу связи
window.addEventListener('pageshow', (e) => {
  if (e.persisted && state.ending) location.reload();
});
el.soundBtn.addEventListener('click', startPlayback);
el.bindPasskeyBtn.addEventListener('click', bindPasskey);

window.addEventListener('pagehide', () => {
  if (state.ending) return;
  state.ending = true;
  stopPolling();
  if (state.session && navigator.sendBeacon) {
    try {
      navigator.sendBeacon('api/end', new Blob([JSON.stringify({ session: state.session, key: state.beat })], { type: 'text/plain' }));
    } catch {}
  }
  disconnectRoom();
  stopMedia();
});

updateMicButton();
updateCamButton();
startFlow();
