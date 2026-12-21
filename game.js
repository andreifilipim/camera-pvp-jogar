import { hitTest, bodyRegions } from './aim.js';
import { sfx, unlockAudio } from './audio.js';
import { Match } from './match.js';

const NATIVE = !!window.Capacitor?.isNativePlatform?.();
const HostServer = NATIVE ? window.Capacitor.registerPlugin('HostServer') : null;
const GAME_PORT = 8765;

// Site público do jogo (usado no link de convite quando o host está no app)
const SITE_URL = 'https://andreifilipim.github.io/camera-pvp-jogar/';
const PEER_PREFIX = 'camerapvp-sala-';
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const PEER_OPTS = {
  debug: 1,
  config: {
    iceServers: [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:global.stun.twilio.com:3478' },
    ],
  },
};

// ---------- Configuração local da arma ----------
const MAG_SIZE = 10;
const FIRE_COOLDOWN_MS = 350;
const RELOAD_MS = 1800;
const DETECT_INTERVAL_MS = 60; // ~16 detecções/s para a mira "travar" no alvo

const PART_LABEL = { head: 'CABEÇA', torso: 'TRONCO', limb: 'MEMBRO' };

// ---------- Elementos ----------
const $ = (id) => document.getElementById(id);
const video = $('video');
const canvas = $('overlay');
const g = canvas.getContext('2d');
const crosshair = $('crosshair');
const aimLabel = $('aim-label');
const fxLayer = $('fx-layer');

// ---------- Estado ----------
let myId = null;
let maxHp = 100;
let phase = 'lobby';
let joined = false;
let myReady = false;

let landmarker = null;
let cameraOk = false;
let lastPoses = [];
let lastDetect = 0;
let lastTs = 0;

let ammo = MAG_SIZE;
let reloading = false;
let lastShot = 0;
let wakeLock = null;

// ---------- Telas ----------
function showScreen(name) {
  for (const s of document.querySelectorAll('.screen')) s.classList.toggle('active', s.id === `screen-${name}`);
}
function showOverlay(id, on) {
  $(id).classList.toggle('active', on);
}
let toastTimer = null;
function toast(text, ms = 2500) {
  const t = $('toast');
  t.textContent = text;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}

// ---------- Câmera ----------
async function startCamera() {
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
    throw new Error('A câmera exige HTTPS. Abra pelo endereço https:// mostrado no PC.');
  }
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
  });
  video.srcObject = stream;
  await video.play();
  cameraOk = true;
}

// ---------- Detector de pose (MediaPipe) ----------
async function loadDetector() {
  const { FilesetResolver, PoseLandmarker } = await import('./vendor/vision_bundle.mjs');
  const fileset = await FilesetResolver.forVisionTasks(new URL('./vendor/wasm', location.href).href);
  const opts = (delegate) => ({
    baseOptions: { modelAssetPath: new URL('./models/pose_landmarker_lite.task', location.href).href, delegate },
    runningMode: 'VIDEO',
    numPoses: 2,
    minPoseDetectionConfidence: 0.5,
    minPosePresenceConfidence: 0.5,
    minTrackingConfidence: 0.5,
  });
  try {
    landmarker = await PoseLandmarker.createFromOptions(fileset, opts('GPU'));
    detectorDelegate = 'GPU';
  } catch (e) {
    console.warn('GPU indisponível, usando CPU', e);
    landmarker = await PoseLandmarker.createFromOptions(fileset, opts('CPU'));
    detectorDelegate = 'CPU';
  }
  // Se a GPU falhar durante o uso (acontece em alguns aparelhos), troca para CPU
  switchToCpu = async () => {
    if (detectorDelegate !== 'GPU') return;
    detectorDelegate = 'CPU';
    try { landmarker.close(); } catch {}
    landmarker = null;
    landmarker = await PoseLandmarker.createFromOptions(fileset, opts('CPU'));
    lastTs = 0;
  };
}
let detectorDelegate = null;
let switchToCpu = null;
let detectErrors = 0;

