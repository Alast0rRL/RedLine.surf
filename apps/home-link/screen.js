const videoEl = document.getElementById('video');
const audioEl = document.getElementById('audio');
const placeholderEl = document.getElementById('placeholder');
const indicatorEl = document.getElementById('indicator');

const key = new URLSearchParams(location.hash.slice(1)).get('key') || '';
let gen = 0;
let phase = 'idle';
let room = null;
let currentRoomName = '';
let source = null;
let lastMessageAt = Date.now();
let liveStartedAt = 0;
let lastRemoteAt = 0;

function showPlaceholder(show) {
  placeholderEl.classList.toggle('hidden', !show);
}

function showIndicator(show) {
  indicatorEl.classList.toggle('hidden', !show);
}

function clearMedia() {
  videoEl.srcObject = null;
  videoEl.load();
  audioEl.srcObject = null;
  audioEl.load();
}

function hasRemoteVideo() {
  if (!room) return false;
  for (const p of room.remoteParticipants.values()) {
    for (const pub of p.trackPublications.values()) {
      if (pub.kind === 'video' && pub.track && !pub.isMuted) return true;
    }
  }
  return false;
}

function updatePlaceholder() {
  const show = phase === 'live' && !hasRemoteVideo();
  showPlaceholder(show);
}

async function report(cam, mic, error) {
  try {
    await fetch('/report?key=' + encodeURIComponent(key), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Home': '1' },
      body: JSON.stringify({ cam: !!cam, mic: !!mic, error: error || '' }),
    });
  } catch {}
}

function attachTrack(track) {
  if (track.kind === 'video') {
    track.attach(videoEl);
    updatePlaceholder();
  } else if (track.kind === 'audio') {
    track.attach(audioEl);
    room?.startAudio().catch(() => {});
  }
}

function detachTrack(track) {
  try {
    track.detach(videoEl);
    track.detach(audioEl);
  } catch {}
  updatePlaceholder();
}

function bindRoom(r, myGen) {
  r.on(LivekitClient.RoomEvent.TrackSubscribed, (track) => {
    if (myGen !== gen) return;
    attachTrack(track);
  });
  r.on(LivekitClient.RoomEvent.TrackUnsubscribed, (track) => {
    if (myGen !== gen) return;
    detachTrack(track);
  });
  r.on(LivekitClient.RoomEvent.ParticipantConnected, () => {
    if (myGen !== gen) return;
    lastRemoteAt = Date.now();
  });
  r.on(LivekitClient.RoomEvent.ParticipantDisconnected, () => {
    if (myGen !== gen) return;
    updatePlaceholder();
  });
  r.on(LivekitClient.RoomEvent.TrackMuted, () => {
    if (myGen !== gen) return;
    updatePlaceholder();
  });
  r.on(LivekitClient.RoomEvent.TrackUnmuted, () => {
    if (myGen !== gen) return;
    updatePlaceholder();
  });
  r.on(LivekitClient.RoomEvent.Disconnected, () => {
    if (myGen !== gen) return;
    if (phase === 'live' || phase === 'prepare') {
      failSafe('disconnected');
    }
  });
}

function attachExistingTracks(r) {
  for (const p of r.remoteParticipants.values()) {
    for (const pub of p.trackPublications.values()) {
      if (pub.track) attachTrack(pub.track);
    }
  }
}

async function stopLocalTracks() {
  if (!room) return;
  try {
    await room.localParticipant.setCameraEnabled(false);
  } catch {}
  try {
    await room.localParticipant.setMicrophoneEnabled(false);
  } catch {}
  try {
    for (const pub of room.localParticipant.trackPublications.values()) {
      const track = pub.track;
      if (track) {
        try { track.stop(); } catch {}
      }
    }
  } catch {}
}

async function disconnectRoom() {
  const r = room;
  room = null;
  currentRoomName = '';
  if (!r) return;
  try {
    await r.disconnect();
  } catch {}
}

async function ensureConnected(url, token, roomName, myGen) {
  if (myGen !== gen) return null;
  if (room && currentRoomName === roomName && room.state === 'connected') return room;
  if (room) {
    await stopLocalTracks();
    await disconnectRoom();
    if (myGen !== gen) return null;
  }
  const r = new LivekitClient.Room();
  bindRoom(r, myGen);
  await r.connect(url, token);
  if (myGen !== gen) {
    try { await r.disconnect(); } catch {}
    return null;
  }
  room = r;
  currentRoomName = roomName || '';
  attachExistingTracks(r);
  return r;
}

