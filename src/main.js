import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import * as tf from '@tensorflow/tfjs';
import * as cocoSsd from '@tensorflow-models/coco-ssd';

// Free public MQTT-over-WSS brokers. We connect to ALL of them at once for redundancy
// (messages are de-duplicated), so both phones always meet on at least one.
const BROKERS = [
  'wss://broker.hivemq.com:8884/mqtt',
  'wss://broker.emqx.io:8084/mqtt',
  'wss://test.mosquitto.org:8081'
];
const TOPIC_PREFIX = 'jeevitesh-argunfight-v1/room/';

// Minimal MQTT 3.1.1 client (QoS 0) over WebSocket - no extra dependency
class MiniMqtt {
  constructor(url, topic, onMessage, onState) {
    this.url = url; this.topic = topic; this.onMessage = onMessage; this.onState = onState;
    this.ready = false; this.closed = false; this.buf = new Uint8Array(0);
    this.enc = new TextEncoder(); this.dec = new TextDecoder();
    this.connect();
  }
  str(s) { const b = this.enc.encode(s); const o = new Uint8Array(2 + b.length); o[0] = b.length >> 8; o[1] = b.length & 255; o.set(b, 2); return o; }
  pkt(hdr, parts) {
    let len = 0; parts.forEach(p => len += p.length);
    const rl = []; let x = len;
    do { let d = x % 128; x = Math.floor(x / 128); if (x > 0) d |= 128; rl.push(d); } while (x > 0);
    const out = new Uint8Array(1 + rl.length + len);
    out[0] = hdr; out.set(rl, 1);
    let o = 1 + rl.length; parts.forEach(p => { out.set(p, o); o += p.length; });
    return out;
  }
  raw(u8) { if (this.ws && this.ws.readyState === 1) this.ws.send(u8); }
  connect() {
    if (this.closed) return;
    let ws;
    try { ws = new WebSocket(this.url, 'mqtt'); } catch (_) { return this.retry(); }
    this.ws = ws; ws.binaryType = 'arraybuffer'; this.buf = new Uint8Array(0);
    ws.onopen = () => {
      this.raw(this.pkt(0x10, [new Uint8Array([0, 4, 77, 81, 84, 84, 4, 2, 0, 30]), this.str('ag_' + Math.random().toString(36).slice(2, 10))]));
    };
    ws.onmessage = (e) => {
      const add = new Uint8Array(e.data);
      const n = new Uint8Array(this.buf.length + add.length); n.set(this.buf); n.set(add, this.buf.length); this.buf = n;
      this.parse();
    };
    ws.onclose = ws.onerror = () => {
      if (this.ws !== ws) return;
      this.ws = null; clearInterval(this.ping);
      if (this.ready) { this.ready = false; this.onState(false); }
      try { ws.close(); } catch (_) {}
      this.retry();
    };
  }
  retry() { if (!this.closed) setTimeout(() => this.connect(), 1500); }
  parse() {
    while (this.buf.length >= 2) {
      const d = this.buf;
      let mult = 1, rl = 0, i = 1, byte;
      do { if (i >= d.length) return; byte = d[i++]; rl += (byte & 127) * mult; mult *= 128; } while (byte & 128);
      if (d.length < i + rl) return;
      const type = d[0] >> 4, body = d.subarray(i, i + rl), hdr = d[0];
      this.buf = d.slice(i + rl);
      if (type === 2) { // CONNACK
        if (body[1] === 0) this.raw(this.pkt(0x82, [new Uint8Array([0, 1]), this.str(this.topic), new Uint8Array([0])]));
      } else if (type === 9) { // SUBACK
        if (!this.ready) {
          this.ready = true; this.onState(true);
          this.ping = setInterval(() => this.raw(new Uint8Array([0xC0, 0])), 20000);
        }
      } else if (type === 3) { // PUBLISH
        const tl = (body[0] << 8) | body[1];
        let p = 2 + tl; if (((hdr >> 1) & 3) > 0) p += 2;
        try { this.onMessage(this.dec.decode(body.subarray(p))); } catch (_) {}
      }
    }
  }
  publish(text) { if (this.ready) this.raw(this.pkt(0x30, [this.str(this.topic), this.enc.encode(text)])); }
  close() { this.closed = true; clearInterval(this.ping); try { this.ws && this.ws.close(); } catch (_) {} }
}