function detectNow() {
  if (!landmarker || !cameraOk || video.readyState < 2) return lastPoses;
  const ts = Math.max(performance.now(), lastTs + 1);
  lastTs = ts;
  try {
    const res = landmarker.detectForVideo(video, ts);
    lastPoses = res.landmarks || [];
    detectErrors = 0;
  } catch (e) {
    console.warn(e);
    if (++detectErrors > 5 && switchToCpu) { detectErrors = 0; switchToCpu(); }
  }
  lastDetect = performance.now();
  return lastPoses;
}

// ---------- Desenho da sobreposição ----------
function resizeCanvas() {
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(innerWidth * dpr);
  canvas.height = Math.round(innerHeight * dpr);
}
addEventListener('resize', resizeCanvas);
resizeCanvas();

function drawOverlay(part) {
  g.clearRect(0, 0, canvas.width, canvas.height);
  const vw = video.videoWidth, vh = video.videoHeight;
  if (!vw || !lastPoses.length || phase === 'lobby') return;

  // vídeo (pixels) -> tela (pixels do canvas), igual ao object-fit: cover
  const W = canvas.width, H = canvas.height;
  const s = Math.max(W / vw, H / vh);
  const ox = (W - vw * s) / 2, oy = (H - vh * s) / 2;
  const X = (p) => p.x * s + ox, Y = (p) => p.y * s + oy;

  const dpr = window.devicePixelRatio || 1;
  g.lineWidth = 2 * dpr;
  g.lineCap = 'round';
  for (const lm of lastPoses) {
    const R = bodyRegions(lm, vw, vh);
    const color = part ? 'rgba(255,42,61,0.55)' : 'rgba(255,255,255,0.28)';
    g.strokeStyle = color;
    if (R.head) {
      g.beginPath();
      g.arc(X(R.head), Y(R.head), R.head.r * s, 0, Math.PI * 2);
      g.stroke();
    }
    if (R.torso) {
      g.beginPath();
      R.torso.forEach((p, i) => (i ? g.lineTo(X(p), Y(p)) : g.moveTo(X(p), Y(p))));
      g.closePath();
      g.stroke();
    }
    for (const [a, b] of R.limbs) {
      g.beginPath();
      g.moveTo(X(a), Y(a));
      g.lineTo(X(b), Y(b));
      g.stroke();
    }
  }
}

// ---------- Loop principal ----------
function loop() {
  requestAnimationFrame(loop);
  if (performance.now() - lastDetect >= DETECT_INTERVAL_MS) detectNow();
  const part = phase === 'playing' || phase === 'countdown' ? hitTest(lastPoses, video.videoWidth, video.videoHeight) : null;
  crosshair.classList.toggle('on-target', !!part);
  crosshair.classList.toggle('head', part === 'head');
  aimLabel.textContent = part ? PART_LABEL[part] : '';
  drawOverlay(part);
}

// ---------- Arma ----------
function updateAmmo() {
  $('ammo').textContent = reloading ? '…' : ammo;
  const btn = $('btn-reload');
  btn.classList.toggle('reloading', reloading);
  btn.classList.toggle('empty', !reloading && ammo === 0);
}

function reload() {
  if (reloading || ammo === MAG_SIZE) return;
  reloading = true;
  sfx.reload();
  updateAmmo();
  setTimeout(() => {
    ammo = MAG_SIZE;
    reloading = false;
    updateAmmo();
  }, RELOAD_MS);
}

function fire() {
  if (phase !== 'playing') return;
  const now = performance.now();
  if (now - lastShot < FIRE_COOLDOWN_MS || reloading) return;
  if (ammo <= 0) {
    sfx.empty();
    reload();
    return;
  }
  lastShot = now;
  ammo -= 1;
  updateAmmo();

  // Detecta no quadro exato do disparo para precisão
  const poses = detectNow();
  const part = hitTest(poses, video.videoWidth, video.videoHeight);

  sfx.shot();
  flash($('muzzle'));
  flash(crosshair, 'recoil');
  navigator.vibrate?.(30);

  send({ type: 'shot', part });
  if (ammo === 0) setTimeout(reload, 250);
}

