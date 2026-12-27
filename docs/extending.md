# 扩展方案

本文给出四类扩展（动态手势、双手协同、音效联动、录音回放）的**接口预留说明与最小实现骨架**。原则：新增能力不修改现有模块的内部逻辑，只做「插桩」。

---

## 0. 扩展点总览

| 扩展点 | 位置 | 已有的钩子 | 需要新增 |
| --- | --- | --- | --- |
| 静态手势 | `gesture-detector.js` | `scoreGestures()` / `GESTURES` / `priority` | 一个评分函数 |
| 动态手势 | `main.js` `_onHandFrame` | 手掌中心历史缓冲 | `gesture-dynamic.js` |
| 双手协同 | `main.js` `_onHandFrame` | `detectHandFrame().hands[]` / `multiHand` | `gesture-pair.js` |
| 音效 | `main.js` | `FIREWORK_TRIGGERED` 事件 | `audio.js` |
| 回放 | `camera.js` 同构接口 | `MockHandSource` 已实现同构 | `recorded-hand.js` |
| 新烟花形态 | `firework-system.js` | `spawn()` 的 switch | 一个 `_xxx()` 方法 |

---

## 1. 新增静态手势（例：🤟 摇滚手势）

> 数字 1~6 已在 `scoreNumbers()` 中实现（逐指判定）。如果你要的是"再来一个数字"，直接在那张模式表里加一行，比新增一个手势更省事。



### 步骤 1：检测器加评分函数

`js/gesture-detector.js`：

```js
export const GESTURES = ['heart', 'open_palm', 'fist', 'rock'];

// scoreGestures() 内追加
function scoreRock(m, gc) {
  const cfg = gc.rock;
  const index = 1 - m.extension.index;      // 弯下
  const pinky = 1 - m.extension.pinky;      // 弯下
  const middle = m.extension.middle;        // 伸直
  const ring = m.extension.ring;            // 伸直
  // 必要条件相乘：任一不满足即接近 0
  const a = smoothstep(cfg.indexCurlMin, 1.0, index);
  const b = smoothstep(cfg.pinkyCurlMin, 1.0, pinky);
  const c = invSmoothstep(cfg.extendMin, 1.0, middle);
  const d = invSmoothstep(cfg.extendMin, 1.0, ring);
  return a * b * c * d;
}
```

> `m.extension` 是已经归一化的伸展度（`{thumb,index,middle,ring,pinky}`），`m` 来自 `computeHandMetrics()`。**不需要关心旋转/缩放**，这些已经被归一化掉。

### 步骤 2：配置

`js/config.js`：

```js
gestures: {
  // ...
  rock: { indexCurlMin: 0.6, pinkyCurlMin: 0.6, extendMin: 0.7, threshold: 0.6 },
  priority: ['num_1', 'num_6', 'heart', 'open_palm', 'rock', 'fist'],
},
stateMachine: {
  cooldown: { /* ... */ rock: 1500 },
},
```

### 步骤 3：烟花形态（可选）

不需要新形态就直接复用 `burst`；需要的话在 `firework-system.js` 加：

```js
case 'rock': this._burst(px, py, pz, scale, { palette: 'electric' }); break;
```

### 步骤 4：UI 标签

```js
ui: {
  gestureLabels: {
    rock: { name: '摇滚', icon: '🤟', hint: '食指小指伸展，中间两指弯曲' },
  },
}
```

调试面板会**自动**为新手势出现一组滑杆（因为面板是按 `DEBUG_SCHEMA` 遍历生成的，若采用显式 schema 则手动加一组）。

---

## 2. 动态手势（挥手 / 画圈 / 推掌）

### 2.1 已有钩子

`main.js` 的 `_onHandFrame()` 里维护了最近 24 帧手掌中心历史：

```js
this.history.push({ t: frame.timestamp, x: world.x, y: world.y, z: 0 });
if (this.history.length > 24) this.history.shift();
```

### 2.2 新增 `js/gesture-dynamic.js`

