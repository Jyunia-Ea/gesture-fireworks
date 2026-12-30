/**
 * camera.js — 摄像头采集 + MediaPipe HandLandmarker 推理源
 *
 * 职责边界：
 *  - 只负责"拿到手部关键点"，不做任何手势语义判断，也不碰 Three.js；
 *  - 输出统一 HandFrame：
 *      { timestamp, source, aspect, mirrored, hands:[{handedness, score, landmarks:[{x,y,z}]}], inferenceMs }
 *  - 坐标已转换为"显示坐标系"（默认镜像，与用户照镜子一致），下游无需再翻转。
 *
 * 错误全部结构化：{ code, message, hint, fatal }
 */

import { HandLandmarker, FilesetResolver } from '@mediapipe/tasks-vision';
import { EVENTS } from './core/event-bus.js';

export const CAMERA_ERRORS = {
  PERMISSION_DENIED: {
    code: 'PERMISSION_DENIED',
    message: '摄像头权限被拒绝',
    hint: '点击地址栏左侧的摄像头图标，允许本页面访问摄像头后点击「重新授权」。',
    fatal: false,
  },
  DEVICE_BUSY: {
    code: 'DEVICE_BUSY',
    message: '摄像头被其它应用占用',
    hint: '关闭正在使用摄像头的应用（会议软件、相机、其它浏览器标签页）后重试。',
    fatal: false,
  },
  NO_DEVICE: {
    code: 'NO_DEVICE',
    message: '未找到可用摄像头',
    hint: '接入外接摄像头，或改用鼠标点击模式体验。',
    fatal: false,
  },
  MODEL_LOAD_FAILED: {
    code: 'MODEL_LOAD_FAILED',
    message: '手势模型加载失败',
    hint:
      '先确认 models/hand_landmarker.task 存在（约 7.5MB）。' +
      '若文件正常仍失败，多半是显卡驱动 / WebGL 加速问题：点下方「改用 CPU 重试」，' +
      '或刷新后访问 ?delegate=CPU。',
    fatal: true,
  },
  INSECURE_CONTEXT: {
    code: 'INSECURE_CONTEXT',
    message: '需要安全上下文（HTTPS 或 localhost）',
    hint: '通过 http://localhost:8000 或 https 访问，file:// 无法申请摄像头权限。',
    fatal: false,
  },
  INFERENCE_TIMEOUT: {
    code: 'INFERENCE_TIMEOUT',
    message: '推理超时',
    hint: '已自动降低推理频率，可切换低画质或关闭其它占用 GPU 的程序。',
    fatal: false,
  },
  CAMERA_UNKNOWN: {
    code: 'CAMERA_UNKNOWN',
    message: '摄像头启动失败',
    hint: '刷新页面重试，或在系统设置中检查摄像头隐私开关。',
    fatal: false,
  },
};

/** MediaPipe 手部骨骼连接（用于调试绘制） */
export const HAND_CONNECTIONS = [
  [0, 1], [1, 2], [2, 3], [3, 4],
  [0, 5], [5, 6], [6, 7], [7, 8],
  [5, 9], [9, 10], [10, 11], [11, 12],
  [9, 13], [13, 14], [14, 15], [15, 16],
  [13, 17], [17, 18], [18, 19], [19, 20],
  [0, 17],
];

export class CameraSource {
  /**
   * @param {{video:HTMLVideoElement, overlay?:HTMLCanvasElement, config:object, bus:object}} opts
   */
  constructor({ video, overlay, config, bus }) {
    this.video = video;
    this.overlay = overlay;
    this.config = config;
    this.bus = bus;

    this.landmarker = null;
    this.stream = null;
    this.devices = [];
    this.deviceId = config.camera.deviceId || '';

    this.running = false;
    this.paused = false;
    this.mirrored = config.camera.mirrored;
    this.aspect = 16 / 9;
    this.resolution = { width: 0, height: 0 };

    this.drawLandmarks = config.ui.showLandmarks;
    this._rvfcId = null;
    this._rafId = null;
    this._busy = false;
    this._lastInferAt = 0;
    this._lastTs = 0;
    this._lastVideoTime = -1;

    this.stats = {
      fps: 0,
      inferenceMs: 0,
      frames: 0,
      skipped: 0,
      timeouts: 0,
      lastFrameAt: 0,
    };
    this._fpsWindow = { start: 0, count: 0 };
    this.handFrame = null;
    this.lastResult = null;
  }