function flash(el, cls = 'flash') {
  el.classList.remove(cls);
  void el.offsetWidth; // reinicia a animação
  el.classList.add(cls);
}

function spawn(html, cls, ms) {
  const el = document.createElement('div');
  el.className = cls;
  el.innerHTML = html;
  fxLayer.appendChild(el);
  setTimeout(() => el.remove(), ms);
}

// Tick vermelho + número do dano (para quem acertou)
function showHitmarker(damage, part, kill) {
  spawn('<i></i><i></i><i></i><i></i>', `hitmarker${kill ? ' kill' : ''}`, 500);
  const extra = part === 'head' ? '<small>HEADSHOT</small>' : '';
  spawn(`-${damage}${extra}`, `dmg-num${part === 'head' ? ' head' : ''}`, 950);
  if (kill) sfx.kill();
  else if (part === 'head') sfx.headshot();
  else sfx.hit();
  navigator.vibrate?.(part === 'head' ? [20, 30, 20] : 15);
}

// Feedback para quem levou o tiro
function showDamageTaken(damage) {
  flash($('damage-vignette'));
  spawn(`-${damage}`, 'taken-num', 1000);
  sfx.damaged();
  navigator.vibrate?.(200);
}

// ---------- HUD / lobby ----------
function renderState(st) {
  maxHp = st.maxHp;
  const me = st.players.find((p) => p.id === myId);
  const enemy = st.players.find((p) => p.id !== myId);

  // Lobby
  const ul = $('lobby-players');
  ul.innerHTML = '';
  for (const p of st.players) {
    const li = document.createElement('li');
    if (p.id === myId) li.classList.add('me');
    li.innerHTML = `<span>${escapeHtml(p.name)}${p.id === myId ? ' (você)' : ''}</span>` +
      `<span class="${p.ready ? 'ok' : 'wait'}">${p.ready ? 'PRONTO' : 'aguardando'}</span>`;
    ul.appendChild(li);
  }
  if (st.players.length < 2) {
    const li = document.createElement('li');
    li.innerHTML = '<span class="wait">Esperando adversário entrar...</span>';
    ul.appendChild(li);
  }
  myReady = !!me?.ready;
  const btn = $('btn-ready');
  btn.textContent = myReady ? 'PRONTO ✓ (toque p/ cancelar)' : 'PRONTO';
  btn.classList.toggle('ready', myReady);

  // HP
  setHp('me', me);
  setHp('enemy', enemy);

  // Fase
  if (st.phase !== phase) {
    phase = st.phase;
    if (phase === 'lobby') {
      showOverlay('gameover', false);
      showOverlay('countdown', false);
      showScreen('lobby');
    } else {
      showScreen('game');
    }
  }
}