```js
/**
 * 动态手势识别：输入轨迹历史，输出语义。
 * 纯函数，无副作用，可在 Node 里对录制数据回放验证。
 */
export function detectDynamic(history, config) {
  if (history.length < 8) return null;
  const first = history[0], last = history[history.length - 1];
  const dt = (last.t - first.t) / 1000;
  if (dt < 0.15 || dt > 2.0) return null;

  // 位移与速度
  const dx = last.x - first.x, dy = last.y - first.y;
  const dist = Math.hypot(dx, dy);
  const speed = dist / dt;

  // 方向反转次数（挥手特征）
  let flips = 0, prevSign = 0;
  for (let i = 1; i < history.length; i++) {
    const d = history[i].x - history[i - 1].x;
    const sign = Math.sign(d);
    if (sign !== 0 && prevSign !== 0 && sign !== prevSign) flips++;
    if (sign !== 0) prevSign = sign;
  }

  // 环绕角度（画圈特征）
  const cx = history.reduce((s, p) => s + p.x, 0) / history.length;
  const cy = history.reduce((s, p) => s + p.y, 0) / history.length;
  let turned = 0, prevAng = Math.atan2(history[0].y - cy, history[0].x - cx);
  for (const p of history) {
    const ang = Math.atan2(p.y - cy, p.x - cx);
    let d = ang - prevAng;
    if (d > Math.PI) d -= Math.PI * 2;
    if (d < -Math.PI) d += Math.PI * 2;
    turned += d; prevAng = ang;
  }

  const cfg = config.dynamic;
  if (speed > cfg.swipeSpeed && flips >= cfg.swipeFlips) {
    return { gesture: 'swipe', confidence: Math.min(1, speed / cfg.swipeSpeed - 0.5) };
  }
  if (Math.abs(turned) > cfg.circleRad) {
    return { gesture: 'circle', confidence: Math.min(1, Math.abs(turned) / cfg.circleRad / 1.4) };
  }
  if (speed > cfg.pushSpeed && Math.abs(dx) < 0.15 && dy < -0.2) {
    return { gesture: 'push', confidence: 0.7 };
  }
  return null;
}
```

配置：

```js
dynamic: {
  swipeSpeed: 2.2,      // 世界单位/秒
  swipeFlips: 2,        // 方向反转次数
  circleRad: Math.PI * 1.5,
  pushSpeed: 1.6,
},
```

### 2.3 接入：独立状态机

动态手势的确认逻辑（多帧、冷却）和静态手势不同（动态手势本身就是一段动作），建议用**独立实例**避免争用投票窗口：

```js
// main.js
this.dynamicSM = new GestureStateMachine({
  bus: this.bus,
  config: { ...this.config.stateMachine, confirm: { windowMs: 400, minFrames: 3, voteRatio: 0.6, enterMinConfidence: 0.5 } },
});

_onHandFrame(frame) {
  // ... 原有静态逻辑 ...

  const dyn = detectDynamic(this.history, this.config);
  if (dyn) this.dynamicSM.update({ gesture: dyn.gesture, confidence: dyn.confidence, hand: null, degraded: false });
  else this.dynamicSM.update({ gesture: 'unknown', confidence: 0, hand: null, degraded: true });
}
```

在 `_bindEvents()` 里给 `dynamicSM` 的 `firework:triggered` 挂独立处理（如挥手 = 清屏、画圈 = 环形烟花）。

**关键**：两个状态机共享同一个 `bus` 但订阅不同事件，互不干扰。

---

## 3. 双手协同

### 3.1 已有数据

`detectHandFrame()` 已经返回每只手的完整结果：

```js
{
  hands: [ { gesture, confidence, metrics, hand: {palmCenter, palmSize, landmarks} }, ... ],
  multiHand: true,
}
```

### 3.2 新增 `js/gesture-pair.js`

```js
export function detectPair(frameResult, config) {
  const hs = frameResult.hands;
  if (hs.length < 2) return null;

  const [a, b] = hs;
  const dist = Math.hypot(
    a.metrics.palmCenter.x - b.metrics.palmCenter.x,
    a.metrics.palmCenter.y - b.metrics.palmCenter.y
  );
  const sizeRatio = Math.min(a.metrics.palmSize, b.metrics.palmSize) /
                    Math.max(a.metrics.palmSize, b.metrics.palmSize);

  // 双比心：两只手都是 heart，且距离适中、大小接近（排除"一远一近"的偶然）
  if (a.gesture === 'heart' && b.gesture === 'heart' &&
      dist > config.pair.nearDist && dist < config.pair.farDist &&
      sizeRatio > config.pair.sizeRatio) {
    const confidence = Math.min(a.confidence, b.confidence) * sizeRatio;
    return {
      gesture: 'double_heart',
      confidence,
      anchor: {                       // 两只手中点作为爆炸中心
        x: (a.metrics.palmCenter.x + b.metrics.palmCenter.x) / 2,
        y: (a.metrics.palmCenter.y + b.metrics.palmCenter.y) / 2,
      },
      scale: Math.min(1.8, dist / 0.4), // 手拉得越开，烟花越大
    };
  }

  // 双掌推：两只手都是 open_palm，且距离快速缩小（可选，需 history）
  if (a.gesture === 'open_palm' && b.gesture === 'open_palm') {
    return { gesture: 'double_palm', confidence: Math.min(a.confidence, b.confidence), anchor: { /* 中点 */ } };
  }

  return null;
}
```

