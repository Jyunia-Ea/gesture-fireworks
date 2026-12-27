# 架构说明

## 1. 设计目标与约束

| 目标 | 落地手段 |
| --- | --- |
| 低延迟 | 推理走 rVFC 且「忙则跳帧」；渲染循环独立且永不 await 推理；全程 dt 驱动 |
| 少误触发 | 滑动时间窗 + 置信度加权投票 + 上升沿（armed）+ 每手势独立冷却 |
| 可观测 | 统一 `stats:update`（8Hz）+ 每个模块 `getStats()` + 错误码化 |
| 可现场调参 | 唯一 `CONFIG` + 运行时可写的 `DEBUG_SCHEMA` 滑杆 + 「复制配置」回填 |
| 模块边界清晰 | EventBus 单向数据流；检测器为纯函数；粒子系统只认 `spawn(payload)` |
| 可扩展 | 新增手势只改 4 处（检测器 / 配置 / 形态 / 标签） |

硬约束：**手势模块不得持有或操作 Three.js 对象**，**粒子系统不得反向控制手势状态**。

---

## 2. 模块依赖图（真实 import 关系）

```
                    ┌──────────────┐
                    │  config.js   │  ← 被所有模块 import（只读）
                    └──────┬───────┘
                           │
        ┌──────────────────┼──────────────────┬─────────────────┐
        ▼                  ▼                  ▼                 ▼
  ┌──────────┐      ┌────────────┐    ┌──────────────┐   ┌──────────┐
  │camera.js │      │gesture-    │    │gesture-state-│   │ ui.js    │
  │          │      │detector.js │    │machine.js    │   │          │
  └────┬─────┘      └─────┬──────┘    └──────┬───────┘   └────┬─────┘
       │ emit             │ pure fn          │ emit           │ DOM
       │ camera:frame     │                  │ mode:changed   │
       ▼                  ▼                  ▼                │
  ┌──────────────────────────────────────────────┐           │
  │              main.js（唯一装配点）             │◀──────────┘
  │  CameraSource → detectHandFrame → SM.update() │  stats:update
  │  SM → FIREWORK_TRIGGERED → FireworkSystem     │
  └───────┬───────────────────────┬──────────────┘
          │                       │
          ▼                       ▼
   ┌──────────────┐        ┌────────────┐
   │firework-     │        │ shaders.js │
   │system.js     │───────▶│  GLSL      │
   └──────────────┘        └────────────┘

  core/event-bus.js  ← 所有通信通道
  core/math.js       ← OneEuroFilter / 几何工具，被 detector / camera / main 复用
  mock-hand.js       ← 与 camera.js 同构的替代数据源
```

注意：`gesture-detector.js` **不 import three，也不 import event-bus**——它是纯函数库，这是可离线单测的前提。

---

## 3. 数据契约

### 3.1 HandFrame（CameraSource → main）

```ts
{
  timestamp: number,
  hands: [{ landmarks: [{x,y,z}×21], handedness: 'Left'|'Right', score: number }],
  aspect: number,
  mirrored: boolean,
  width: number,
  height: number,
  inferMs: number,
}
```

约定：`landmarks` 已完成镜像（`x = 1 - x`），下游不再重复镜像；坐标范围 0..1，原点左上。

### 3.2 DetectionResult（detector → state machine）

```ts
{
  gesture: 'num_1'|…|'num_6'|'heart'|'open_palm'|'fist'|'unknown',
  confidence: number,
  scores: Record<gesture, number>,
  hand: { palmCenter:{x,y}, palmSize, bounds, handedness, landmarks, extension, clipped } | null,
  hands: DetectionResult[],       // 每只手的独立结果
  metrics: HandMetrics,
  multiHand: boolean,
  degraded: boolean,
  reason: string,
}
```

### 3.3 FireworkPayload（state machine → firework system）

```ts
{
  gesture: 'num_1'|…|'num_6'|'heart'|'open_palm'|'fist'|'auto'|'burst',
  position: { x, y, z },          // 世界坐标（已投影 + 平滑）
  scale: number,                  // 由手掌张开程度 / 距离映射
  source: 'gesture'|'auto'|'mouse',
}
```