const state = {
  hp: 100,
  shield: 50,
  currentWeapon: 'pistol',
  reloading: false,
  inMatch: false,
  roomCode: '',
  playerId: 'p_' + Math.random().toString(36).slice(2, 8),
  isCreator: false,
  detector: null,
  latestDetections: [],
  fireInterval: null,
  aiTimer: null,
  weapons: {
    pistol: { name: 'PISTOL',  ammo: 15, maxAmmo: 15, damage: 24, headshotMult: 1.8, auto: false, rateMs: 220 },
    smg:    { name: 'TAC SMG', ammo: 30, maxAmmo: 30, damage: 14, headshotMult: 1.5, auto: true,  rateMs: 110 }
  }
};

const video = document.getElementById('camera-feed');
const canvas = document.getElementById('three-canvas');
const lobbyScreen = document.getElementById('lobby-screen');
const hud = document.getElementById('hud');
const roundOver = document.getElementById('round-over');

// Offscreen lightweight canvas for fast AI detection without lagging main UI
const aiCanvas = document.createElement('canvas');
aiCanvas.width = 320;
aiCanvas.height = 180;
const aiCtx = aiCanvas.getContext('2d', { willReadFrequently: false });

// Optimized Three.js setup (1x pixel ratio, no heavy AA)
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(60, window.innerWidth / window.innerHeight, 0.05, 30);
camera.position.set(0, 0, 0);

const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: false, powerPreference: 'high-performance' });
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.setPixelRatio(1);

const hemiLight = new THREE.HemisphereLight(0xffffff, 0x334155, 1.5);
scene.add(hemiLight);
const dirLight = new THREE.DirectionalLight(0xffffff, 1.6);
dirLight.position.set(1.5, 3, 2);
scene.add(dirLight);

// Positioned cleanly in bottom-right FPS view without covering center crosshair
const weaponAnchor = new THREE.Group();
weaponAnchor.position.set(0, 0, 0);
camera.add(weaponAnchor);
scene.add(camera);

let rigModel = null;
let smgModel = null;
let mixer = null;
const actions = {};
const clock = new THREE.Clock();
const loader = new GLTFLoader();

let gunMeshes = [];
let gunCenter = new THREE.Vector3(0.17, -0.19, -0.55);
let recoil = 0;

function loadModels() {
  loader.load('/models/fps_rig.glb', (gltf) => {
    rigModel = gltf.scene;
    // Rig forward axis is +X in the GLB -> rotate so it points down -Z (away from camera)
    rigModel.rotation.set(0, Math.PI / 2, 0);
    rigModel.traverse((o) => {
      if (o.isMesh) {
        o.frustumCulled = false;
        if (/^Glock19/i.test(o.name)) gunMeshes.push(o);
      }
    });
    weaponAnchor.add(rigModel);

    mixer = new THREE.AnimationMixer(rigModel);
    gltf.animations.forEach((clip) => { actions[clip.name] = mixer.clipAction(clip); });
    const idleClip = actions['Armature|Idle'] || actions['Idle'] || Object.values(actions)[0];
    if (idleClip) idleClip.play();
    mixer.update(0);

    // Auto-fit: the rig is ~10 units wide in raw units, so scale it from the pistol size
    const gunBox = () => {
      rigModel.updateMatrixWorld(true);
      const bx = new THREE.Box3();
      (gunMeshes.length ? gunMeshes : [rigModel]).forEach(m => bx.union(new THREE.Box3().setFromObject(m, true)));
      return bx;
    };
    rigModel.scale.setScalar(1);
    let gb = gunBox();
    let gs = gb.getSize(new THREE.Vector3());
    const gunLen = Math.max(gs.x, gs.z, 0.0001);
    const s = 0.2 / gunLen; // pistol ~20cm long in front of the camera
    rigModel.scale.setScalar(s);
    gb = gunBox();
    const gc = gb.getCenter(new THREE.Vector3());
    // Put the gun in the lower-right, clear of the centre crosshair
    rigModel.position.add(new THREE.Vector3(0.17, -0.19, -0.55).sub(gc));
    rigModel.updateMatrixWorld(true);

    // SMG: standalone model placed over the gun position
    loader.load('/models/smg.glb', (sGltf) => {
      smgModel = sGltf.scene;
      smgModel.traverse(o => { if (o.isMesh) o.frustumCulled = false; });
      smgModel.rotation.set(0, Math.PI / 2, 0);
      smgModel.scale.setScalar(1);
      smgModel.updateMatrixWorld(true);
      const sb = new THREE.Box3().setFromObject(smgModel);
      const ss = sb.getSize(new THREE.Vector3());
      smgModel.scale.setScalar((0.34) / Math.max(ss.x, ss.z, 0.0001));
      smgModel.updateMatrixWorld(true);
      const sc = new THREE.Box3().setFromObject(smgModel).getCenter(new THREE.Vector3());
      smgModel.position.add(new THREE.Vector3(0.17, -0.17, -0.55).sub(sc));
      smgModel.visible = state.currentWeapon === 'smg';
      weaponAnchor.add(smgModel);
    });
  });
}