  /* ------------------------------ 初始化 ------------------------------ */

  async init() {
    if (!window.isSecureContext) {
      this._fail(CAMERA_ERRORS.INSECURE_CONTEXT);
      return false;
    }
    this._emitState('requesting-permission');
    const cameraOk = await this._openCamera();
    if (!cameraOk) return false;
    if (!this.landmarker) await this._loadModel();
    return !!this.landmarker;
  }

  async _openCamera(deviceId = this.deviceId) {
    if (!navigator.mediaDevices?.getUserMedia) {
      this._fail(CAMERA_ERRORS.CAMERA_UNKNOWN);
      return false;
    }
    this.stopStream();
    try {
      const c = this.config.camera;
      const constraints = {
        audio: false,
        video: {
          deviceId: deviceId ? { exact: deviceId } : undefined,
          width: { ideal: c.width },
          height: { ideal: c.height },
          frameRate: { ideal: c.frameRate, max: c.frameRate },
          facingMode: deviceId ? undefined : c.facingMode,
        },
      };
      const stream = await navigator.mediaDevices.getUserMedia(constraints);
      this.stream = stream;
      this.video.srcObject = stream;
      this.video.muted = true;
      this.video.playsInline = true;
      await this.video.play().catch(() => {});
      await this._waitVideoReady();

      const track = stream.getVideoTracks()[0];
      const settings = track?.getSettings?.() ?? {};
      this.resolution = {
        width: settings.width || this.video.videoWidth || c.width,
        height: settings.height || this.video.videoHeight || c.height,
      };
      this.deviceId = settings.deviceId || deviceId || '';
      this.aspect = this.resolution.width / this.resolution.height || 16 / 9;

      this.devices = await this._listDevices();
      this._emitState('camera-ready', { resolution: this.resolution, deviceId: this.deviceId });
      return true;
    } catch (err) {
      const code =
        err?.name === 'NotAllowedError' || err?.name === 'SecurityError'
          ? 'PERMISSION_DENIED'
          : err?.name === 'NotReadableError' || err?.name === 'AbortError'
            ? 'DEVICE_BUSY'
            : err?.name === 'NotFoundError' || err?.name === 'OverconstrainedError'
              ? 'NO_DEVICE'
              : 'CAMERA_UNKNOWN';
      this._fail(CAMERA_ERRORS[code], err);
      return false;
    }
  }

  async _listDevices() {
    try {
      const list = await navigator.mediaDevices.enumerateDevices();
      return list.filter((d) => d.kind === 'videoinput').map((d, i) => ({
        deviceId: d.deviceId,
        label: d.label || `摄像头 ${i + 1}`,
      }));
    } catch {
      return [];
    }
  }

  _waitVideoReady(timeout = 4000) {
    return new Promise((resolve) => {
      if (this.video.readyState >= 2) return resolve();
      const done = () => {
        this.video.removeEventListener('loadeddata', done);
        resolve();
      };
      this.video.addEventListener('loadeddata', done);
      setTimeout(done, timeout);
    });
  }