配置：

```js
pair: { nearDist: 0.12, farDist: 0.75, sizeRatio: 0.6 },
```

### 3.3 接入优先级

```js
_onHandFrame(frame) {
  const detection = detectHandFrame(frame, this.config.gestures);
  const pair = detectPair(detection, this.config);

  if (pair && pair.confidence > this.config.pair.confidenceMin) {
    // 双手机优先：绕过单手状态机，直接触发（仍走独立冷却）
    if (this._pairReady()) this.bus.emit(EVENTS.FIREWORK_TRIGGERED, {
      gesture: 'heart',            // 双比心 → 一个更大更亮的心
      position: this._toWorld(pair.anchor),
      scale: pair.scale,
      source: 'pair',
    });
    this.stateMachine.reset();     // 避免单手逻辑攒出误触发
    return;
  }
  // ... 原有单手逻辑
}
```

双手机建议单独维护冷却时间戳，不要复用单手冷却表（否则单双打会互相阻塞）。

---

## 4. 音效联动

### 4.1 新增 `js/audio.js`

```js
export class AudioEngine {
  constructor(config) {
    this.cfg = config.audio;
    this.ctx = null;
    this.buffers = new Map();
    this.master = null;
  }

  /** 必须在用户手势内首次调用（浏览器自动播放策略） */
  async unlock() {
    if (this.ctx) { if (this.ctx.state === 'suspended') await this.ctx.resume(); return; }
    this.ctx = new (window.AudioContext || window.webkitAudioContext)();
    this.master = this.ctx.createGain();
    this.master.gain.value = this.cfg.volume;
    this.master.connect(this.ctx.destination);
    await Promise.all(Object.entries(this.cfg.samples).map(async ([k, url]) => {
      try {
        const buf = await fetch(url).then(r => r.arrayBuffer()).then(b => this.ctx.decodeAudioData(b));
        this.buffers.set(k, buf);
      } catch (e) { console.warn('[audio] 样本加载失败', k, e); }
    }));
  }

  play(kind, { pan = 0, gain = 1, rate = 1 } = {}) {
    if (!this.ctx || !this.buffers.has(kind)) return;
    const src = this.ctx.createBufferSource();
    src.buffer = this.buffers.get(kind);
    src.playbackRate.value = rate;
    const g = this.ctx.createGain(); g.gain.value = gain;
    const p = this.ctx.createStereoPanner(); p.pan.value = Math.max(-1, Math.min(1, pan));
    src.connect(g).connect(p).connect(this.master);
    src.start();
  }
}
```

### 4.2 接入点（两处）

```js
// ① 首次交互解锁（放在启动按钮 / 首次 canvas 点击 / 首次手势确认里）
this.bus.once(EVENTS.GESTURE_CONFIRMED, () => this.audio.unlock());

// ② 触发播放
this.bus.on(EVENTS.FIREWORK_TRIGGERED, (e) => {
  const map = { heart: 'pop_soft', num_6: 'pop_ring', open_palm: 'launch', auto: 'pop_soft' };
  this.audio.play(map[e.gesture] ?? 'pop_soft', {
    pan: (e.position?.x ?? 0) / 6,            // 世界 x → 声像
    gain: 0.6 + 0.3 * (e.scale ?? 1),
    rate: 0.95 + Math.random() * 0.1,        // 轻微随机避免机械感
  });
});
```

### 4.3 注意

- **不要**在未交互时创建 `AudioContext`（Chrome 会警告并挂起）。
- 音频素材放在 `assets/audio/`，建议 OGG + MP3 双份（Safari 对 OGG 支持差）。
- 若只需"叮"一声，可用 `OscillatorNode` + 指数衰减包络，零素材零请求：