function applyWeaponVisibility() {
  const smg = state.currentWeapon === 'smg';
  gunMeshes.forEach(m => { m.visible = !smg; });
  if (smgModel) smgModel.visible = smg;
}

function playRigAnim(type) {
  if (!mixer) return;
  const key = Object.keys(actions).find(k => k.toLowerCase().includes(type.toLowerCase()));
  if (!key) return;
  const act = actions[key];
  act.reset();
  act.setLoop(THREE.LoopOnce);
  act.clampWhenFinished = false;
  act.play();
}

async function initCameraAndAI() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'environment', width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
      audio: false
    });
    video.srcObject = stream;
    await video.play();
  } catch (err) {
    document.getElementById('ai-status').textContent = 'CAM ERROR';
  }

  try {
    try { await tf.setBackend('webgl'); await tf.ready(); }
    catch (_) { await tf.setBackend('cpu'); await tf.ready(); }
    state.detector = await cocoSsd.load({ base: 'lite_mobilenet_v2' });
    document.getElementById('ai-status').textContent = 'VISION: AI READY';
    startDetectionTimer();
  } catch (err) {
    document.getElementById('ai-status').textContent = 'VISION: FALLBACK';
  }
}

function startDetectionTimer() {
  const loop = async () => {
    if (state.detector && video.readyState >= 2 && state.inMatch && video.videoWidth) {
      try {
        // crop video to the same 16:9 as the canvas (no stretching) so the person shape stays natural
        aiCtx.drawImage(video, 0, 0, aiCanvas.width, aiCanvas.height);
        const preds = await state.detector.detect(aiCanvas, 5, 0.2);
        const people = preds.filter(p => p.class === 'person' && p.score > 0.2);
        if (people.length) { state.latestDetections = people; state.lastSeen = performance.now(); }
        else if (performance.now() - (state.lastSeen || 0) > 700) state.latestDetections = [];
        document.getElementById('target-badge').classList.toggle('hidden', !checkCrosshairHit().hit);
      } catch (_) {}
    }
    setTimeout(loop, 120);
  };
  loop();
}

function checkCrosshairHit() {
  const wTotal = aiCanvas.width;
  const hTotal = aiCanvas.height;
  const cx = wTotal * 0.5;
  const cy = hTotal * 0.5;
  const tolX = wTotal * 0.12;
  const tolY = hTotal * 0.12;

  for (const person of state.latestDetections) {
    const [x, y, w, h] = person.bbox;
    if (
      cx >= x - tolX &&
      cx <= x + w + tolX &&
      cy >= y - tolY &&
      cy <= y + h + tolY
    ) {
      const headshot = cy <= y + h * 0.25;
      return { hit: true, headshot };
    }
  }
  return { hit: false, headshot: false };
}

function updateHUD() {
  const w = state.weapons[state.currentWeapon];
  document.getElementById('weapon-name').textContent = w.name;
  document.getElementById('ammo-count').textContent = `${w.ammo} / ${w.maxAmmo}`;
  document.getElementById('hp-val').textContent = Math.max(0, state.hp);
  document.getElementById('shield-val').textContent = Math.max(0, state.shield);
  document.getElementById('hp-bar').style.width = `${Math.max(0, state.hp)}%`;
  document.getElementById('shield-bar').style.width = `${Math.max(0, (state.shield / 50) * 100)}%`;
}

