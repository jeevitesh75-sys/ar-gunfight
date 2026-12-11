import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import * as tf from '@tensorflow/tfjs';
import * as cocoSsd from '@tensorflow-models/coco-ssd';
import { registerPlugin } from '@capacitor/core';

const LocalServer = registerPlugin('LocalServer');

const state = {
  hp: 100,
  shield: 50,
  currentWeapon: 'pistol',
  reloading: false,
  inMatch: false,
  isHost: false,
  ws: null,
  detector: null,
  latestDetections: [],
  fireInterval: null,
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

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(65, window.innerWidth / window.innerHeight, 0.05, 50);
camera.position.set(0, 0, 0);

const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true });
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));

const hemiLight = new THREE.HemisphereLight(0xffffff, 0x334155, 1.5);
scene.add(hemiLight);
const dirLight = new THREE.DirectionalLight(0xffffff, 1.8);
dirLight.position.set(1.5, 3, 2);
scene.add(dirLight);

const weaponAnchor = new THREE.Group();
weaponAnchor.position.set(0.18, -0.28, -0.45);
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
    rigModel.scale.set(0.85, 0.85, 0.85);
    rigModel.rotation.y = Math.PI;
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
      pistolModel.scale.setScalar(handBone ? 0.35 : 0.25);
      if (!handBone) {
        pistolModel.rotation.y = Math.PI;
        pistolModel.position.set(0.02, 0.04, -0.12);
      }
      mountTarget.add(pistolModel);
    });

    loader.load('/models/smg.glb', (sGltf) => {
      smgModel = sGltf.scene;
      smgModel.scale.setScalar(handBone ? 0.35 : 0.25);
      if (!handBone) {
        smgModel.rotation.y = Math.PI;
        smgModel.position.set(0.02, 0.04, -0.16);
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
      video: { facingMode: 'environment', width: { ideal: 640 }, height: { ideal: 480 } },
      audio: false
    });
    video.srcObject = stream;
    await video.play();
  } catch (err) {
    document.getElementById('ai-status').textContent = 'CAM ERROR';
  }

  try {
    await tf.ready();
    state.detector = await cocoSsd.load({ base: 'lite_mobilenet_v2' });
    document.getElementById('ai-status').textContent = 'VISION: AI READY';
    runDetectionLoop();
  } catch (err) {
    document.getElementById('ai-status').textContent = 'VISION: FALLBACK';
  }
}

async function runDetectionLoop() {
  if (state.detector && video.readyState >= 2 && state.inMatch) {
    try {
      const preds = await state.detector.detect(video, 3, 0.45);
      state.latestDetections = preds.filter(p => p.class === 'person');
      const hasTarget = checkCrosshairHit().hit;
      document.getElementById('target-badge').classList.toggle('hidden', !hasTarget);
    } catch (_) {}
  }
  setTimeout(runDetectionLoop, 70);
}

function checkCrosshairHit() {
  if (!video.videoWidth || !video.videoHeight) return { hit: false, headshot: false };
  const cx = video.videoWidth * 0.5;
  const cy = video.videoHeight * 0.5;
  const toleranceX = video.videoWidth * 0.04;
  const toleranceY = video.videoHeight * 0.04;

  for (const person of state.latestDetections) {
    const [x, y, w, h] = person.bbox;
    if (
      cx >= x - toleranceX &&
      cx <= x + w + toleranceX &&
      cy >= y - toleranceY &&
      cy <= y + h + toleranceY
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
  weaponAnchor.position.z = -0.38;
  setTimeout(() => { weaponAnchor.position.z = -0.45; }, 80);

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
  setTimeout(() => hm.classList.add('hidden'), 140);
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
  }, 1200);
}

function switchWeapon() {
  if (state.reloading) return;
  state.currentWeapon = state.currentWeapon === 'pistol' ? 'smg' : 'pistol';
  if (pistolModel) pistolModel.visible = state.currentWeapon === 'pistol';
  if (smgModel) smgModel.visible = state.currentWeapon === 'smg';
  updateHUD();
}

function sendPacket(obj) {
  const raw = JSON.stringify(obj);
  if (state.isHost) {
    LocalServer.sendToClient({ payload: raw }).catch(() => {});
  } else if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(raw);
  }
}

function handleIncomingMessage(raw) {
  try {
    const msg = JSON.parse(raw);
    if (msg.type === 'JOINED' && !state.inMatch) {
      startMatch();
    } else if (msg.type === 'HIT') {
      applyDamage(msg.damage);
    } else if (msg.type === 'ELIMINATED') {
      endRound(true);
    } else if (msg.type === 'REMATCH') {
      resetRound();
    }
  } catch (_) {}
}

function connectSocket(ip) {
  const url = `ws://${ip}:8765`;
  const ws = new WebSocket(url);
  state.ws = ws;

  ws.onopen = () => {
    sendPacket({ type: 'JOINED' });
    startMatch();
  };

  ws.onmessage = (event) => {
    handleIncomingMessage(event.data);
  };

  ws.onerror = () => {
    document.getElementById('lobby-status').textContent = `Could not reach ws://${ip}:8765. Check Hotspot IP.`;
  };
}

function applyDamage(dmg) {
  if (!state.inMatch) return;
  const vig = document.getElementById('damage-vignette');
  vig.classList.add('hit');
  setTimeout(() => vig.classList.remove('hit'), 200);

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

document.getElementById('btn-host').addEventListener('click', async () => {
  try {
    state.isHost = true;
    await LocalServer.removeAllListeners();
    await LocalServer.addListener('message', (data) => {
      if (data && data.payload) handleIncomingMessage(data.payload);
    });
    const res = await LocalServer.startServer({ port: 8765 });
    document.getElementById('host-info').classList.remove('hidden');
    document.getElementById('host-ip-display').textContent = res.ip;
    document.getElementById('lobby-status').textContent = 'Server ready! Waiting for friend...';
  } catch (e) {
    document.getElementById('lobby-status').textContent = 'Host error: ' + e.message;
  }
});

document.getElementById('btn-join').addEventListener('click', () => {
  const ip = document.getElementById('input-host-ip').value.trim();
  if (!ip) return;
  state.isHost = false;
  document.getElementById('lobby-status').textContent = `Connecting to ${ip}...`;
  connectSocket(ip);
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

window.addEventListener('deviceorientation', (e) => {
  if (e.alpha !== null) {
    const deg = Math.round(360 - e.alpha);
    document.getElementById('compass-display').textContent = `HDG ${String(deg).padStart(3, '0')}°`;
  }
});

function animate() {
  requestAnimationFrame(animate);
  const delta = clock.getDelta();
  if (mixer) mixer.update(delta);

  const t = performance.now() * 0.0025;
  weaponAnchor.position.y = -0.28 + Math.sin(t) * 0.004;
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