async function enableWithRetry(myGen, enableFn, tries, delayMs) {
  let lastErr = null;
  for (let i = 0; i < tries; i++) {
    if (myGen !== gen) return false;
    try {
      await enableFn();
      return true;
    } catch (e) {
      lastErr = e;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  if (lastErr) throw lastErr;
  return false;
}

async function handlePrepare(msg) {
  const myGen = ++gen;
  phase = 'prepare';
  liveStartedAt = 0;
  showIndicator(false);
  showPlaceholder(false);
  clearMedia();
  try {
    const r = await ensureConnected(msg.url, msg.token, msg.room, myGen);
    if (!r || myGen !== gen) return;
    await stopLocalTracks();
    if (myGen !== gen) return;
    updatePlaceholder();
  } catch (e) {
    if (myGen !== gen) return;
    await report(false, false, String(e && e.message || e));
    failSafe('prepare_error');
  }
}

async function handleLive(msg) {
  const myGen = ++gen;
  phase = 'live';
  liveStartedAt = Date.now();
  lastRemoteAt = Date.now();
  showPlaceholder(true);
  try {
    const r = await ensureConnected(msg.url, msg.token, msg.room, myGen);
    if (!r || myGen !== gen) return;
    let micOn = false;
    let camOn = false;
    let err = '';
    try {
      await r.localParticipant.setMicrophoneEnabled(true);
      micOn = !!r.localParticipant.isMicrophoneEnabled;
    } catch (e) {
      err = String(e && e.message || e);
    }
    if (myGen !== gen) return;
    try {
      await enableWithRetry(myGen, () => r.localParticipant.setCameraEnabled(true), 5, 500);
      camOn = !!r.localParticipant.isCameraEnabled;
    } catch (e) {
      err = err ? err + '; ' + String(e && e.message || e) : String(e && e.message || e);
    }
    if (myGen !== gen) return;
    r.startAudio().catch(() => {});
    showIndicator(micOn || camOn);
    updatePlaceholder();
    await report(camOn, micOn, err);
  } catch (e) {
    if (myGen !== gen) return;
    await report(false, false, String(e && e.message || e));
    failSafe('live_error');
  }
}

async function handleIdle() {
  const myGen = ++gen;
  phase = 'idle';
  liveStartedAt = 0;
  showIndicator(false);
  showPlaceholder(false);
  clearMedia();
  await stopLocalTracks();
  if (myGen !== gen) return;
  await disconnectRoom();
}

function closeSource() {
  if (source) {
    try { source.close(); } catch {}
    source = null;
  }
}

function reopenSource() {
  closeSource();
  openSource();
}

async function failSafe(reason) {
  const myGen = ++gen;
  phase = 'idle';
  liveStartedAt = 0;
  showIndicator(false);
  showPlaceholder(false);
  clearMedia();
  await stopLocalTracks();
  if (myGen !== gen) return;
  await disconnectRoom();
  if (myGen !== gen) return;
  void reason;
  reopenSource();
}

function onStateMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.state === 'idle') {
    void handleIdle();
    return;
  }
  if (msg.state === 'prepare') {
    void handlePrepare(msg);
    return;
  }
  if (msg.state === 'live') {
    void handleLive(msg);
  }
}

function parseAndHandle(ev) {
  lastMessageAt = Date.now();
  try {
    const msg = ev.data ? JSON.parse(ev.data) : {};
    if (!msg.state && ev.type) msg.state = ev.type;
    onStateMessage(msg);
  } catch {
    if (ev.type === 'idle' || ev.type === 'prepare' || ev.type === 'live') {
      onStateMessage({ state: ev.type });
    }
  }
}

function openSource() {
  closeSource();
  lastMessageAt = Date.now();
  source = new EventSource('/events?key=' + encodeURIComponent(key));
  source.onopen = () => {
    lastMessageAt = Date.now();
  };
  source.addEventListener('ping', () => { lastMessageAt = Date.now(); });
  source.addEventListener('state', parseAndHandle);
  source.addEventListener('prepare', parseAndHandle);
  source.addEventListener('live', parseAndHandle);
  source.addEventListener('idle', parseAndHandle);
  source.onerror = () => {
    // Браузер сам переподключит EventSource; fail-safe по таймеру сработает при длительном обрыве.
  };
}

setInterval(() => {
  const now = Date.now();
  if (now - lastMessageAt > 12000) {
    failSafe('events_timeout');
    return;
  }
  if (phase === 'live') {
    if (room && room.remoteParticipants.size > 0) {
      lastRemoteAt = now;
    }
    if (liveStartedAt && now - lastRemoteAt > 25000) {
      failSafe('no_remote');
    }
  }
}, 1000);

openSource();

