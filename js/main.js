/**
 * main.js — 组合根（Composition Root）
 *
 * 单向数据流：
 *   摄像头帧 → 关键点平滑 → 手势分类 → 状态机 → firework:triggered 事件 → 粒子系统
 *
 * 这个文件是唯一允许"同时认识多个模块"的地方：
 * 它把事件转成调用，模块之间彼此不可见，因此任何一环都能单独替换 / 测试。
 */

import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { AfterimagePass } from 'three/addons/postprocessing/AfterimagePass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';

import { CONFIG, qualityProfile } from './config.js';
import { EventBus, EVENTS } from './core/event-bus.js';
import { OneEuroVec, clamp, RingStat } from './core/math.js';
import { CameraSource, CAMERA_ERRORS } from './camera.js';
import { detectHandFrame } from './gesture-detector.js';
import { GestureStateMachine, MODES } from './gesture-state-machine.js';
import { FireworkSystem } from './firework-system.js';
import { MockHandSource } from './mock-hand.js';
import { UI } from './ui.js';

class App {
  constructor() {
    this.config = CONFIG;
    this.paused = false;
    this.quality = 'high';
    this.mockMode = new URLSearchParams(location.search).has('mock');
    this.started = false;
    this.cameraMode = true;

    this.bus = new EventBus({ debug: this.config.debug.logEvents });

    this.clock = new THREE.Clock();
    this.frameStat = new RingStat(90);
    this.renderFps = 0;
    this._fpsWindow = { start: performance.now(), frames: 0 };
    this._hudAcc = 0;
    this._degradeCooldown = 0;

    // 手掌中心的 One Euro 平滑（归一化坐标 2 维）
    this.palmFilter = new OneEuroVec(2, this.config.smoothing.palm);
    this._lastHandAt = 0;

    this._initThree();
    this._initModules();
    this._bindEvents();
    this._loop = this._loop.bind(this);
    requestAnimationFrame(this._loop);
  }

  /* ================================ 初始化 ================================ */