状态机只产生**语义**（手势名），不知道粒子长什么样；`main.js` 负责把语义 + 手掌位置变成世界坐标，再交给粒子系统。这一层拆开的好处是：换渲染后端（Canvas2D / Pixi / Babylon）不影响状态机。

---

## 4. 主循环

`main.js` 有两个循环，互不阻塞：

```js
// ① 渲染循环：永不等待推理
_loop(now) {
  requestAnimationFrame(this._loop);
  const dt = Math.min((now - this._last)/1000, 0.05);   // 夹紧，防切后台回来时炸裂
  this._last = now;
  if (!paused) this.fireworks.update(dt);
  this._updateWorldMetrics(dt);      // 手掌位置二次平滑
  this._trackFps(dt);                // 自适应降级判断
  this.composer ? this.composer.render() : this.renderer.render(scene, camera);
  this.ui.updateHud(throttled);      // 8Hz
}
```

```js
// ② 推理循环：rVFC 驱动，忙则丢弃
video.requestVideoFrameCallback((now, meta) => {
  if (this._inferBusy) { this.stats.dropped++; return; }  // 不排队
  this._inferBusy = true;
  try { detectFrame(now); } finally { this._inferBusy = false; }
});
```

关键点：

- `dt` 夹紧到 50ms。切后台再回来时 `dt` 可能是几秒，粒子会瞬移穿透。
- 推理上限 `maxFps` 用**时间差**判断，不用帧计数，掉帧时不会误判。
- 粒子更新与推理在**不同**回调里，即使推理卡 100ms，动画也只是短暂停一下，不会累积。

---

## 5. 状态机内部结构

### 5.1 数据

```js
this.window = [];          // { t, gesture, confidence } 滑动窗口
this.cooldownUntil = {};   // gesture -> timestamp
this.armed = {};           // gesture -> boolean（上升沿标记）
this.lastGesture = null;
this.stopConsecutive = 0;  // STOPPED 恢复计数
this.lastHandAt = 0;
this.autoNextAt = 0;
```

### 5.2 update() 流程

```
update(result, now)
 ├─ 无手 / unknown ──▶ _handleHandLost(now)     // 5s 后 AUTO_FIRE；STOPPED 2.5s 后恢复
 ├─ 有手 ──▶ 若 AUTO_FIRE 立即退出
 │           _pushSample() 裁剪窗口
 │           STOPPED ? _handleStopRecovery() : 常规确认
 │             ├─ 常规：_vote() → 阈值判断 → _confirm()
 │             └─ STOPPED：非 fist 连续 N 帧 → 恢复 IDLE
 └─ 返回 { mode, confirmed, gesture }
```

### 5.3 上升沿（armed）语义

```js
// 确认某手势时：armed[g] = false   → 必须「松开」才能再次确认
// 该手势在窗口内权重占比跌破 50%，或窗口里不再出现它时：armed[g] = true
```

效果：按住比心不放 → 只炸一次；松手再比 → 再炸一次。比「纯时间冷却」更自然，也避免了长按刷屏。

### 5.4 投票

```js
weight[g] += confidence * confidence;      // 平方加权：高置信度主导
ratio[g]  = weight[g] / Σweight;
// 确认条件：count ≥ framesNeeded && ratio[best] ≥ voteRatio && 最新样本置信度 ≥ enterMinConfidence
// framesNeeded 随推理帧率自适应：min(minFrames, max(2, round(fps * minHoldMs/1000)))
```

平方加权的理由：擦边样本（0.5）权重 0.25，明确样本（0.9）权重 0.81，比值 3.2 倍——既保留「多数」，又让「确信」压过「勉强」。

### 5.5 模式切换的副作用

| 迁移 | 副作用 |
| --- | --- |
| → COOLDOWN | 写入 `cooldownUntil[gesture]`；冷却到期自动回 IDLE |
| → STOPPED | 清空确认窗口（避免残留样本立刻触发恢复） |
| → AUTO_FIRE | 排程 `autoNextAt`；`stats.auto++` 计数 |
| → ERROR | 清空窗口与冷却，`hasHand` 置假 |
| 任意 → IDLE | 保留 cooldown 表（冷却不应因模式切换而清零） |

