/* ==========================================================================
 *  handtracker.js  —  摄像头 + MediaPipe Tasks Vision（HandLandmarker）
 *
 *  为什么选新版 Tasks Vision 而不是老的 @mediapipe/hands：
 *   - 新版是标准 ES Module，可以直接被 importmap 解析，不需要额外挂全局脚本；
 *   - wasm 与模型分离，模型可换成 modelAssetBuffer（我们自己 fetch，能显示加载进度）；
 *   - 官方仍在维护，VIDEO 模式直接吃 <video>，时间戳语义清晰。
 *
 *  版本必须成对匹配：
 *    @mediapipe/tasks-vision@0.10.14/vision_bundle.mjs
 *    @mediapipe/tasks-vision@0.10.14/wasm/            ← 同一版本目录
 * ========================================================================== */

import { HandLandmarker, FilesetResolver } from '@mediapipe/tasks-vision';
import { CFG } from './config.js';

/** 21 点骨架连线 */
export const HAND_CONNECTIONS = [
  [0, 1], [1, 2], [2, 3], [3, 4],
  [0, 5], [5, 6], [6, 7], [7, 8],
  [5, 9], [9, 10], [10, 11], [11, 12],
  [9, 13], [13, 14], [14, 15], [15, 16],
  [13, 17], [17, 18], [18, 19], [19, 20],
  [0, 17],
];

export class HandTracker {
  constructor({ video, overlay, onProgress, onResult, onError, onStatus }) {
    this.video = video;
    this.overlay = overlay;
    this.ctx = overlay.getContext('2d');
    this.onProgress = onProgress || (() => {});
    this.onResult = onResult || (() => {});
    this.onError = onError || (() => {});
    this.onStatus = onStatus || (() => {});

    this.landmarker = null;
    this.stream = null;
    this.running = false;
    this.raf = 0;
    this.lastDetect = 0;
    this.lastTimestamp = 0;
    this.lastResult = null;
    this.debug = false;
    this._tick = this._tick.bind(this);
  }

  /* ==================== 1. 加载模型 ==================== */

  async load() {
    if (this.landmarker) return this.landmarker;

    this.onStatus('正在加载 MediaPipe wasm…');
    const vision = await FilesetResolver.forVisionTasks(CFG.mediapipe.wasmPath);

    this.onStatus('正在下载手势模型…');
    const modelBuffer = await this._fetchModel();

    let lastErr = null;
    // 先试 GPU（快 2~3 倍），失败再退化到 CPU
    for (const delegate of ['GPU', 'CPU']) {
      try {
        this.onStatus(`正在初始化手部识别（${delegate}）…`);
        const lm = await HandLandmarker.createFromOptions(vision, {
          baseOptions: {
            modelAssetBuffer: new Uint8Array(modelBuffer), // 每次尝试都传独立副本
            delegate,
          },
          runningMode: 'VIDEO',
          numHands: CFG.mediapipe.numHands,
          minHandDetectionConfidence: 0.55,
          minHandPresenceConfidence: 0.5,
          minTrackingConfidence: 0.5,
        });
        this.landmarker = lm;
        this.onStatus(`手部识别就绪（${delegate}）`);
        return lm;
      } catch (err) {
        lastErr = err;
        console.warn(`[HandTracker] ${delegate} delegate 初始化失败，尝试下一个：`, err);
      }
    }
    throw lastErr || new Error('手部识别初始化失败');
  }

  /** 依次尝试本地副本 / Google 官方模型库，带下载进度 */
  async _fetchModel() {
    let lastErr = null;
    for (const url of CFG.mediapipe.modelUrls) {
      try {
        const res = await fetch(url, { mode: 'cors', cache: 'force-cache' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);

        const total = Number(res.headers.get('content-length')) || 0;

        if (!res.body || !res.body.getReader) {
          const buf = await res.arrayBuffer();
          return new Uint8Array(buf);
        }

        const reader = res.body.getReader();
        const chunks = [];
        let received = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          received += value.length;
          this.onProgress(received, total);
        }
        const out = new Uint8Array(received);
        let offset = 0;
        for (const c of chunks) {
          out.set(c, offset);
          offset += c.length;
        }
        return out.buffer;
      } catch (err) {
        lastErr = err;
        console.warn('[HandTracker] 模型地址失败，尝试下一个：', url, err);
      }
    }
    throw new Error(
      `手势模型加载失败（已尝试 ${CFG.mediapipe.modelUrls.length} 个地址）：` +
        `${lastErr && lastErr.message ? lastErr.message : '网络不可达'}`
    );
  }

  /* ==================== 2. 摄像头 ==================== */