function setHp(who, p) {
  $(`${who}-name`).textContent = p ? p.name : '—';
  const hp = p ? p.hp : maxHp;
  const pct = Math.max(0, (hp / maxHp) * 100);
  const fill = $(`${who}-hp`);
  fill.style.width = `${pct}%`;
  if (who === 'me') fill.style.background = pct > 50 ? '#1fbf5a' : pct > 25 ? '#ffb300' : '#ff2a3d';
  $(`${who}-hp-num`).textContent = hp;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function updateReadyAvailability() {
  const ok = cameraOk && !!landmarker;
  $('btn-ready').disabled = !ok;
  if (ok) $('model-status').textContent = 'Câmera e detector prontos.';
}

// ---------- Rede ----------
// "net" é o transporte atual: { send(msg), close() }.
//  - navegador: WebSocket para o servidor do PC
//  - app host: a partida (Match) roda aqui mesmo; o outro celular chega pelo plugin HostServer
//  - app cliente: WebSocket direto para o IP do host
let net = null;
let hostMatch = null;
let hostListeners = [];

function send(msg) {
  net?.send(msg);
}

function connectWs(url, name) {
  return new Promise((resolve, reject) => {
    let opened = false;
    const ws = new WebSocket(url);
    const timeout = setTimeout(() => {
      if (!opened) { ws.onclose = null; ws.close(); reject(new Error('Não encontrei o host. Confira o IP e se estão na mesma rede.')); }
    }, 6000);
    ws.onopen = () => {
      opened = true;
      clearTimeout(timeout);
      net = {
        send: (m) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(m)),
        close: () => { ws.onclose = null; ws.close(); },
      };
      send({ type: 'join', name });
      resolve();
    };
    ws.onerror = () => {};
    ws.onclose = () => {
      clearTimeout(timeout);
      if (!opened) reject(new Error('Não encontrei o host. Confira o IP e se estão na mesma rede.'));
      else onNetClosed('Conexão perdida.');
    };
    ws.onmessage = (ev) => onNetMessage(JSON.parse(ev.data));
  });
}

// Cria a partida dentro deste aparelho (ele vira o host).
// sendRemote(connId, msg) entrega mensagens para o outro jogador.
function createLocalMatch(sendRemote) {
  hostMatch = new Match((connId, msg) => {
    if (connId === 'local') queueMicrotask(() => onNetMessage(msg));
    else sendRemote(connId, msg);
  });
  return hostMatch;
}

function showHostInfo(label, bigHtml, link) {
  $('host-info-label').textContent = label;
  $('host-ip-show').innerHTML = bigHtml;
  $('btn-share').hidden = !link;
  $('btn-share').dataset.link = link || '';
  $('host-info').hidden = false;
}

// ----- Online (WebRTC via PeerJS): funciona em iPhone e Android -----
let peer = null;

function randomCode(n = 4) {
  const buf = new Uint32Array(n);
  crypto.getRandomValues(buf);
  return Array.from(buf, (x) => CODE_ALPHABET[x % CODE_ALPHABET.length]).join('');
}

function friendlyPeerError(e) {
  const t = e?.type;
  if (t === 'network' || t === 'server-error' || t === 'socket-error' || t === 'socket-closed')
    return new Error('Sem conexão com o servidor de pareamento. Verifique a internet.');
  if (t === 'browser-incompatible') return new Error('Este navegador não suporta conexão direta (WebRTC).');
  return e instanceof Error ? e : new Error(String(e?.message || e));
}

function openPeer(id) {
  return new Promise((resolve, reject) => {
    if (!window.Peer) return reject(new Error('A biblioteca de conexão não carregou. Recarregue a página.'));
    const p = id ? new window.Peer(id, PEER_OPTS) : new window.Peer(PEER_OPTS);
    const done = () => { clearTimeout(t); p.off('open', onOpen); p.off('error', onErr); };
    const onOpen = () => { done(); resolve(p); };
    const onErr = (e) => { done(); try { p.destroy(); } catch {} reject(e); };
    const t = setTimeout(() => onErr(Object.assign(new Error('timeout'), { type: 'network' })), 12000);
    p.on('open', onOpen);
    p.on('error', onErr);
  });
}

// Mantém a conexão viva e detecta queda (o "close" do WebRTC nem sempre chega)
function heartbeat(conn, onLost) {
  let last = Date.now();
  const iv = setInterval(() => {
    if (conn.open) conn.send({ type: 'hb' });
    if (Date.now() - last > 10000) onLost();
  }, 2000);
  return { touch: () => (last = Date.now()), stop: () => clearInterval(iv) };
}