  _initThree() {
    const canvas = document.getElementById('scene');
    this.canvas = canvas;

    try {
      this.renderer = new THREE.WebGLRenderer({
        canvas,
        antialias: false,
        alpha: false,
        powerPreference: 'high-performance',
        stencil: false,
        depth: true,
      });
    } catch (err) {
      this.ui?.showError({
        code: 'WEBGL_UNAVAILABLE',
        message: 'WebGL 不可用',
        detail: String(err?.message ?? err),
        hint: '请在浏览器设置中开启硬件加速，或更换 Chrome / Edge / Safari 最新版。',
      });
      throw err;
    }

    this.renderer.setClearColor(new THREE.Color(this.config.render.background), 1);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.NoToneMapping;

    const profile = qualityProfile();
    const maxRatio = this.quality === 'high'
      ? (profile.pixelRatioCap ?? 2)
      : (profile.pixelRatioCap ?? 1);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, maxRatio));

    this.scene = new THREE.Scene();
    this.scene.fog = new THREE.FogExp2(0x05060d, 0.018);

    const w = window.innerWidth;
    const h = window.innerHeight;
    this.camera = new THREE.PerspectiveCamera(this.config.render.fov, w / h, 0.1, 100);
    this.camera.position.set(0, 0, this.config.render.cameraZ);
    this.camera.lookAt(0, 0, 0);

    this.renderer.setSize(w, h, false);

    // ---- 后期：残影（拖尾）→ 辉光 → 输出 ----
    this.composer = new EffectComposer(this.renderer);
    this.composer.setPixelRatio(this.renderer.getPixelRatio());
    this.composer.setSize(w, h);

    this.renderPass = new RenderPass(this.scene, this.camera);
    this.afterimagePass = new AfterimagePass(profile.afterimageDamp ?? 0.82);
    this.afterimagePass.enabled = !!profile.afterimage;
    this.bloomPass = new UnrealBloomPass(
      new THREE.Vector2(w, h),
      profile.bloomStrength ?? 0.85,
      profile.bloomRadius ?? 0.55,
      profile.bloomThreshold ?? 0.18
    );
    this.bloomPass.enabled = !!profile.bloom;
    this.outputPass = new OutputPass();

    this.composer.addPass(this.renderPass);
    this.composer.addPass(this.afterimagePass);
    this.composer.addPass(this.bloomPass);
    this.composer.addPass(this.outputPass);

    this._updateWorldMetrics(w, h);
  }

  _initModules() {
    this.fireworks = new FireworkSystem({
      scene: this.scene,
      config: this.config,
      bus: this.bus,
      quality: this.quality,
    });

    this.stateMachine = new GestureStateMachine({
      bus: this.bus,
      config: this.config.stateMachine,
    });

    this.cameraSource = new CameraSource({
      video: document.getElementById('cam'),
      overlay: document.getElementById('landmarks'),
      config: this.config,
      bus: this.bus,
    });

    this.ui = new UI({
      config: this.config,
      bus: this.bus,
      actions: {
        onStart: (withCamera) => this.start(withCamera),
        onTogglePause: () => this.togglePause(),
        onClear: () => { this.fireworks.clear(); this.ui.toast('已清空粒子', 'success', 1200); },
        onToggleQuality: () => this.setQuality(this.quality === 'high' ? 'low' : 'high'),
        onQualityChange: (mode) => this.setQuality(mode),
        onToggleLandmarks: (value) => this.toggleLandmarks(value),
        onRetakeCamera: () => this.retakeCamera(),
        onDemo: (type) => this.spawnDemo(type),
        onToggleFullscreen: () => this.toggleFullscreen(),
        onMouseMode: () => this.enableMouseMode(),
      },
    });
    this.ui.mount();
    this.ui.showBoot();
    window.__fw = this; // 方便现场在控制台调参
  }

  _bindEvents() {
    this.bus.on(EVENTS.HAND_FRAME, (frame) => this._onHandFrame(frame));

    this.bus.on(EVENTS.FIREWORK_TRIGGERED, (payload) => {
      const world = this._toWorld(payload.position);
      this.fireworks.spawn({
        gesture: payload.gesture,
        position: world,
        scale: payload.scale ?? 1,
        source: payload.source,
      });
      if (payload.source === 'gesture' || payload.source === 'recover') {
        this.ui.toast(
          `${this.config.ui.gestureLabels[payload.gesture]?.name ?? payload.gesture} · 烟花已绽放`,
          'success',
          1200
        );
      }
    });

    this.bus.on(EVENTS.ERROR_OCCURRED, (err) => this._onError(err));
    this.bus.on(EVENTS.ERROR_CLEARED, () => this.ui.hideError());

    // 鼠标 / 触摸兜底
    const pointerDown = (e) => {
      if (e.target.closest?.('.controls, .debug-panel, .topbar, .error-card, .boot')) return;
      const nx = e.clientX / window.innerWidth;
      const ny = e.clientY / window.innerHeight;
      this.fireworks.spawn({
        gesture: 'auto',
        position: this._toWorld({ x: nx, y: ny }),
        scale: 0.95,
        source: 'mouse',
      });
    };
    this.canvas.addEventListener('pointerdown', pointerDown);

    window.addEventListener('resize', () => this._onResize());
    window.addEventListener('orientationchange', () => setTimeout(() => this._onResize(), 200));
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        this.clock.getDelta(); // 丢弃后台累积的时间
      }
    });

    this.canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      this._onError({
        code: 'WEBGL_CONTEXT_LOST',
        message: '图形上下文丢失',
        detail: 'GPU 资源被系统回收',
        hint: '刷新页面即可恢复；若频繁出现请切换到低画质。',
      });
    });

    window.addEventListener('error', (e) => {
      console.error('[app] uncaught', e.error ?? e.message);
    });
    window.addEventListener('unhandledrejection', (e) => {
      console.error('[app] unhandled rejection', e.reason);
    });
  }

  /* ================================ 启动流程 ================================ */

  async start(withCamera) {
    if (this.started) return;
    this.started = true;
    this.ui.setBootStatus('正在初始化…');

    if (!withCamera || this.mockMode) {
      this.cameraMode = false;
      this.ui.hideBoot();
      this.ui.toast(this.mockMode ? '模拟手势模式已启动' : '鼠标模式：点击画面放烟花', 'success');
      this._startMockIfNeeded();
      return;
    }

    this.ui.setBootStatus('正在申请摄像头权限…');
    const ok = await this.cameraSource.init();
    if (ok) {
      this.cameraSource.start();
      this.stateMachine.setError(null);
      this.ui.hideError();
      this.ui.hideBoot();
      this.ui.setBootStatus('');
      this.ui.toast('摄像头已就绪，举起手试试', 'success');
    } else {
      this.ui.setBootStatus('摄像头不可用，可点击「仅用鼠标体验」');
      this.ui.showBoot();
    }
  }

  _startMockIfNeeded() {
    if (!this.mockMode) return;
    const param = new URLSearchParams(location.search).get('mock');
    const seq = param && param !== '1'
      ? param.split(',').map((s) => (s === 'none' ? null : s))
      : ['num_1', 'num_2', 'num_3', 'num_4', 'num_5', 'num_6', 'heart', 'fist', null];
    this.mock = new MockHandSource({ bus: this.bus, config: this.config, sequence: seq });
    this.mock.start();
  }

  async retakeCamera() {
    this.ui.setBootStatus('正在重新连接摄像头…');
    const ok = await this.cameraSource.init();
    if (ok) {
      this.cameraSource.start();
      this.stateMachine.setError(null);
      this.ui.hideError();
      this.ui.toast('摄像头已重新连接', 'success');
      this.cameraMode = true;
    } else {
      this.ui.showError({
        ...CAMERA_ERRORS.PERMISSION_DENIED,
        detail: '重新授权失败，可先用鼠标模式体验',
      });
    }
  }

  enableMouseMode() {
    this.cameraMode = false;
    this.cameraSource.stop();
    this.ui.hideBoot();
    this.ui.toast('已切换到鼠标模式：点击画面放烟花', 'warn', 2600);
  }

  /* ================================ 帧处理 ================================ */

  _onHandFrame(frame) {
    const detection = detectHandFrame(frame, this.config.gestures);

    if (detection.hand) {
      const now = frame.timestamp;
      const dt = this._lastHandAt ? clamp((now - this._lastHandAt) / 1000, 1 / 240, 0.2) : 1 / 30;
      this._lastHandAt = now;
      const raw = [detection.hand.palmCenter.x, detection.hand.palmCenter.y];
      const smoothed = this.palmFilter.filter(raw, dt);
      detection.hand.palmCenter = { x: smoothed[0], y: smoothed[1], z: 0 };
    } else if (performance.now() - this._lastHandAt > 350) {
      this.palmFilter.reset();
    }

    this.stateMachine.update(detection, frame.timestamp);
  }

  _toWorld(position) {
    const { x = 0.5, y = 0.5 } = position ?? {};
    const halfH = this.worldHeight * 0.5;
    const halfW = this.worldWidth * 0.5;
    return new THREE.Vector3(
      clamp((x - 0.5) * 2, -1.05, 1.05) * halfW * 0.92,
      clamp((0.5 - y) * 2, -1.05, 1.05) * halfH * 0.94,
      0
    );
  }

  _updateWorldMetrics(w, h) {
    const dist = this.camera.position.z;
    const vFov = (this.camera.fov * Math.PI) / 180;
    this.worldHeight = 2 * Math.tan(vFov / 2) * dist;
    this.worldWidth = this.worldHeight * (w / h);
  }

  /* ================================ 控制 ================================ */

  togglePause() {
    this.paused = !this.paused;
    this.stateMachine.setPaused(this.paused);
    this.fireworks.setPaused(this.paused);
    if (this.paused) this.cameraSource.pause();
    else this.cameraSource.resume();
    this.ui.setPaused(this.paused);
    this.ui.toast(this.paused ? '已暂停' : '已继续', 'warn', 1200);
  }

  setQuality(mode) {
    this.quality = mode === 'low' ? 'low' : 'high';
    this.config.quality.mode = this.quality;
    const p = qualityProfile();

    const ratio = Math.min(window.devicePixelRatio || 1, p.pixelRatioCap ?? 1);
    this.renderer.setPixelRatio(ratio);
    this.composer.setPixelRatio(ratio);
    this.bloomPass.enabled = !!p.bloom;
    this.afterimagePass.enabled = !!p.afterimage;
    if (p.afterimageDamp != null) this.afterimagePass.uniforms.damp.value = p.afterimageDamp;
    this.fireworks.setQuality(this.quality);
    this.fireworks.setPixelRatio(ratio);
    this.ui.setQualityLabel(this.quality);
    this._onResize();
    this.ui.toast(`画质：${this.quality === 'high' ? '高' : '低'}`, 'info', 1400);
  }

  toggleLandmarks(explicit) {
    const next = explicit ?? !this.config.ui.showLandmarks;
    this.config.ui.showLandmarks = !!next;
    this.cameraSource.setDrawLandmarks(!!next);
    this.ui.setLandmarksLabel(!!next);
  }

  toggleFullscreen() {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen?.().catch(() => {});
    } else {
      document.exitFullscreen?.();
    }
  }

  spawnDemo(type) {
    const gesture = !type || type === 'random' ? 'auto' : type;
    this.fireworks.spawn({
      gesture,
      position: { x: (Math.random() - 0.5) * 3, y: (Math.random() - 0.5) * 1.6, z: 0 },
      scale: 1,
      source: 'demo',
    });
  }

  /**
   * 现场诊断：控制台执行 window.__fw.diagnose()，
   * 一次性拿到摄像头 / 模型 / WebGL / 帧率 / 粒子 / 状态机快照。
   */
  diagnose() {
    const cam = this.cameraSource?.getStats?.() ?? {};
    const gl = this.renderer?.getContext?.();
    const fw = this.fireworks?.getStats?.() ?? {};
    const sm = this.stateMachine?.snapshot?.() ?? {};
    const webglInfo = gl
      ? {
          version: gl.getParameter(gl.VERSION),
          renderer: (() => {
            const ext = gl.getExtension('WEBGL_debug_renderer_info');
            return ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : 'unknown';
          })(),
          vendor: gl.getParameter(gl.VENDOR),
          maxTexture: gl.getParameter(gl.MAX_TEXTURE_SIZE),
          contextLost: gl.isContextLost?.() ?? false,
        }
      : null;

    const report = {
      time: new Date().toISOString(),
      secureContext: window.isSecureContext,
      mediaDevices: !!navigator.mediaDevices,
      camera: cam,
      webgl: webglInfo,
      quality: this.quality,
      pixelRatio: this.renderer?.getPixelRatio?.() ?? null,
      particles: fw,
      stateMachine: { mode: sm.mode, hasHand: sm.hasHand, candidate: sm.candidate, lastTrigger: sm.lastTrigger },
      input: this.mockMode ? 'mock' : (this.cameraMode ? 'camera' : 'mouse'),
    };
    console.table?.(report);
    return report;
  }

  _onError(err) {
    if (!err) return;
    console.error('[app] error', err);
    // 这些错误会让整条手势链路不可用，直接进入 ERROR 模式
    const hardErrors = new Set([
      'PERMISSION_DENIED', 'DEVICE_BUSY', 'NO_DEVICE', 'MODEL_LOAD_FAILED',
      'INSECURE_CONTEXT', 'WEBGL_UNAVAILABLE', 'WEBGL_CONTEXT_LOST', 'CAMERA_UNKNOWN',
    ]);
    if (hardErrors.has(err.code)) {
      this.stateMachine.setError(err);
      this.cameraSource.pause();
    }
    this.ui.showError(err);
  }

  _onResize() {
    const w = window.innerWidth;
    const h = window.innerHeight;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h, false);
    this.composer.setSize(w, h);
    this.bloomPass.resolution.set(w, h);
    this._updateWorldMetrics(w, h);
  }

  /* ================================ 主循环 ================================ */

  _loop() {
    requestAnimationFrame(this._loop);
    const dt = Math.min(this.clock.getDelta(), 0.1);
    const t0 = performance.now();

    if (!this.paused) this.fireworks.update(dt);

    // 渲染
    const usePost = this.quality === 'high' && (this.bloomPass.enabled || this.afterimagePass.enabled);
    if (usePost) this.composer.render(dt);
    else this.renderer.render(this.scene, this.camera);

    const cost = performance.now() - t0;
    this.frameStat.push(cost);
    this._trackFps();
    this._adaptiveQuality(cost);

    this._hudAcc += dt;
    const hudInterval = 1 / (this.config.ui.hudHz || 8);
    if (this._hudAcc >= hudInterval) {
      this._hudAcc = 0;
      this.ui.updateHud({
        snapshot: this.stateMachine.snapshot(performance.now()),
        perf: { renderFps: this.renderFps, frameMs: this.frameStat.mean },
        particles: this.fireworks.getStats(),
        camera: this.mockMode
          ? { fps: 0, inferenceMs: 0, simulated: true }
          : this.cameraSource.getStats(),
      });
    }
  }

  _trackFps() {
    this._fpsWindow.frames++;
    const now = performance.now();
    const elapsed = now - this._fpsWindow.start;
    if (elapsed >= 500) {
      this.renderFps = (this._fpsWindow.frames * 1000) / elapsed;
      this._fpsWindow = { start: now, frames: 0 };
    }
  }

  /** 连续超预算则自动降级，而不是直接掉帧到不可用 */
  _adaptiveQuality(cost) {
    const cfg = this.config.quality.adaptive;
    if (!cfg.enabled || this.quality === 'low' || !this.started) return;

    const now = performance.now();
    if (now < this._degradeCooldown) return;

    const budget = cfg.frameBudgetMs;
    const over = this.frameStat.percentile(0.9) > budget && this.frameStat.mean > budget * 0.82;
    if (over && this.frameStat.count >= 60) {
      this._degradeCooldown = now + 15000;
      this.setQuality('low');
      this.ui.toast('帧耗时偏高，已自动降级到低画质', 'warn', 3000);
    }
  }
}

/* ================================ 引导 ================================ */

function boot() {
  try {
    const app = new App();
    // 尽早暴露：即使后续 ui.mount 抛错，控制台也能拿到实例用于诊断
    if (!window.__fw) window.__fw = app;
    // 自动进入：URL 带 ?autostart=1 时跳过启动页
    if (new URLSearchParams(location.search).get('autostart') === '1') {
      app.start(true);
    }
  } catch (err) {
    console.error('[boot] failed', err);
    const card = document.getElementById('error-card');
    if (card) {
      card.hidden = false;
      const title = document.getElementById('error-title');
      const msg = document.getElementById('error-message');
      const hint = document.getElementById('error-hint');
      if (title) title.textContent = '页面初始化失败';
      if (msg) msg.textContent = String(err?.message ?? err);
      if (hint) hint.textContent = '请确认浏览器支持 WebGL2，并通过本地服务器（而非 file://）打开页面。';
    }
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot);
} else {
  boot();
}

export { MODES };
