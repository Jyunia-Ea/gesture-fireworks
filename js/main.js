/* ==========================================================================
 *  main.js  —  应用装配：Three.js 场景 / UI / 手势 → 烟花 的接线
 *
 *  数据流：
 *    <video> → HandTracker.detectForVideo → 21 关键点
 *            → GestureRecognizer 打分 + 防抖状态机
 *            → 指尖归一化坐标 → 世界坐标（含镜像 / 宽高比 / 边界处理）
 *            → Fireworks.spawnBurst(kind, 位置)
 * ========================================================================== */

import * as THREE from 'three';
import { CFG, IS_MOBILE } from './config.js';
import { Fireworks } from './fireworks.js';
import { HandTracker } from './handtracker.js';
import { GestureRecognizer, GestureStateMachine, TIP } from './gestures.js';
import { clamp, nowSec, toast } from './utils.js';

/* ------------------------------ DOM ------------------------------ */
const $ = (id) => document.getElementById(id);
const dom = {
  stage: $('stage'),
  video: $('video'),
  overlay: $('overlay'),
  loading: $('loading'),
  loadingBar: $('loadingBar'),
  loadingText: $('loadingText'),
  loadingPct: $('loadingPct'),
  error: $('error'),
  errorTitle: $('errorTitle'),
  errorText: $('errorText'),
  btnRetry: $('btnRetry'),
  btnStart: $('btnStart'),
  btnStop: $('btnStop'),
  btnDebug: $('btnDebug'),
  quality: $('quality'),
  statGesture: $('statGesture'),
  statParticles: $('statParticles'),
  statFps: $('statFps'),
  statModel: $('statModel'),
  statCamera: $('statCamera'),
  gestureBadge: $('gestureBadge'),
  previewWrap: $('preview'),
  debugPanel: $('debugPanel'),
  debugOut: $('debugOut'),
  hint: $('hint'),
};

const GESTURE_LABEL = {
  none: '待机',
  heart: '比心 ♥',
  ok: '比 O',
  open: '张开手',
  fist: '握拳 · 停止',
};

/* ------------------------------ 状态 ------------------------------ */
const app = {
  renderer: null,
  scene: null,
  camera: null,
  bgScene: null,
  bgCamera: null,
  stars: null,
  fireworks: null,

  tracker: null,
  recognizer: new GestureRecognizer(),
  machine: new GestureStateMachine(),

  running: false,
  hand: false,
  gesture: 'none',
  scores: {},
  features: null,

  pointer: new THREE.Vector3(),
  prevPointer: new THREE.Vector3(),
  target: new THREE.Vector3(),
  moveDir: new THREE.Vector3(),
  velocity: new THREE.Vector3(),

  lastFrame: performance.now(),
  fps: 60,
  fpsFrames: 0,
  fpsT0: performance.now(),
  lowStreak: 0,
  qualityStep: 0,
  quality: 1,
  lastHud: 0,
  debug: false,
  disposed: false,
};

/* ================================================================
 *  1. Three.js 初始化
 * ================================================================ */