```js
const o = ctx.createOscillator(), g = ctx.createGain();
o.frequency.value = 880; o.type = 'sine';
g.gain.setValueAtTime(0.25, ctx.currentTime);
g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.35);
o.connect(g).connect(ctx.destination); o.start(); o.stop(ctx.currentTime + 0.36);
```

---

## 5. 录音与回放

### 5.1 为什么容易做

`CameraSource` 与 `MockHandSource` 已经在 `main.js` 里被当成同一个抽象使用——只要提供 `init() / enable() / pause() / resume() / dispose()` 和持续 `emit('camera:frame', HandFrame)`，就可以无缝替换。

### 5.2 录制

```js
// main.js _onHandFrame 开头
if (this.recording) {
  this.recording.push({
    t: performance.now() - this._recStart,
    hands: frame.hands.map(h => ({
      landmarks: h.landmarks.map(p => [+p.x.toFixed(4), +p.y.toFixed(4), +p.z.toFixed(4)]),
      handedness: h.handedness,
      score: +h.score.toFixed(3),
    })),
    aspect: frame.aspect,
  });
}

// 控制台
__fw.startRecording();     // 开始
__fw.stopRecording();      // 返回 JSON 字符串，可另存为 .json
```

### 5.3 回放

```js
// js/recorded-hand.js
export class RecordedHandSource {
  constructor({ bus, data, speed = 1, loop = true }) {
    this.bus = bus; this.data = data; this.speed = speed; this.loop = loop;
    this.i = 0; this.t0 = 0; this.playing = false;
  }
  async init() { return true; }
  enable() { this.start(); }
  start() { this.playing = true; this.t0 = performance.now(); this._tick(); }
  pause() { this.playing = false; }
  resume() { if (!this.playing) { this.t0 = performance.now() - this._elapsed(); this.playing = true; this._tick(); } }
  dispose() { this.playing = false; }

  _elapsed() { return (this._lastT ?? 0); }

  _tick() {
    if (!this.playing) return;
    const now = performance.now() - this.t0;
    while (this.i < this.data.length && this.data[this.i].t <= now * this.speed) {
      const f = this.data[this.i++];
      this._lastT = f.t;
      this.bus.emit(EVENTS.HAND_FRAME, {
        timestamp: performance.now(),
        hands: f.hands.map(h => ({
          landmarks: h.landmarks.map(([x, y, z]) => ({ x, y, z })),
          handedness: h.handedness,
          score: h.score,
        })),
        aspect: f.aspect,
        mirrored: true,
        width: 1280, height: 720,
        inferMs: 0,
      });
    }
    if (this.i >= this.data.length) {
      if (this.loop) { this.i = 0; this.t0 = performance.now(); }
      else { this.playing = false; return; }
    }
    requestAnimationFrame(() => this._tick());
  }
}
```

### 5.4 用途

| 用途 | 做法 |
| --- | --- |
| 离线回归 | 录一段"包含 3 次误触发"的素材，回放，断言 `stats.rejected` / `triggers` 符合预期 |
| 现场复现 | 观众投诉"刚才乱炸"，回放当段素材定位是哪种手势误判 |
| 无人值守演示 | 循环回放一段精心编排的手势序列，当作 demo 的"自动驾驶" |
| CI 测试 | 无需摄像头与真人，`tests/` 里直接跑 |

---

## 6. 其他可选扩展

| 扩展 | 接入点 | 备注 |
| --- | --- | --- |
| 粒子纹理（散景/星形） | `shaders.js` 片元 + `texture` uniform | 换 `gl_PointCoord` 采样为纹理采样，保留软边逻辑 |
| 拖尾用真正的轨迹带 | `firework-system.js` 新增 Line/Quad 池 | 成本高，仅在高端设备开启 |
| 手势录制成视频 | `MediaRecorder` + `canvas.captureStream()` | 与 `FIREWORK_TRIGGERED` 同步打点，便于剪辑 |
| 多人（>2 手） | `inference.numHands` 提到 4，`detectHandFrame` 已支持任意数量 | 主导手选最大的，其余走 pair 逻辑 |
| Web Worker 推理 | `CameraSource` 内部改 `OffscreenCanvas` + worker | 接口不变，但需处理 `HTMLVideoElement` 无法跨线程的问题（用 `ImageBitmap`） |
| 参数持久化 | `localStorage` 存 `DEBUG_SCHEMA` 差异 | 现场调完刷新不丢；注意与 `config.js` 默认值的合并顺序 |