  /**
   * 模型加载：分阶段尝试，绝不在"即将成功"时提前放弃。
   *
   * 顺序：本地模型 + GPU → 本地模型 + CPU → 远程模型 + CPU
   * 只有在「真正抛错」或「超过硬超时(hardLoadTimeoutMs, 默认 120s)」时才换下一个方案。
   * 先前版本用 25s 超时强制切 CPU，会在慢机器上把一次即将完成的 GPU 初始化掐掉，
   * 反而让用户永远等不到结果（日志里 "Graph successfully started running" 出现在超时之后）。
   *
   * URL 参数：?delegate=CPU 可跳过 GPU 直接走 CPU（老显卡 / 无硬件加速时最快）。
   */
  async _loadModel() {
    const inf = this.config.inference;
    const params = new URLSearchParams(location.search);

    // bootstrap.js 探测到的 CDN 源；wasm 与远程模型跟着走，避免多源混用
    const base = typeof window !== 'undefined' && window.__CDN_BASE__ ? window.__CDN_BASE__ : null;
    const wasmRoot = base ? base + '@mediapipe/tasks-vision@0.10.14/wasm' : inf.wasmRoot;
    // 注意：模型文件不在 tasks-vision 的 npm 包里，远程兜底必须用官方 storage 地址
    const modelRemote = inf.modelRemote;

    const forced = (params.get('delegate') || '').toUpperCase();
    const delegates = forced === 'GPU' || forced === 'CPU' ? [forced] : ['GPU', 'CPU'];
    const hardMs = inf.hardLoadTimeoutMs ?? 120000;

    this._emitState('loading-model', { elapsedMs: 0, delegate: delegates[0] });

    try {
      const fileset = await FilesetResolver.forVisionTasks(wasmRoot);
      const create = (modelAssetPath, delegate) =>
        HandLandmarker.createFromOptions(fileset, {
          baseOptions: { modelAssetPath, delegate },
          runningMode: 'VIDEO',
          numHands: inf.numHands,
          minHandDetectionConfidence: inf.minHandDetectionConfidence,
          minHandPresenceConfidence: inf.minHandPresenceConfidence,
          minTrackingConfidence: inf.minTrackingConfidence,
        });

      const attempts = delegates.map((d) => ({ model: inf.modelLocal, delegate: d }));
      if (inf.allowRemoteFallback !== false) {
        attempts.push({ model: modelRemote, delegate: 'CPU', remote: true });
      }

      let lastErr = null;
      for (let i = 0; i < attempts.length; i++) {
        const { model, delegate, remote } = attempts[i];
        const stopProgress = this._beginModelProgress(delegate);
        try {
          const landmarker = await this._createWithHardTimeout(create, model, delegate, hardMs);
          this.landmarker = landmarker;
          this._emitState('ready', { delegate });
          return true;
        } catch (err) {
          lastErr = err;
          console.warn(`[camera] ${delegate}${remote ? '(远程模型)' : ''} 初始化失败，尝试下一方案：`, err?.message ?? err);
        } finally {
          stopProgress();
        }
      }

      throw lastErr ?? new Error('所有模型加载方案均失败');
    } catch (err) {
      this._fail(CAMERA_ERRORS.MODEL_LOAD_FAILED, err);
      return false;
    }
  }

  /** 每秒上报一次加载进度，让用户知道"它在干活"而不是卡死 */
  _beginModelProgress(delegate) {
    const t0 = performance.now();
    this._emitState('loading-model', { elapsedMs: 0, delegate });
    const timer = setInterval(() => {
      this._emitState('loading-model', {
        elapsedMs: Math.round(performance.now() - t0),
        delegate,
      });
    }, 1000);
    return () => clearInterval(timer);
  }

  /**
   * 硬超时只作为"防挂死"的安全网（默认 120s），不做"性能淘汰"。
   * 超时后不再使用该结果，若它稍后返回则立即关闭，避免占用显存。
   */
  _createWithHardTimeout(create, model, delegate, ms) {
    const pending = create(model, delegate);
    let settled = false;
    pending.then((lm) => {
      if (settled && this.landmarker !== lm) lm?.close?.();
    }).catch(() => {});
    return Promise.race([
      pending,
      new Promise((_, reject) => {
        setTimeout(() => {
          settled = true;
          reject(new Error(`model-${delegate} 超过 ${Math.round(ms / 1000)}s 未完成`));
        }, ms);
      }),
    ]);
  }