  async startCamera() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error(
        '当前浏览器不支持 getUserMedia。请用 Chrome/Edge/Safari 最新版，并通过 http://localhost 或 https 打开。'
      );
    }
    if (!window.isSecureContext) {
      throw new Error(
        '摄像头只能在安全上下文使用：请通过 http://localhost:8000 访问，不要用 file:// 或局域网 IP。'
      );
    }

    const { width, height } = CFG.mediapipe.camera;
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        facingMode: 'user',
        width: { ideal: width },
        height: { ideal: height },
      },
    });

    this.video.srcObject = this.stream;
    // 某些浏览器需要显式 play()
    await this.video.play().catch(() => {});
    await this._waitVideoReady();

    // 摄像头被拔掉 / 被其他应用抢占
    this.stream.getVideoTracks().forEach((track) => {
      track.addEventListener('ended', () => {
        this.onError('摄像头画面已中断（可能被其他应用占用或设备被拔出）。');
      });
    });

    this._syncOverlaySize();
    this.running = true;
    this.lastTimestamp = 0;
    this.raf = requestAnimationFrame(this._tick);
    return this.stream;
  }

  _waitVideoReady() {
    return new Promise((resolve, reject) => {
      const t0 = performance.now();
      const check = () => {
        if (this.video.readyState >= 2 && this.video.videoWidth > 0) return resolve();
        if (performance.now() - t0 > 8000) return reject(new Error('摄像头打开超时，请重试。'));
        requestAnimationFrame(check);
      };
      check();
    });
  }

  _syncOverlaySize() {
    const w = this.video.videoWidth || 640;
    const h = this.video.videoHeight || 480;
    if (this.overlay.width !== w || this.overlay.height !== h) {
      this.overlay.width = w;
      this.overlay.height = h;
    }
  }

  /* ==================== 3. 识别主循环 ==================== */

  _tick() {
    if (!this.running) return;
    this.raf = requestAnimationFrame(this._tick);

    const now = performance.now();
    if (now - this.lastDetect < CFG.mediapipe.detectIntervalMs) return;

    const v = this.video;
    if (!this.landmarker || v.readyState < 2 || !v.videoWidth) return;

    this.lastDetect = now;

    // VIDEO 模式要求时间戳严格递增
    let ts = now;
    if (ts <= this.lastTimestamp) ts = this.lastTimestamp + 1;
    this.lastTimestamp = ts;

    let result = null;
    try {
      result = this.landmarker.detectForVideo(v, ts);
    } catch (err) {
      console.warn('[HandTracker] detectForVideo 异常：', err);
      return;
    }

    const hasHand = result && result.landmarks && result.landmarks.length > 0;
    const landmarks = hasHand ? result.landmarks[0] : null;
    const handScore =
      hasHand && result.handedness && result.handedness[0] && result.handedness[0][0]
        ? result.handedness[0][0].score
        : 0;

    this.lastResult = landmarks;
    this._draw(landmarks, result);
    this.onResult({ landmarks, handScore, hasHand });
  }

  /* ==================== 4. 预览叠加层绘制 ==================== */

  _draw(landmarks, result) {
    const ctx = this.ctx;
    const w = this.overlay.width;
    const h = this.overlay.height;
    const k = w / 640; // 线宽随分辨率缩放

    ctx.clearRect(0, 0, w, h);
    if (!landmarks) return;

    // 视频是镜像显示的，关键点也按 x' = 1 - x 镜像，才能和画面里的手对齐
    const pts = landmarks.map((p) => ({ x: (1 - p.x) * w, y: p.y * h }));

    // 连线
    ctx.lineWidth = 2 * k;
    ctx.strokeStyle = 'rgba(120, 220, 255, 0.55)';
    ctx.beginPath();
    for (const [a, b] of HAND_CONNECTIONS) {
      ctx.moveTo(pts[a].x, pts[a].y);
      ctx.lineTo(pts[b].x, pts[b].y);
    }
    ctx.stroke();

    // 关节点
    for (let i = 0; i < pts.length; i++) {
      const isTip = i === 4 || i === 8 || i === 12 || i === 16 || i === 20;
      ctx.beginPath();
      ctx.arc(pts[i].x, pts[i].y, (isTip ? 3.6 : 2.4) * k, 0, Math.PI * 2);
      ctx.fillStyle = isTip ? 'rgba(255, 240, 200, 0.95)' : 'rgba(150, 220, 255, 0.8)';
      ctx.fill();
    }

    // 调试模式：画出全部索引号
    if (this.debug) {
      ctx.font = `${11 * k}px ui-monospace, monospace`;
      ctx.fillStyle = 'rgba(255,255,255,0.9)';
      for (let i = 0; i < pts.length; i++) {
        ctx.fillText(String(i), pts[i].x + 5 * k, pts[i].y - 5 * k);
      }
    }

    // 拇指尖 - 食指尖：比心 / OK 的判定核心，直接把这条线画出来便于调试
    if (this.debug) {
      ctx.strokeStyle = 'rgba(255, 120, 170, 0.9)';
      ctx.lineWidth = 1.5 * k;
      ctx.beginPath();
      ctx.moveTo(pts[4].x, pts[4].y);
      ctx.lineTo(pts[8].x, pts[8].y);
      ctx.stroke();
    }
  }

  setDebug(on) {
    this.debug = !!on;
    if (!on) this.ctx.clearRect(0, 0, this.overlay.width, this.overlay.height);
  }

  /* ==================== 5. 释放 ==================== */

  stop() {
    this.running = false;
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;

    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
    if (this.video.srcObject) this.video.srcObject = null;
    this.ctx.clearRect(0, 0, this.overlay.width, this.overlay.height);
    this.lastResult = null;
  }

  dispose() {
    this.stop();
    if (this.landmarker) {
      try {
        this.landmarker.close();
      } catch (e) {
        /* 忽略关闭异常 */
      }
      this.landmarker = null;
    }
  }
}