function initThree() {
  // WebGL 能力检测（先用临时 canvas 探测，避免和 renderer 抢上下文）
  const probe = document.createElement('canvas');
  const gl =
    probe.getContext('webgl2') ||
    probe.getContext('webgl') ||
    probe.getContext('experimental-webgl');
  if (!gl) {
    throw Object.assign(new Error('WEBGL_UNAVAILABLE'), { code: 'WEBGL' });
  }

  const renderer = new THREE.WebGLRenderer({
    canvas: dom.stage,
    antialias: CFG.render.antialias,
    alpha: false,
    powerPreference: 'high-performance',
    stencil: false,
  });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, CFG.render.pixelRatioMax));
  renderer.setSize(window.innerWidth, window.innerHeight, false);
  renderer.setClearColor(0x05060f, 1);
  renderer.autoClear = false;
  app.renderer = renderer;

  // --- 主场景 ---
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(
    CFG.render.fov,
    window.innerWidth / window.innerHeight,
    CFG.render.near,
    CFG.render.far
  );
  camera.position.set(0, 0, CFG.render.cameraZ);
  camera.lookAt(0, 0, 0);
  app.scene = scene;
  app.camera = camera;

  // --- 背景：全屏渐变（单独的 ortho 场景，随窗口自适应，无贴图）---
  const bgScene = new THREE.Scene();
  const bgCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const bgMat = new THREE.ShaderMaterial({
    depthTest: false,
    depthWrite: false,
    uniforms: {
      uTop: { value: new THREE.Color('#0a0d20') },
      uBottom: { value: new THREE.Color('#05060f') },
      uGlow: { value: new THREE.Color('#1b2a5e') },
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = vec4(position.xy, 0.0, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uTop;
      uniform vec3 uBottom;
      uniform vec3 uGlow;
      varying vec2 vUv;
      void main() {
        // 垂直渐变 + 底部中央一团冷光，营造夜空氛围
        vec3 col = mix(uBottom, uTop, smoothstep(0.0, 1.0, vUv.y));
        float d = distance(vUv, vec2(0.5, 0.02));
        col += uGlow * 0.55 * exp(-d * 3.2);
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
  const bgQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), bgMat);
  bgQuad.frustumCulled = false;
  bgScene.add(bgQuad);
  app.bgScene = bgScene;
  app.bgCamera = bgCamera;

  // --- 星空 ---
  app.stars = buildStars();
  scene.add(app.stars);

  // --- 烟花粒子系统 ---
  app.fireworks = new Fireworks(scene);
  app.fireworks.onResize(renderer.domElement.height);

  onResize();
  return renderer;
}

function buildStars() {
  const n = CFG.render.starCount;
  const pos = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    pos[i * 3] = (Math.random() - 0.5) * 70;
    pos[i * 3 + 1] = (Math.random() - 0.5) * 44;
    pos[i * 3 + 2] = -30 + Math.random() * 28;
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  const m = new THREE.PointsMaterial({
    color: 0x9fb8ff,
    size: 0.075,
    sizeAttenuation: true,
    transparent: true,
    opacity: 0.75,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  const points = new THREE.Points(g, m);
  points.frustumCulled = false;
  return points;
}

function onResize() {
  const w = window.innerWidth;
  const h = window.innerHeight;
  const r = app.renderer;
  if (!r) return;
  r.setPixelRatio(Math.min(window.devicePixelRatio || 1, CFG.render.pixelRatioMax));
  r.setSize(w, h, false);
  app.camera.aspect = w / h;
  app.camera.updateProjectionMatrix();
  // gl_PointSize 的换算依赖 drawingBuffer 高度（含 dpr）
  app.fireworks.onResize(r.domElement.height);
}

/* ================================================================
 *  2. 坐标映射：归一化关键点 → 世界坐标
 * ================================================================ */
/**
 * 关键点 (x,y ∈ 0..1，y 向下) 映射到 Three.js 世界坐标。
 * - 镜像：x' = 1 - x，保证"手往右移，烟花也往右移"（自拍视角）
 * - 宽高比：视频与屏幕比例不同时，用统一的缩放系数把整幅画面"装进"屏幕，
 *   避免圆形手势被拉成椭圆
 * - 边界：留 6% 边距，防止爱心贴在屏幕边缘被裁掉
 * - 深度：MediaPipe 的 z（越靠近相机越负）映射成世界 z，做轻微缩放
 */
function projectToWorld(p) {
  const vw = dom.video.videoWidth || CFG.mediapipe.camera.width;
  const vh = dom.video.videoHeight || CFG.mediapipe.camera.height;
  const vAspect = vw / vh;

  const cam = app.camera;
  // z=0 平面上的可见高度
  const visibleH = 2 * Math.tan(THREE.MathUtils.degToRad(cam.fov * 0.5)) * CFG.render.cameraZ;
  // 让整幅视频画面完整落在屏幕内的缩放系数
  const fit = Math.min(1, cam.aspect / vAspect);

  const mx = 1 - p.x; // 镜像
  const x = (mx - 0.5) * vAspect * fit * visibleH;
  const y = -(p.y - 0.5) * fit * visibleH;
  const z = clamp(-(p.z || 0) * 10, -3, 3);

  const maxX = (visibleH * cam.aspect) / 2 * 0.94;
  const maxY = (visibleH / 2) * 0.94;
  return new THREE.Vector3(clamp(x, -maxX, maxX), clamp(y, -maxY, maxY), z);
}

/** 选发射点：比心 / OK 用拇指与食指中点，其余用食指尖 */
function anchorLandmark(landmarks, gesture) {
  if (gesture === 'heart' || gesture === 'ok') {
    const a = landmarks[TIP.thumb];
    const b = landmarks[TIP.index];
    return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, z: ((a.z || 0) + (b.z || 0)) / 2 };
  }
  return landmarks[TIP.index];
}

/* ================================================================
 *  3. 手势回调
 * ================================================================ */
function handleResult({ landmarks, handScore, hasHand }) {
  const now = performance.now();

  if (!hasHand || !landmarks) {
    app.hand = false;
    const r = app.machine.update('none', now);
    applyGesture(app.machine.current, r.changed);
    return;
  }

  app.hand = true;
  const vAspect =
    (dom.video.videoWidth || CFG.mediapipe.camera.width) /
    (dom.video.videoHeight || CFG.mediapipe.camera.height);

  const { gesture, scores, features } = app.recognizer.analyze(landmarks, vAspect, handScore);
  app.scores = scores;
  app.features = features;

  const r = app.machine.update(gesture, now);
  applyGesture(app.machine.current, r.changed, gesture);

  // 指尖世界坐标 → 供主循环平滑跟随
  app.target.copy(projectToWorld(anchorLandmark(landmarks, gesture)));
}

function applyGesture(stable, changed, raw) {
  app.gesture = stable;
  if (changed) {
    document.body.dataset.gesture = stable;
    dom.gestureBadge.textContent = GESTURE_LABEL[stable] || stable;
    dom.gestureBadge.dataset.g = stable;
    // 新手势第一次出现时给一条极轻的提示
    if (stable !== 'none' && stable !== 'fist') dom.hint.classList.add('is-dim');
  }
  if (raw) app.rawGesture = raw;
}

/* ================================================================
 *  4. 主循环
 * ================================================================ */
function animate() {
  if (app.disposed) return;
  requestAnimationFrame(animate);

  const now = performance.now();
  const dt = Math.min(0.05, (now - app.lastFrame) / 1000) || 0.016;
  app.lastFrame = now;
  const t = nowSec();

  // --- 指尖平滑跟随 + 速度（拖尾用）---
  if (app.hand) {
    const k = 1 - Math.exp(-14 * dt); // 与帧率无关的阻尼
    app.pointer.lerp(app.target, k);
    app.velocity.copy(app.pointer).sub(app.prevPointer).divideScalar(Math.max(dt, 1e-3));
    if (app.velocity.lengthSq() > 1e-6) app.moveDir.copy(app.velocity).normalize();
    app.prevPointer.copy(app.pointer);
  }

  // --- 发射 ---
  if (app.running && app.hand) emitIfReady(now);

  // --- 渲染 ---
  app.fireworks.update(t);
  if (app.stars) app.stars.rotation.z += dt * 0.006;

  const r = app.renderer;
  r.clear();
  r.render(app.bgScene, app.bgCamera);
  r.render(app.scene, app.camera);

  updateFps(now);
  updateHud(now);
}

function emitIfReady(now) {
  const m = app.machine;
  const kind = m.current;
  if (kind === 'none' || kind === 'fist') return;

  if (m.canEmit(kind, now)) {
    // 手离镜头越近（z 越大）→ 烟花略大，景深更自然
    const depthScale = 1 + clamp(app.pointer.z, -3, 3) * 0.035;
    app.fireworks.spawnBurst(kind, app.pointer, depthScale);
    m.markEmit(kind, now);
  }

  // 指尖拖尾：只在有手势时出现（握拳立即停）
  if (m.canEmit('trail', now)) {
    app.fireworks.spawnTrail(app.pointer, app.moveDir);
    m.markEmit('trail', now);
  }
}

/* ================================================================
 *  5. FPS / 性能守卫 / HUD
 * ================================================================ */
function updateFps(now) {
  app.fpsFrames++;
  const dt = now - app.fpsT0;
  if (dt < CFG.perf.sampleMs) return;

  app.fps = Math.round((app.fpsFrames * 1000) / dt);
  app.fpsFrames = 0;
  app.fpsT0 = now;

  // 连续多次低帧 → 自动降级（先降粒子，再降像素比）
  if (app.running && app.fps < CFG.perf.lowFps) {
    app.lowStreak++;
    if (app.lowStreak >= CFG.perf.lowFpsTimes) {
      app.lowStreak = 0;
      degrade();
    }
  } else {
    app.lowStreak = 0;
  }
}

function degrade() {
  const steps = CFG.perf.qualitySteps;
  if (app.qualityStep < steps.length - 1) {
    app.qualityStep++;
    applyQuality(steps[app.qualityStep]);
    toast(`检测到帧率偏低，已自动把粒子数降到 ${Math.round(steps[app.qualityStep] * 100)}%`);
  } else if (app.renderer.getPixelRatio() > CFG.perf.minPixelRatio) {
    app.renderer.setPixelRatio(CFG.perf.minPixelRatio);
    onResize();
    toast('帧率仍然偏低，已降低渲染分辨率');
  }
}

function applyQuality(q) {
  app.quality = q;
  app.fireworks.setQuality(q);
  dom.quality.value = String(q);
}

function updateHud(now) {
  if (now - app.lastHud < 200) return;
  app.lastHud = now;

  dom.statGesture.textContent = GESTURE_LABEL[app.gesture] || '待机';
  dom.statParticles.textContent = String(app.fireworks.activeCount());
  dom.statFps.textContent = String(app.fps);

  if (app.debug && !app.features) {
    dom.debugOut.textContent =
      `raw   : ${app.rawGesture || '-'}\nstable: ${app.gesture}\n\n` +
      '尚未检测到手：把手掌放进预览框内、保持 40~70cm、光线充足。';
  }

  if (app.debug && app.features) {
    const f = app.features;
    const s = app.scores;
    dom.debugOut.textContent = [
      `raw   : ${app.rawGesture || '-'}`,
      `stable: ${app.gesture}`,
      `score : 心 ${s.heart ?? '-'} | O ${s.ok ?? '-'} | 开 ${s.open ?? '-'} | 拳 ${s.fist ?? '-'}`,
      `阈值  : 心 ${CFG.gesture.minScore.heart}  O ${CFG.gesture.minScore.ok}` +
        `  开 ${CFG.gesture.minScore.open}  拳 ${CFG.gesture.minScore.fist}`,
      `--- 特征（已按手掌尺寸归一化）---`,
      `gapTI(拇指-食指) = ${f.gapTI.toFixed(3)}   < ${CFG.gesture.thresholds.touchRatio} 视为相抵`,
      `loopArea(闭合环) = ${f.loopArea.toFixed(4)}`,
      `indexAngle       = ${f.index.angle.toFixed(0)}°  (≥${CFG.gesture.thresholds.indexStraight} 视为伸直)`,
      `middleAngle      = ${f.middle.angle.toFixed(0)}°`,
      `ext  index/mid/ring/pinky = ${[
        f.index.ext,
        f.middle.ext,
        f.ring.ext,
        f.pinky.ext,
      ]
        .map((v) => v.toFixed(2))
        .join(' / ')}`,
      `thumb ext=${f.thumb.ext.toFixed(2)}  reach=${f.thumb.reach.toFixed(2)}`,
      `spread=${f.spread.toFixed(2)}  tipsAvg=${f.tipsAvgDist.toFixed(2)}`,
    ].join('\n');
  }
}

/* ================================================================
 *  6. 摄像头 / 模型 生命周期
 * ================================================================ */
async function startCamera() {
  try {
    dom.btnStart.disabled = true;
    showLoading('准备手势识别…', 0.02);

    await app.tracker.load(); // 已加载过会直接返回
    dom.statModel.textContent = '已就绪';

    dom.loadingText.textContent = '请求摄像头权限…';
    dom.statCamera.textContent = '请求中…';

    await app.tracker.startCamera();

    app.running = true;
    app.machine.reset(performance.now());
    app.recognizer.reset();
    app.hand = false;
    app.pointer.set(0, 0, 0);
    app.prevPointer.set(0, 0, 0);

    app.tracker.setDebug(app.debug);
    dom.previewWrap.classList.add('is-live');
    hideLoading();
    dom.btnStart.classList.add('is-hidden');
    dom.btnStart.disabled = false;
    dom.btnStop.classList.remove('is-hidden');
    dom.statCamera.textContent = '运行中';
    dom.hint.classList.remove('is-dim');
    dom.hint.textContent = '比心 / 比 O / 张开手放烟花，握拳停止发射';
  } catch (err) {
    dom.btnStart.disabled = false;
    handleFatal(err);
  }
}

function stopCamera() {
  app.tracker.stop();
  app.running = false;
  app.hand = false;
  app.machine.reset(performance.now());
  app.recognizer.reset();

  dom.btnStart.classList.remove('is-hidden');
  dom.btnStop.classList.add('is-hidden');
  dom.previewWrap.classList.remove('is-live');
  dom.statCamera.textContent = '已关闭';
  dom.statGesture.textContent = '待机';
  dom.gestureBadge.textContent = '待机';
  dom.hint.textContent = '摄像头已关闭。已存在的粒子会自然消散，点击「启动摄像头」继续。';
  // 注意：不清空粒子池 —— 已有烟花继续按自己的生命周期消散
}

/* ================================================================
 *  7. 覆盖层：加载 / 错误
 * ================================================================ */
function showLoading(text, ratio = 0) {
  dom.loading.classList.remove('is-hidden');
  dom.error.classList.add('is-hidden');
  dom.loadingText.textContent = text;
  setProgress(ratio);
}

function setProgress(ratio) {
  const pct = Math.round(clamp(ratio, 0, 1) * 100);
  dom.loadingBar.style.width = `${pct}%`;
  dom.loadingPct.textContent = `${pct}%`;
}

function hideLoading() {
  dom.loading.classList.add('is-hidden');
}

function showFatal(title, detail, retry = true) {
  hideLoading();
  dom.error.classList.remove('is-hidden');
  dom.errorTitle.textContent = title;
  dom.errorText.textContent = detail;
  dom.btnRetry.classList.toggle('is-hidden', !retry);
}

function describeError(err) {
  const name = err && err.name;
  switch (name) {
    case 'NotAllowedError':
    case 'PermissionDeniedError':
      return [
        '摄像头权限被拒绝',
        '浏览器拦截了摄像头。请点击地址栏左侧的相机图标 → 允许，然后点「重试」。\n' +
          'iOS Safari 需要到 设置 → Safari → 相机 中放开权限。',
      ];
    case 'NotFoundError':
    case 'DevicesNotFoundError':
      return ['没有找到摄像头', '系统未检测到可用摄像头设备，请插上摄像头或换一台设备。'];
    case 'NotReadableError':
    case 'TrackStartError':
      return [
        '摄像头被占用',
        '摄像头正被其他程序使用（会议软件 / 其他浏览器标签），请关闭后重试。',
      ];
    case 'OverconstrainedError':
      return ['摄像头不支持该分辨率', '已尝试 640×480 失败，请重试或更换摄像头。'];
    case 'SecurityError':
      return [
        '安全上下文不满足',
        '请通过 http://localhost:8000 或 https 打开页面，不要使用 file:// 直接双击 html。',
      ];
    default:
      if (err && err.code === 'WEBGL') {
        return [
          'WebGL 不可用',
          '当前浏览器/显卡驱动不支持 WebGL。请换用 Chrome / Edge 最新版，\n' +
            '或在浏览器设置里开启「使用硬件加速」。',
        ];
      }
      return ['启动失败', `${(err && err.message) || err}\n请点击「重试」；若反复失败，查看浏览器控制台（F12）的具体报错。`];
  }
}

function handleFatal(err) {
  console.error('[Fireworks] 启动失败：', err);
  const [title, detail] = describeError(err);
  showFatal(title, detail, true);
  dom.statCamera.textContent = '异常';
}

function retry() {
  dom.error.classList.add('is-hidden');
  // 摄像头可能处于半开状态，先彻底释放再重来
  try {
    app.tracker.stop();
  } catch (e) {
    /* ignore */
  }
  app.running = false;
  startCamera();
}

/* ================================================================
 *  8. 事件绑定
 * ================================================================ */
function bindUI() {
  dom.btnStart.addEventListener('click', startCamera);
  dom.btnStop.addEventListener('click', stopCamera);
  dom.btnRetry.addEventListener('click', retry);

  dom.btnDebug.addEventListener('click', () => {
    app.debug = !app.debug;
    dom.btnDebug.classList.toggle('is-on', app.debug);
    dom.debugPanel.classList.toggle('is-hidden', !app.debug);
    if (app.tracker) app.tracker.setDebug(app.debug);
  });

  dom.quality.addEventListener('change', () => {
    applyQuality(parseFloat(dom.quality.value));
  });

  window.addEventListener('keydown', (e) => {
    if (e.target && /input|select|textarea/i.test(e.target.tagName)) return;
    if (e.key === 'd' || e.key === 'D') dom.btnDebug.click();
    if (e.key === 'c' || e.key === 'C') (app.running ? stopCamera() : startCamera());
  });

  // 页面关闭 / 切后台时释放资源
  // 真正离开页面才释放资源（放进往返缓存 bfcache 时不要销毁，否则"后退"会白屏）
  window.addEventListener('pagehide', (e) => {
    if (!e.persisted) disposeAll();
  });
  window.addEventListener('beforeunload', disposeAll);
  document.addEventListener('visibilitychange', () => {
    // 后台时停掉识别循环，回来再恢复（省电，避免后台持续跑 wasm）
    if (!app.tracker || !app.tracker.landmarker) return;
    if (document.hidden && app.running) {
      app.tracker.running = false;
      if (app.tracker.raf) cancelAnimationFrame(app.tracker.raf);
    } else if (!document.hidden && app.running && !app.tracker.running) {
      app.tracker.running = true;
      app.tracker.lastTimestamp = 0;
      app.tracker.raf = requestAnimationFrame(app.tracker._tick);
    }
  });
}

function disposeAll() {
  if (app.disposed) return;
  app.disposed = true;
  try {
    app.tracker && app.tracker.dispose(); // 停 MediaStream + close landmarker
  } catch (e) {
    /* ignore */
  }
  try {
    app.fireworks && app.fireworks.dispose();
    app.stars && app.stars.geometry.dispose();
    app.renderer && app.renderer.dispose();
  } catch (e) {
    /* ignore */
  }
}

/* ================================================================
 *  9. 启动
 * ================================================================ */
function boot() {
  // 移动端浏览器地址栏会改变视口高度，简单防抖
  let rt = 0;
  window.addEventListener('resize', () => {
    clearTimeout(rt);
    rt = setTimeout(onResize, 120);
  });

  try {
    initThree();
  } catch (err) {
    handleFatal(err);
    return;
  }

  app.tracker = new HandTracker({
    video: dom.video,
    overlay: dom.overlay,
    onResult: handleResult,
    onStatus: (text) => {
      dom.loadingText.textContent = text;
    },
    onProgress: (received, total) => {
      if (!total) {
        setProgress(0.5);
        dom.loadingText.textContent = `正在下载手势模型… ${(received / 1048576).toFixed(1)} MB`;
        return;
      }
      const ratio = clamp(received / total, 0, 0.98);
      setProgress(ratio);
      dom.loadingText.textContent = `正在下载手势模型 ${(received / 1048576).toFixed(1)} / ${(
        total / 1048576
      ).toFixed(1)} MB`;
    },
    onError: (msg) => {
      // 摄像头中途中断等非致命错误
      showFatal('摄像头中断', msg, true);
      app.running = false;
    },
  });

  bindUI();
  animate();

  // 调试钩子：控制台里 __fw.spawn('heart') 可手动放一朵（不用摄像头也能验证渲染）
  window.__fw = {
    app,
    CFG,
    spawn(kind = 'heart', x = 0, y = 0.5, z = 0) {
      return app.fireworks.spawnBurst(kind, new THREE.Vector3(x, y, z), 1);
    },
  };

  // 首屏提示
  dom.statModel.textContent = '未加载';
  dom.statCamera.textContent = '未开启';
  if (IS_MOBILE) document.body.classList.add('is-mobile');
}

boot();