  /* ------------------------------ 运行循环 ------------------------------ */

  start() {
    if (!this.landmarker || this.running) return;
    this.running = true;
    this.paused = false;
    this._lastInferAt = 0;
    this._scheduleFrame();
    this._emitState('running');
  }

  _scheduleFrame() {
    if (!this.running) return;
    if (typeof this.video.requestVideoFrameCallback === 'function') {
      this._rvfcId = this.video.requestVideoFrameCallback(() => {
        this._tick();
        this._scheduleFrame();
      });
    } else {
      this._rafId = requestAnimationFrame(() => {
        this._tick();
        this._scheduleFrame();
      });
    }
  }

  _tick() {
    if (!this.running || this.paused || this._busy) return;
    if (document.hidden) return;

    const now = performance.now();
    const minInterval = 1000 / this.config.inference.maxFps;
    if (now - this._lastInferAt < minInterval) return;
    // 同一帧视频不重复推理
    if (this.video.currentTime === this._lastVideoTime && this.lastResult) {
      this._draw();
      return;
    }
    this._lastInferAt = now;
    this._lastVideoTime = this.video.currentTime;

    this._busy = true;
    const t0 = performance.now();
    const ts = Math.max(now, this._lastTs + 1);
    this._lastTs = ts;

    try {
      const result = this.landmarker.detectForVideo(this.video, ts);
      const dt = performance.now() - t0;
      this.stats.frames++;
      this.stats.inferenceMs = this.stats.inferenceMs
        ? this.stats.inferenceMs * 0.85 + dt * 0.15
        : dt;
      this.lastResult = result;

      const hands = (result.landmarks ?? []).map((lms, i) => {
        const handednessRaw = result.handedness?.[i]?.[0];
        let label = handednessRaw?.categoryName ?? 'Right';
        if (this.mirrored) label = label === 'Left' ? 'Right' : 'Left';
        return {
          handedness: label,
          score: handednessRaw?.score ?? 0.8,
          // 镜像：直接翻转 x，让下游与画面一致
          landmarks: lms.map((p) => ({
            x: this.mirrored ? 1 - p.x : p.x,
            y: p.y,
            z: p.z ?? 0,
          })),
        };
      });

      this._updateFps();
      const frame = {
        timestamp: now,
        source: 'camera',
        aspect: this.aspect,
        mirrored: this.mirrored,
        hands,
        inferenceMs: dt,
        stats: { ...this.stats },
      };
      this.handFrame = frame;
      this.bus.emit(EVENTS.HAND_FRAME, frame);
      this._draw();
    } catch (err) {
      console.error('[camera] infer failed', err);
      this.stats.timeouts++;
      if (this.stats.timeouts % 30 === 1) {
        this.bus.emit(EVENTS.ERROR_OCCURRED, CAMERA_ERRORS.INFERENCE_TIMEOUT);
      }
    } finally {
      this._busy = false;
    }
  }

  _updateFps() {
    const now = performance.now();
    if (!this._fpsWindow.start) this._fpsWindow.start = now;
    this._fpsWindow.count++;
    const elapsed = now - this._fpsWindow.start;
    if (elapsed >= 1000) {
      this.stats.fps = Math.round((this._fpsWindow.count * 1000) / elapsed);
      this._fpsWindow = { start: now, count: 0 };
    }
    this.stats.lastFrameAt = now;
  }

  /* ------------------------------ 绘制关键点 ------------------------------ */