async function startOnlineHost(name) {
  let code = null;
  for (let i = 0; i < 5 && !peer; i++) {
    code = randomCode();
    try {
      peer = await openPeer(PEER_PREFIX + code);
    } catch (e) {
      if (e?.type !== 'unavailable-id') throw friendlyPeerError(e);
    }
  }
  if (!peer) throw new Error('Não consegui criar a sala. Tente de novo.');

  const conns = new Map();
  let nextConn = 1;
  createLocalMatch((connId, msg) => {
    const c = conns.get(connId);
    if (c?.open) c.send(msg);
  });

  peer.on('connection', (conn) => {
    const id = nextConn++;
    let gone = false;
    const drop = () => {
      if (gone) return;
      gone = true;
      hb.stop();
      conns.delete(id);
      hostMatch?.disconnect(id);
      try { conn.close(); } catch {}
    };
    const hb = heartbeat(conn, drop);
    conn.on('open', () => conns.set(id, conn));
    conn.on('data', (d) => {
      hb.touch();
      if (d?.type !== 'hb') hostMatch?.handle(id, d);
    });
    conn.on('close', drop);
    conn.on('error', drop);
  });
  peer.on('error', (e) => console.warn('peer', e));
  // Se cair do servidor de pareamento, reconecta para aceitar o adversário
  peer.on('disconnected', () => setTimeout(() => peer && !peer.destroyed && peer.reconnect(), 1500));

  net = {
    send: (m) => hostMatch?.handle('local', m),
    close: () => {
      hostMatch?.destroy();
      hostMatch = null;
      try { peer?.destroy(); } catch {}
      peer = null;
    },
  };
  send({ type: 'join', name });

  const base = NATIVE || location.protocol !== 'https:' ? SITE_URL : location.origin + location.pathname;
  const link = `${base}?sala=${code}`;
  showHostInfo('Código da partida:', `<div class="code">${code}</div>`, link);
}

async function joinOnline(name, code) {
  peer = await openPeer(null).catch((e) => { throw friendlyPeerError(e); });
  await new Promise((resolve, reject) => {
    const conn = peer.connect(PEER_PREFIX + code, { reliable: true, serialization: 'json' });
    const notFound = () => fail(new Error('Partida não encontrada. Confira o código (o host precisa estar na sala).'));
    const t = setTimeout(notFound, 15000);
    const onErr = (e) => (e?.type === 'peer-unavailable' ? notFound() : fail(friendlyPeerError(e)));
    peer.on('error', onErr);
    function fail(e) {
      clearTimeout(t);
      try { peer?.destroy(); } catch {}
      peer = null;
      reject(e);
    }
    conn.on('open', () => {
      clearTimeout(t);
      peer.off('error', onErr);
      peer.on('error', (e) => console.warn('peer', e));
      let closed = false;
      const lost = () => {
        if (closed) return;
        closed = true;
        hb.stop();
        try { peer?.destroy(); } catch {}
        peer = null;
        onNetClosed('Conexão perdida com o host.');
      };
      const hb = heartbeat(conn, lost);
      conn.on('data', (d) => {
        hb.touch();
        if (d?.type !== 'hb') onNetMessage(d);
      });
      conn.on('close', lost);
      conn.on('error', lost);
      net = {
        send: (m) => conn.open && conn.send(m),
        close: () => {
          closed = true;
          hb.stop();
          try { peer?.destroy(); } catch {}
          peer = null;
        },
      };
      send({ type: 'join', name });
      resolve();
    });
  });
}