function shoot() {
  if (!state.inMatch || state.reloading) return;
  const w = state.weapons[state.currentWeapon];
  if (w.ammo <= 0) {
    reload();
    return;
  }

  w.ammo--;
  updateHUD();

  playRigAnim('shoot');
  recoil = state.currentWeapon === 'smg' ? 0.02 : 0.035;

  const result = checkCrosshairHit();
  if (result.hit) {
    const dmg = Math.round(w.damage * (result.headshot ? w.headshotMult : 1));
    showHitmarker();
    sendPacket({ type: 'HIT', damage: dmg, headshot: result.headshot });
  }
}

function showHitmarker() {
  const hm = document.getElementById('hitmarker');
  hm.classList.remove('hidden');
  setTimeout(() => hm.classList.add('hidden'), 130);
}

function reload() {
  const w = state.weapons[state.currentWeapon];
  if (state.reloading || w.ammo === w.maxAmmo) return;
  state.reloading = true;
  document.getElementById('ammo-count').textContent = 'RELOADING...';

  playRigAnim('reload');

  setTimeout(() => {
    w.ammo = w.maxAmmo;
    state.reloading = false;
    updateHUD();
  }, 1100);
}

function switchWeapon() {
  if (state.reloading) return;
  state.currentWeapon = state.currentWeapon === 'pistol' ? 'smg' : 'pistol';
  applyWeaponVisibility();
  updateHUD();
}

// ---------- Reliable multiplayer layer (ACK + retry + dedupe over redundant brokers) ----------
const net = { clients: [], seen: new Set(), pending: new Map(), counter: 0, connectedCount: 0, handshakeTimer: null };

function rawSend(obj) {
  const txt = JSON.stringify({ ...obj, room: state.roomCode, sender: state.playerId });
  net.clients.forEach(c => c.publish(txt));
}

// reliable=true: resend every 250ms (max ~4s) until the other phone ACKs it
function sendPacket(obj, reliable = true, maxTries = 16) {
  if (!state.roomCode) return;
  if (!reliable) return rawSend(obj);
  const id = state.playerId + '_' + (++net.counter);
  const pkt = { ...obj, id };
  let tries = 0;
  const attempt = () => {
    if (!net.pending.has(id)) return;
    if (tries++ >= maxTries) { net.pending.delete(id); if (pkt.type === 'JOINED') onNoHost(); return; }
    rawSend(pkt);
    net.pending.get(id).t = setTimeout(attempt, 250);
  };
  net.pending.set(id, { t: null });
  attempt();
}

function onNoHost() {
  if (!state.inMatch) document.getElementById('lobby-status').textContent = 'No host found in room ' + state.roomCode + '. Check the code and try again.';
}

function handleMessage(text) {
  let msg;
  try { msg = JSON.parse(text); } catch (_) { return; }
  if (!msg || msg.room !== state.roomCode || msg.sender === state.playerId) return;

  if (msg.type === 'ACK') {
    const p = net.pending.get(msg.ack);
    if (p) { clearTimeout(p.t); net.pending.delete(msg.ack); }
    return;
  }
  if (msg.id) {
    rawSend({ type: 'ACK', ack: msg.id });          // always ACK (even duplicates)
    if (net.seen.has(msg.id)) return;               // already processed -> ignore
    net.seen.add(msg.id);
    if (net.seen.size > 500) net.seen.delete(net.seen.values().next().value);
  }

  if (msg.type === 'JOINED') {
    if (!state.isCreator) return;
    sendPacket({ type: 'READY' });
    if (!state.inMatch) startMatch();
  } else if (msg.type === 'READY') {
    if (!state.inMatch) startMatch();
  } else if (msg.type === 'HIT') {
    applyDamage(Number(msg.damage) || 20);
  } else if (msg.type === 'ELIMINATED') {
    endRound(true);
  } else if (msg.type === 'REMATCH') {
    resetRound();
  }
}