  _draw() {
    if (!this.overlay) return;
    const ctx = this.overlay.getContext('2d');
    if (!ctx) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = this.overlay.clientWidth || 240;
    const h = this.overlay.clientHeight || 135;
    if (this.overlay.width !== Math.round(w * dpr) || this.overlay.height !== Math.round(h * dpr)) {
      this.overlay.width = Math.round(w * dpr);
      this.overlay.height = Math.round(h * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    if (!this.drawLandmarks) return;

    const hands = this.lastResult?.landmarks ?? [];
    if (!hands.length) {
      // 无手时画一个提示框
      ctx.strokeStyle = 'rgba(120, 200, 255, 0.25)';
      ctx.lineWidth = 1;
      ctx.strokeRect(8, 8, w - 16, h - 16);
      return;
    }

    // cover 映射：保持比例铺满预览框
    const videoAspect = this.aspect;
    const boxAspect = w / h;
    let scale = Math.max(w / videoAspect, h);
    let offsetX = (w - videoAspect * scale) / 2;
    let offsetY = (h - scale) / 2;
    if (boxAspect > videoAspect) {
      scale = h;
      offsetX = (w - videoAspect * scale) / 2;
      offsetY = 0;
    }
    const map = (p) => ({
      x: (this.mirrored ? 1 - p.x : p.x) * videoAspect * scale + offsetX,
      y: p.y * scale + offsetY,
    });

    for (const lms of hands) {
      ctx.strokeStyle = 'rgba(120, 220, 255, 0.85)';
      ctx.lineWidth = 1.5;
      for (const [a, b] of HAND_CONNECTIONS) {
        const pa = map(lms[a]);
        const pb = map(lms[b]);
        ctx.beginPath();
        ctx.moveTo(pa.x, pa.y);
        ctx.lineTo(pb.x, pb.y);
        ctx.stroke();
      }
      for (let i = 0; i < lms.length; i++) {
        const p = map(lms[i]);
        const tip = i === 4 || i === 8 || i === 12 || i === 16 || i === 20;
        ctx.beginPath();
        ctx.fillStyle = tip ? '#ffd166' : 'rgba(255,255,255,0.9)';
        ctx.arc(p.x, p.y, tip ? 2.6 : 1.7, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  setDrawLandmarks(on) {
    this.drawLandmarks = !!on;
    if (!on && this.overlay) {
      const ctx = this.overlay.getContext('2d');
      ctx?.clearRect(0, 0, this.overlay.width, this.overlay.height);
    } else {
      this._draw();
    }
  }

  /* ------------------------------ 控制 ------------------------------ */

  pause() {
    this.paused = true;
    this._emitState('paused');
  }

  resume() {
    if (!this.landmarker) return;
    this.paused = false;
    this._lastInferAt = 0;
    this._emitState('running');
  }

  async switchDevice(deviceId) {
    const ok = await this._openCamera(deviceId);
    if (ok && this.landmarker) {
      this.paused = false;
      this._lastInferAt = 0;
    }
    return ok;
  }

  async refreshDevices() {
    this.devices = await this._listDevices();
    return this.devices;
  }

  stopStream() {
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
    this.video.srcObject = null;
  }

  stop() {
    this.running = false;
    if (this._rvfcId != null && this.video.cancelVideoFrameCallback) {
      this.video.cancelVideoFrameCallback(this._rvfcId);
    }
    this._rvfcId = null;
    if (this._rafId != null) cancelAnimationFrame(this._rafId);
    this._rafId = null;
    this.stopStream();
    this._emitState('stopped');
  }

  dispose() {
    this.stop();
    try { this.landmarker?.close?.(); } catch { /* 忽略 */ }
    this.landmarker = null;
  }

  /* ------------------------------ 内部 ------------------------------ */

  _emitState(state, extra) {
    this.bus.emit(EVENTS.CAMERA_STATE, { state, ...extra });
  }

  _fail(error, err) {
    if (err) console.error(`[camera] ${error.code}`, err);
    this.bus.emit(EVENTS.ERROR_OCCURRED, { ...error });
    this._emitState('error', { error });
  }

  getStats() {
    return { ...this.stats, resolution: { ...this.resolution }, devices: this.devices, deviceId: this.deviceId };
  }
}