// ----- Wi‑Fi local sem internet (só no app Android): servidor nativo -----
async function startLanHost(name) {
  await HostServer.start({ port: GAME_PORT });
  createLocalMatch((connId, msg) => HostServer.send({ id: connId, data: JSON.stringify(msg) }));
  hostListeners = await Promise.all([
    HostServer.addListener('message', (e) => {
      try { hostMatch?.handle(e.id, JSON.parse(e.data)); } catch {}
    }),
    HostServer.addListener('disconnect', (e) => hostMatch?.disconnect(e.id)),
  ]);
  net = {
    send: (m) => hostMatch?.handle('local', m),
    close: () => stopLanHost(),
  };
  send({ type: 'join', name });

  const { addresses } = await HostServer.getAddresses();
  const ips = addresses.map((a) => a.ip);
  const order = (ip) => (/^192\.168\./.test(ip) ? 0 : /^10\./.test(ip) ? 1 : /^172\./.test(ip) ? 2 : 3);
  ips.sort((x, y) => order(x) - order(y));
  showHostInfo(
    'O outro jogador digita este IP:',
    ips.length
      ? ips.map((ip) => `<div>${escapeHtml(ip)}</div>`).join('')
      : '<div>Sem rede! Ligue o Wi‑Fi ou o roteador (hotspot).</div>'
  );
}

async function stopLanHost() {
  for (const l of hostListeners) l.remove();
  hostListeners = [];
  hostMatch?.destroy();
  hostMatch = null;
  try { await HostServer.stop(); } catch {}
}

function onNetClosed(text) {
  net = null;
  joined = false;
  phase = 'lobby';
  showOverlay('gameover', false);
  showOverlay('countdown', false);
  $('host-info').hidden = true;
  showScreen('join');
  $('join-msg').textContent = text;
  setJoinButtons(true);
}

function onNetMessage(msg) {
  switch (msg.type) {
    case 'welcome':
      myId = msg.id;
      maxHp = msg.maxHp;
      joined = true;
      showScreen('lobby');
      break;
    case 'full':
      net?.close();
      onNetClosed('A partida já tem 2 jogadores.');
      break;
    case 'state':
      if (joined) renderState(msg);
      break;
    case 'countdown':
      reloading = false;
      ammo = MAG_SIZE;
      updateAmmo();
      showOverlay('gameover', false);
      showScreen('game');
      $('countdown').textContent = msg.n;
      showOverlay('countdown', true);
      sfx.beep(false);
      break;
    case 'start':
      $('countdown').textContent = 'VAI!';
      sfx.beep(true);
      setTimeout(() => showOverlay('countdown', false), 600);
      break;
    case 'hitConfirm':
      showHitmarker(msg.damage, msg.part, msg.kill);
      break;
    case 'damaged':
      showDamageTaken(msg.damage);
      break;
    case 'enemyShot':
      sfx.enemyShot();
      break;
    case 'gameOver': {
      const win = msg.winnerId === myId;
      const t = $('go-title');
      t.textContent = win ? 'VITÓRIA!' : 'DERROTA';
      t.className = win ? 'win' : 'lose';
      $('go-sub').textContent = win ? 'Você zerou a vida do adversário.' : `${msg.winnerName} venceu.`;
      setTimeout(() => showOverlay('gameover', true), 500);
      break;
    }
    case 'opponentLeft':
      toast(`${msg.name} saiu da partida.`);
      break;
  }
}

// ---------- Controles ----------
function setJoinButtons(on) {
  for (const id of ['btn-join', 'btn-host', 'btn-connect', 'btn-online-host', 'btn-online-join']) $(id).disabled = !on;
}

// Prepara câmera + detector; depois conecta com a função passada
async function enter(connectFn) {
  const name = $('name').value.trim();
  localStorage.setItem('cpvp-name', name);
  unlockAudio();
  setJoinButtons(false);
  $('join-msg').textContent = 'Abrindo câmera...';

  try {
    if (!cameraOk) await startCamera();
  } catch (e) {
    $('join-msg').textContent = e.message || 'Não foi possível abrir a câmera.';
    setJoinButtons(true);
    return;
  }

  $('join-msg').textContent = 'Conectando...';
  try {
    await connectFn(name);
  } catch (e) {
    $('join-msg').textContent = e.message || String(e);
    setJoinButtons(true);
    return;
  }
  $('join-msg').textContent = '';

  if (!landmarker) {
    $('model-status').textContent = 'Carregando detector...';
    loadDetector()
      .then(updateReadyAvailability)
      .catch((e) => {
        console.error(e);
        $('model-status').textContent = 'Falha ao carregar o detector: ' + e.message;
      });
  }
  updateReadyAvailability();
}

