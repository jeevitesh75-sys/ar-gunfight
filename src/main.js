import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import * as tf from '@tensorflow/tfjs';
import * as cocoSsd from '@tensorflow-models/coco-ssd';

// Low-latency bi-directional WebSocket relay filtered by 4-digit room code
const RELAY_WS_URL = 'wss://socketsbay.com/wss/v2/1/demo/';

const state = {
  hp: 100,
  shield: 50,
  currentWeapon: 'pistol',
  reloading: false,
  inMatch: false,
  roomCode: '',
  playerId: 'p_' + Math.random().toString(36).slice(2, 8),
  ws: null,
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
aiCanvas.width = 256;
aiCanvas.height = 192;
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
weaponAnchor.position.set(0.24, -0.34, -0.58);
camera.add(weaponAnchor);
scene.add(camera);

let rigModel = null;
let pistolModel = null;
let smgModel = null;
let mixer = null;
const actions = {};
const clock = new THREE.Clock();
const loader = new GLTFLoader();

function loadModels() {
  loader.load('/models/fps_rig.glb', (gltf) => {
    rigModel = gltf.scene;
    rigModel.scale.set(0.48, 0.48, 0.48);
    // Face forward along -Z (fixes sideways arms blocking screen)
    rigModel.rotation.set(0, 0, 0);
    rigModel.position.set(0.05, -0.12, 0.12);
    weaponAnchor.add(rigModel);

    mixer = new THREE.AnimationMixer(rigModel);
    gltf.animations.forEach((clip) => {
      actions[clip.name] = mixer.clipAction(clip);
    });

    const idleClip = actions['Armature|Idle'] || actions['Idle'] || actions['Armature|Grip'] || Object.values(actions)[0];
    if (idleClip) idleClip.play();

    let handBone = null;
    rigModel.traverse((obj) => {
      if (obj.isBone && /hand.*r|r.*hand|righthand|weapon/i.test(obj.name)) {
        handBone = obj;
      }
    });
    const mountTarget = handBone || weaponAnchor;

    loader.load('/models/pistol.glb', (pGltf) => {
      pistolModel = pGltf.scene;
      pistolModel.scale.setScalar(handBone ? 0.32 : 0.22);
      if (!handBone) {
        pistolModel.rotation.set(0, 0, 0);
        pistolModel.position.set(0.0, 0.06, -0.18);
      }
      mountTarget.add(pistolModel);
    });

    loader.load('/models/smg.glb', (sGltf) => {
      smgModel = sGltf.scene;
      smgModel.scale.setScalar(handBone ? 0.32 : 0.22);
      if (!handBone) {
        smgModel.rotation.set(0, 0, 0);
        smgModel.position.set(0.0, 0.06, -0.22);
      }
      smgModel.visible = false;
      mountTarget.add(smgModel);
    });
  });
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
      video: { facingMode: 'environment', width: { ideal: 640 }, height: { ideal: 360 }, frameRate: { ideal: 30 } },
      audio: false
    });
    video.srcObject = stream;
    await video.play();
  } catch (err) {
    document.getElementById('ai-status').textContent = 'CAM ERROR';
  }

  try {
    await tf.setBackend('webgl');
    await tf.ready();
    state.detector = await cocoSsd.load({ base: 'lite_mobilenet_v2' });
    document.getElementById('ai-status').textContent = 'VISION: AI READY';
    startDetectionTimer();
  } catch (err) {
    document.getElementById('ai-status').textContent = 'VISION: FALLBACK';
  }
}

function startDetectionTimer() {
  if (state.aiTimer) clearInterval(state.aiTimer);
  // Run every 320ms on 256x192 canvas so 3D render & touch stay 60 FPS
  state.aiTimer = setInterval(async () => {
    if (!state.detector || video.readyState < 2 || !state.inMatch) return;
    try {
      aiCtx.drawImage(video, 0, 0, aiCanvas.width, aiCanvas.height);
      const preds = await state.detector.detect(aiCanvas, 2, 0.45);
      state.latestDetections = preds.filter(p => p.class === 'person');
      const hasTarget = checkCrosshairHit().hit;
      document.getElementById('target-badge').classList.toggle('hidden', !hasTarget);
    } catch (_) {}
  }, 320);
}

function checkCrosshairHit() {
  const wTotal = aiCanvas.width;
  const hTotal = aiCanvas.height;
  const cx = wTotal * 0.5;
  const cy = hTotal * 0.5;
  const tolX = wTotal * 0.06;
  const tolY = hTotal * 0.06;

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
  weaponAnchor.position.z = -0.51;
  setTimeout(() => { weaponAnchor.position.z = -0.58; }, 75);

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
  if (pistolModel) pistolModel.visible = state.currentWeapon === 'pistol';
  if (smgModel) smgModel.visible = state.currentWeapon === 'smg';
  updateHUD();
}

function sendPacket(obj) {
  if (!state.roomCode || !state.ws || state.ws.readyState !== WebSocket.OPEN) return;
  state.ws.send(JSON.stringify({
    ...obj,
    room: state.roomCode,
    sender: state.playerId
  }));
}

function connectRoomSocket(code, isCreator) {
  state.roomCode = code;
  document.getElementById('compass-display').textContent = `ROOM ${code}`;

  if (state.ws) {
    try { state.ws.close(); } catch (_) {}
  }

  const ws = new WebSocket(RELAY_WS_URL);
  state.ws = ws;

  ws.onopen = () => {
    document.getElementById('conn-status').textContent = 'LIVE SYNC';
    if (!isCreator) {
      sendPacket({ type: 'JOINED' });
      startMatch();
    } else {
      document.getElementById('lobby-status').textContent = 'Room live! Waiting for friend...';
    }
  };

  ws.onmessage = (event) => {
    try {
      const msg = JSON.parse(event.data);
      // Ignore messages from other rooms or from ourselves
      if (msg.room !== state.roomCode || msg.sender === state.playerId) return;

      if (msg.type === 'JOINED') {
        sendPacket({ type: 'READY' });
        if (!state.inMatch) startMatch();
      } else if (msg.type === 'READY') {
        if (!state.inMatch) startMatch();
      } else if (msg.type === 'HIT') {
        // Ensure match is active if hit arrives right after join
        if (!state.inMatch && roundOver.classList.contains('hidden')) startMatch();
        applyDamage(Number(msg.damage) || 20);
      } else if (msg.type === 'ELIMINATED') {
        endRound(true);
      } else if (msg.type === 'REMATCH') {
        resetRound();
      }
    } catch (_) {}
  };

  ws.onclose = () => {
    document.getElementById('conn-status').textContent = 'RECONNECTING...';
    if (state.roomCode) {
      setTimeout(() => connectRoomSocket(state.roomCode, isCreator), 1000);
    }
  };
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
  const delta = clock.getDelta();
  if (mixer) mixer.update(delta);

  const t = performance.now() * 0.0025;
  weaponAnchor.position.y = -0.34 + Math.sin(t) * 0.003;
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