function connectRoomSocket(code, isCreator) {
  net.clients.forEach(c => c.close());
  net.clients = []; net.pending.forEach(p => clearTimeout(p.t)); net.pending.clear();
  clearTimeout(net.handshakeTimer);
  state.roomCode = code;
  state.isCreator = isCreator;
  net.connectedCount = 0;
  document.getElementById('compass-display').textContent = `ROOM ${code}`;
  document.getElementById('conn-status').textContent = 'CONNECTING...';
  const lobbyStatus = document.getElementById('lobby-status');
  let handshakeSent = false;

  const onState = () => {
    const up = net.clients.filter(c => c.ready).length;
    document.getElementById('conn-status').textContent = up ? 'LIVE SYNC' : 'RECONNECTING...';
    if (up && !handshakeSent) {
      handshakeSent = true;
      if (isCreator) {
        lobbyStatus.textContent = 'Room live! Waiting for friend...';
      } else {
        lobbyStatus.textContent = 'Connected, finding host...';
        sendPacket({ type: 'JOINED' }, true, 40); // keep trying ~10s
      }
    }
  };

  BROKERS.forEach(url => {
    net.clients.push(new MiniMqtt(url, TOPIC_PREFIX + code, handleMessage, onState));
  });

  net.handshakeTimer = setTimeout(() => {
    if (!net.clients.some(c => c.ready)) lobbyStatus.textContent = 'Cannot reach game server. Check your internet / try mobile data.';
  }, 9000);
}

function applyDamage(dmg) {
  if (!state.inMatch) return;
  const vig = document.getElementById('damage-vignette');
  vig.classList.add('hit');
  setTimeout(() => vig.classList.remove('hit'), 180);

  if (state.shield > 0) {
    const absorbed = Math.min(state.shield, dmg);
    state.shield -= absorbed;
    dmg -= absorbed;
  }
  state.hp -= dmg;
  updateHUD();

  if (state.hp <= 0) {
    sendPacket({ type: 'ELIMINATED' });
    endRound(false);
  }
}

function startMatch() {
  state.inMatch = true;
  lobbyScreen.classList.add('hidden');
  roundOver.classList.add('hidden');
  hud.classList.remove('hidden');
  updateHUD();
}

function endRound(won) {
  state.inMatch = false;
  clearInterval(state.fireInterval);
  hud.classList.add('hidden');
  roundOver.classList.remove('hidden');
  document.getElementById('result-title').textContent = won ? 'VICTORY' : 'ELIMINATED';
  document.getElementById('result-sub').textContent = won ? 'You eliminated your opponent!' : 'Your HP dropped to 0';
}

function resetRound() {
  state.hp = 100;
  state.shield = 50;
  state.weapons.pistol.ammo = state.weapons.pistol.maxAmmo;
  state.weapons.smg.ammo = state.weapons.smg.maxAmmo;
  startMatch();
}

document.getElementById('btn-host').addEventListener('click', () => {
  const code = String(Math.floor(1000 + Math.random() * 9000));
  document.getElementById('host-info').classList.remove('hidden');
  document.getElementById('room-code-display').textContent = code;
  connectRoomSocket(code, true);
});

document.getElementById('btn-join').addEventListener('click', () => {
  const code = document.getElementById('input-room-code').value.trim();
  if (code.length !== 4) {
    document.getElementById('lobby-status').textContent = 'Enter a valid 4-digit code.';
    return;
  }
  document.getElementById('lobby-status').textContent = `Joining room ${code}...`;
  connectRoomSocket(code, false);
});

const fireBtn = document.getElementById('btn-fire');
fireBtn.addEventListener('touchstart', (e) => {
  e.preventDefault();
  shoot();
  const w = state.weapons[state.currentWeapon];
  if (w.auto) {
    clearInterval(state.fireInterval);
    state.fireInterval = setInterval(shoot, w.rateMs);
  }
});
fireBtn.addEventListener('touchend', () => clearInterval(state.fireInterval));
fireBtn.addEventListener('mousedown', shoot);

document.getElementById('btn-reload').addEventListener('click', reload);
document.getElementById('btn-switch').addEventListener('click', switchWeapon);
document.getElementById('btn-rematch').addEventListener('click', () => {
  sendPacket({ type: 'REMATCH' });
  resetRound();
});

function animate() {
  requestAnimationFrame(animate);
  const delta = Math.min(clock.getDelta(), 0.05);
  if (mixer) mixer.update(delta);
  recoil *= 0.82;
  const t = performance.now() * 0.0025;
  weaponAnchor.position.set(0, Math.sin(t) * 0.002, recoil);
  renderer.render(scene, camera);
}

window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

loadModels();
initCameraAndAI();
animate();