// Botões que aparecem conforme onde o jogo está rodando
if (NATIVE) {
  $('native-join').hidden = false;
  $('host-ip').value = localStorage.getItem('cpvp-host') || '';
}
// Aberto pelo servidor do PC? (só ele responde server-info.json)
if (!NATIVE && location.protocol === 'https:') {
  fetch('server-info.json', { cache: 'no-store' })
    .then((r) => (r.ok ? r.json() : null))
    .then((j) => { if (j?.server) $('btn-join').hidden = false; })
    .catch(() => {});
}
// Link de convite: ?sala=CODIGO
const urlCode = new URLSearchParams(location.search).get('sala');
if (urlCode) {
  $('room-code').value = urlCode.toUpperCase();
  $('join-msg').textContent = 'Você foi convidado! Digite seu nome e toque em ENTRAR NA PARTIDA.';
}

$('btn-online-host').addEventListener('click', () => enter(startOnlineHost));

$('btn-online-join').addEventListener('click', () => {
  const code = $('room-code').value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (code.length < 4) {
    $('join-msg').textContent = 'Digite o código que aparece no celular de quem criou a partida.';
    return;
  }
  enter((name) => joinOnline(name, code));
});

$('btn-join').addEventListener('click', () => {
  enter((name) => connectWs(`wss://${location.host}/ws`, name));
});

$('btn-host').addEventListener('click', () => enter(startLanHost));

$('btn-connect').addEventListener('click', () => {
  let addr = $('host-ip').value.trim().replace(/^wss?:\/\//, '').replace(/\/.*$/, '');
  if (!addr) {
    $('join-msg').textContent = 'Digite o IP que aparece no celular do host.';
    return;
  }
  localStorage.setItem('cpvp-host', addr);
  if (!/:\d+$/.test(addr)) addr += `:${GAME_PORT}`;
  enter((name) => connectWs(`ws://${addr}`, name));
});

$('btn-share').addEventListener('click', async () => {
  const link = $('btn-share').dataset.link;
  try {
    if (navigator.share) {
      await navigator.share({ title: 'Camera PvP', text: 'Entra na minha partida de Camera PvP!', url: link });
      return;
    }
  } catch (e) {
    if (e?.name === 'AbortError') return;
  }
  try {
    await navigator.clipboard.writeText(link);
    toast('Link copiado!');
  } catch {
    prompt('Copie o link:', link);
  }
});

$('btn-ready').addEventListener('click', async () => {
  unlockAudio();
  send({ type: 'ready', ready: !myReady });
  // Tela cheia + tela sempre ligada durante a partida
  try { await document.documentElement.requestFullscreen?.({ navigationUI: 'hide' }); } catch {}
  try { wakeLock = wakeLock || (await navigator.wakeLock?.request('screen')); } catch {}
});

$('btn-rematch').addEventListener('click', () => {
  send({ type: 'ready', ready: true });
});

const fireBtn = $('btn-fire');
fireBtn.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  fireBtn.classList.add('pressed');
  fire();
});
for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) {
  fireBtn.addEventListener(ev, () => fireBtn.classList.remove('pressed'));
}
$('btn-reload').addEventListener('pointerdown', (e) => {
  e.preventDefault();
  reload();
});
// Teclado (teste no PC): espaço atira, R recarrega
addEventListener('keydown', (e) => {
  if (e.code === 'Space') { e.preventDefault(); fire(); }
  if (e.code === 'KeyR') reload();
});

document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState === 'visible' && wakeLock?.released) {
    try { wakeLock = await navigator.wakeLock.request('screen'); } catch {}
  }
});
document.addEventListener('contextmenu', (e) => e.preventDefault());

$('name').value = localStorage.getItem('cpvp-name') || '';
updateAmmo();
loop();