---

## 6. 粒子系统内部结构

### 6.1 存储布局

```
索引 i ∈ [0, alive)  为活跃粒子；[alive, capacity) 为空闲槽
每个属性是独立 Float32Array，长度 = capacity

_swapRemove(i):
  last = --alive
  copy(last → i)              // 所有属性数组各拷一个元素
  _setAttrDirty()             // 标记需要上传

_evict():                      // 池满时
  scan 最近 32 槽 → 找 ttl 最小者 → _swapRemove(该槽)
```

用交换删除而不是「标记删除 + 压缩」，是为了让活跃区始终连续，`setDrawRange(0, alive)` 就能只画有效数据，GPU 无需读垃圾。

### 6.2 每帧上传策略

```js
geometry.setDrawRange(0, alive);
for (const attr of attrs) {
  attr.addUpdateRange(0, alive * itemSize);   // 只上传活跃段
  attr.needsUpdate = true;
}
```

`addUpdateRange` 是 Three.js r159+ 的局部更新 API（老的 `updateRange` 已被替代）。整段 26000×3 floats 全量上传在集显上会有可测的带宽开销，只传活跃段能省掉这部分。

### 6.3 生命周期与回收

- 每粒子 `ttl` 递减（受 `dt` 驱动），`ttl <= 0` 时同帧内被 swap-remove。
- `alive === 0` 时不调用任何上传，`drawRange` 为 0，GPU 空转成本极低。
- 拖尾粒子在 `update` 里批量生成，但**必须在 `startAlive` 快照之后**处理——否则新生成的粒子会在同一帧被再次遍历，导致边界蔓延（这个 bug 已修复并加注释）。

---

## 7. 错误处理链路

```
camera.js 失败 → bus.emit('error:occurred', {code, message, hint})
                → main._onError → stateMachine.setError(err) → mode: ERROR
                → ui.showError() 渲染错误卡（含 hint 与「重试」按钮）
                → 摄像头轨道释放，鼠标兜底仍然可用
```

原则：

1. **任何单点失败都不白屏**。WebGL 不可用 → 显示错误卡 + 提示；模型失败 → 鼠标模式；摄像头失败 → 鼠标模式。
2. `MODEL_LOAD_FAILED` 不阻塞鼠标点击路径（`enableMouseMode()` 与摄像头完全解耦）。
3. `setError` 内**不再** emit `error:occurred`（否则与 `main._onError` 形成回环，已修复）。
4. 推理超时不抛异常，只计数（`stats.dropped`），避免一帧卡顿打断整个会话。

---

## 8. 自适应降级

```js
_trackFps(dt) {
  this._frameTimes.push(dt);
  if (this._frameTimes.length < 90) return;
  const avg = mean(this._frameTimes); this._frameTimes = [];
  if (avg > 0.026 && this._pixelRatio > 1) {
    this._pixelRatio = Math.max(1, this._pixelRatio - 0.25);
    renderer.setPixelRatio(this._pixelRatio);       // 先降像素比（最划算）
  } else if (avg > 0.030 && this.quality === 'high') {
    this.setQuality('low');                          // 再降画质
  }
}
```

降级是**单向**的（不会自动升回去），避免在阈值边缘反复横跳导致视觉闪烁；用户可手动按 `Q` 升回。

---

## 9. 生命周期与资源释放

| 资源 | 释放点 |
| --- | --- |
| `MediaStreamTrack` | `CameraSource.dispose()` / `pause()` 视配置 |
| rVFC 回调 | `dispose()` 里 `cancelVideoFrameCallback` |
| `HandLandmarker` | `landmarker.close()` |
| `BufferGeometry` / `Points` | `FireworkSystem.dispose()` 里 `geometry.dispose()` + `material.dispose()` |
| 后期链 | `composer.dispose()`，各 Pass 的 `dispose()` |
| EventBus | `bus.clear()` |

`beforeunload` 时调用 `app.dispose()`，避免热重载时残留摄像头占用（开发期最常见的「设备被占用」来源）。
