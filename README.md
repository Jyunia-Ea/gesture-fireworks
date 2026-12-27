# 手势交互烟花系统 · Gesture Fireworks

摄像头 → MediaPipe HandLandmarker（21 关键点）→ 手势语义 → 状态机 → Three.js 粒子烟花 + 自定义 GLSL。

面向「现场稳定运行」，而不是一次性演示：低延迟推理、多帧投票防误触发、独立冷却、停止模式、自动烟花、鼠标兜底、集中配置、运行时调试面板、可观测 HUD、可替换的模块边界。

```
技术栈：MediaPipe Tasks Vision 0.10.14 + Three.js 0.160.1 + 原生 ES Module + importmap + 自定义 GLSL
无需打包工具：直接静态服务器打开即可运行
```

![爱心烟花](docs/images/heart.png)

<p align="center"><em>比心 → 爱心粒子沿心形曲线成形，抗重力、强阻尼保持轮廓</em></p>

| 环形（数字 4） | 多簇（数字 3） | 六边形（数字 6） |
| --- | --- | --- |
| ![环形](docs/images/ring.png) | ![多簇](docs/images/multi.png) | ![六边形](docs/images/six.png) |

---

## 目录

1. [快速开始](#1-快速开始)
2. [模型文件放置](#2-模型文件放置)
3. [目录结构](#3-目录结构)
4. [架构与数据流](#4-架构与数据流)
5. [核心类 / 接口 / 事件](#5-核心类--接口--事件)
6. [手势状态机](#6-手势状态机)
7. [手势识别算法](#7-手势识别算法)
8. [粒子系统与渲染管线](#8-粒子系统与渲染管线)
9. [配置与调参](#9-配置与调参)
10. [交互与快捷键](#10-交互与快捷键)
11. [测试与验收](#11-测试与验收)
12. [常见问题排查](#12-常见问题排查)
13. [扩展预留](#13-扩展预留)
14. [已知限制](#14-已知限制)

---

## 1. 快速开始

> **必须通过 HTTP(S) 访问**。`file://` 下 ES Module、`importmap`、`getUserMedia`（安全上下文）全部不可用。

### 方式 A：Python（零依赖，推荐）

```bash
cd gesture-fireworks
python3 -m http.server 8000          # macOS / Linux
python  -m http.server 8000          # Windows（python3 不存在，用 python 或 py）
py -m http.server 8000               # Windows 装了 Python Launcher 时
```

> **Windows 用户注意**：PowerShell 里 `mkdir`、`curl`、`wget` 都是别名（`curl` 实际是 `Invoke-WebRequest`），
> 不接受 `-p` / `-L` / `-o` 这类参数。本仓库所有脚本都改成了跨平台写法，直接 `npm run xxx` 即可，
> 不要照抄 bash 命令。

打开 http://localhost:8000

### 方式 B：Node

```bash
# 任选其一
npx serve . -l 8000
npx http-server . -p 8000
npx vite --port 8000                 # 仅当本地已装 vite
```

或使用仓库自带的 `package.json`：

```bash
npm start                            # = npx serve . -l 8000
```

### 方式 C：VS Code Live Server

1. 安装扩展 **Live Server**（Ritwick Dey）。
2. 右键 `index.html` → **Open with Live Server**（默认 `http://127.0.0.1:5500`）。
3. 浏览器地址栏出现 `127.0.0.1` 时摄像头可用；`0.0.0.0` 可能被判定为非安全上下文。

### 首次进入

启动页提供两个入口：

- **开启摄像头** → 授权后加载手部模型（真实 GPU 约 1~3 秒）。
- **仅用鼠标**（或直接点画面）→ 不请求摄像头，用于演示 / 排障。

URL 参数（便于现场调试与自动化测试）：

| 参数 | 说明 |
| --- | --- |
| `?autostart=1` | 跳过启动页自动请求摄像头 |
| `?mock=1` | 使用合成手数据源，不请求摄像头（可用 `?mock=heart,num_6` 指定序列） |
| `?quality=low` | 低画质启动（省电 / 弱显卡 / 投屏） |
| `?debug=1` | 直接展开调试面板 |
| `?cdn=unpkg` | 强制使用 unpkg（`fastly` / `jsdelivr` 同理），国内网络被墙时的救命参数 |
| `?delegate=CPU` | 跳过 GPU，直接用 CPU 推理/加载。老显卡、无硬件加速、模型加载超时的首选方案 |

### 依赖加载机制（重要）

`index.html` 里**没有静态 importmap**，改由 `js/bootstrap.js` 完成：

```
探测 CDN（fastly.jsdelivr → unpkg → cdn.jsdelivr，各 2.6s 超时）
  → 注入 importmap
  → 记录 window.__CDN_BASE__（wasm 与远程模型也跟着这个源）
  → 动态加载 ./js/main.js
  → 看门狗：10s 内 window.__fw 未出现则弹出可执行的排障提示
```

好处：公司网 / 代理只放行部分域名时能自动切换；CDN 全挂时给出明确原因，而不是白屏。
要固定某个源就在地址后加 `?cdn=unpkg`。

### 内置自检

```bash
npm test                            # 一次跑完：校准 27 组 + 评分边界 30 条 + 状态机 25 项

node tests/calibrate.mjs            # 手势分类器离线校准（合成手模型，27 组姿态）
node tests/scoring-cases.mjs        # 评分边界用例（30 条：比心 / 数字不许被张开手抢走）
node tests/state-machine.test.mjs   # 状态机 25 项断言（含低帧率自适应）
node tests/smoke.mjs                # 无头 Chromium 冒烟：模块图 / 渲染 / 粒子 / 事件 / 控制台
```

浏览器内单测：打开 `tests/gesture-detector.test.html`，实时查看六种数字手势 + 比心 / 握拳的分数与 PASS/FAIL。

---

## 2. 模型文件放置

```
gesture-fireworks/
└── models/
    └── hand_landmarker.task      ← 7.5 MB，float16 版
```

下载地址（官方 Google Storage）：

```
https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task
```

**推荐：直接用仓库自带脚本（Windows / macOS / Linux 通用）**

```bash
npm run download-model            # 已存在且完整则跳过
npm run download-model -- --force # 强制重下
```

脚本会做三件事：创建 `models/` 目录、断点式下载并显示进度、校验文件大小（低于 5MB 判为损坏并重试）。

<details>
<summary>手动下载（备用）</summary>

macOS / Linux：

```bash
mkdir -p models
curl -L -o models/hand_landmarker.task \
  https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task
```

Windows PowerShell（**不要用 curl**）：

```powershell
New-Item -ItemType Directory -Force models | Out-Null
Invoke-WebRequest -Uri "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task" -OutFile "models\hand_landmarker.task"
```

或直接浏览器打开上面的 URL，另存到 `models\hand_landmarker.task`。
</details>

说明：

- **模型必须由你自己提供**（本仓库不内置二进制）。缺失时系统会在推理前报 `MODEL_LOAD_FAILED` 并给出提示，页面仍可用鼠标兜底。
- `config.inference.modelLocal` 指向 `./models/hand_landmarker.task`；`modelRemote` 是 CDN 兜底地址（jsDelivr 上的 `@mediapipe/tasks-vision` 包不含 `.task`，因此生产环境请以本地文件为准，远程地址仅用于快速验证）。
- WASM 运行时从 CDN 加载（`config.inference.wasmRoot`）。**完全离线部署**时，把 `@mediapipe/tasks-vision@0.10.14/wasm` 目录整个拷到 `vendor/wasm/`，把 `wasmRoot` 改成 `./vendor/wasm`；同理把 Three.js 的 ESM 与 `examples/jsm/` 拷到 `vendor/three/`，改 `index.html` 里的 importmap 即可。
- 模型需与 `tasks-vision` 版本匹配的 API（本工程按 0.10.x 的 `HandLandmarker` API 编写）。换版本请同步改 `index.html` 的 importmap。

---

## 3. 目录结构

```
gesture-fireworks/
├── index.html                      # 页面骨架 + importmap + DOM 结构
├── css/style.css                   # HUD / 控制栏 / 调试抽屉 / 错误卡 / 启动页
├── js/
│   ├── config.js                   # ★ 唯一配置源 CONFIG + qualityProfile()
│   ├── main.js                     # App：装配、主循环、坐标投影、自适应降级
│   ├── camera.js                   # CameraSource：摄像头 + HandLandmarker + HandFrame
│   ├── gesture-detector.js         # ★ 纯函数手势分类（无副作用，可离线跑）
│   ├── gesture-state-machine.js    # ★ 确认 / 投票 / 冷却 / 停止 / 自动烟花
│   ├── firework-system.js          # ★ 粒子池（SoA）+ 六种形态 + 物理
│   ├── shaders.js                  # GLSL：粒子 / 星空
│   ├── ui.js                       # HUD、控制栏、调试面板、Toast、错误卡
│   ├── mock-hand.js                # 合成手数据源（无摄像头开发 / 回放基座）
│   └── core/
│       ├── event-bus.js            # EventBus + EVENTS 常量
│       └── math.js                 # OneEuroFilter / 向量 / 角度 / 随机
├── models/hand_landmarker.task     # 模型（npm run download-model）
├── scripts/download-model.mjs      # 跨平台模型下载器
├── tests/
│   ├── calibrate.mjs               # 分类器离线校准
│   ├── scoring-cases.mjs           # 评分边界用例（易混淆手型）
│   ├── state-machine.test.mjs      # 状态机单测
│   ├── smoke.mjs                   # 无头浏览器冒烟
│   └── gesture-detector.test.html  # 浏览器内可视单测
└── docs/
    ├── architecture.md             # 架构、接口签名、状态迁移图
    ├── tuning.md                   # 阈值 / 物理参数调参指南
    ├── troubleshooting.md          # 排查表
    └── extending.md                # 动态手势 / 双手 / 音效 / 回放
```

---

## 4. 架构与数据流

### 4.1 分层与单向数据流

```
┌──────────────────────────────────────────────────────────────────────┐
│  INPUT LAYER                                                         │
│  ┌──────────────┐        ┌──────────────────┐   ┌─────────────────┐  │
│  │ getUserMedia │───────▶│ requestVideoFrame│──▶│ CameraSource    │  │
│  │  (camera.js) │        │   Callback       │   │ + HandLandmarker│  │
│  └──────────────┘        └──────────────────┘   └────────┬────────┘  │
│                                                          │ HandFrame │
└──────────────────────────────────────────────────────────┼───────────┘
                                                           ▼
┌──────────────────────────────────────────────────────────────────────┐
│  PERCEPTION LAYER（纯函数，无 DOM / 无 Three.js）                     │
│  OneEuroVec 平滑 → toMetricSpace(等距化) → computeHandMetrics        │
│  → scoreGestures(多必要条件相乘) → detectHandFrame(主导手 / 降级)    │
│                                         │ {gesture, confidence,      │
│                                         │  hand, metrics, degraded}  │
└─────────────────────────────────────────┼────────────────────────────┘
                                          ▼
┌──────────────────────────────────────────────────────────────────────┐
│  DECISION LAYER  GestureStateMachine                                 │
│  滑动时间窗 + 置信度加权投票 → 上升沿确认 → 独立冷却 → 模式迁移      │
│  模式：IDLE / CONFIRMING / COOLDOWN / STOPPED / AUTO_FIRE / ERROR    │
└─────────────────────────────────────────┬────────────────────────────┘
                                          │ bus.emit('firework:triggered')
                                          ▼
┌──────────────────────────────────────────────────────────────────────┐
│  RENDER LAYER                                                        │
│  FireworkSystem：对象池(SoA) → 形态生成 → dt 积分 → BufferAttribute   │
│  → Points + 自定义 GLSL → RenderPass → Afterimage → UnrealBloom →    │
│    OutputPass → canvas                                              │
│  UI：HUD / 控制栏 / 调试面板（只读快照与事件，不反向驱动）            │
└──────────────────────────────────────────────────────────────────────┘
```

**三条硬性边界**（这是本工程最重要的设计约束）：

| 边界 | 规则 | 原因 |
| --- | --- | --- |
| 手势 → Three.js | `gesture-detector.js` 不 import three，不碰 scene / material | 可离线单测、可在 Worker 里跑、可替换 |
| 粒子 → 手势 | `firework-system.js` 不读状态机、不改手势状态 | 粒子只管自己的生命周期 |
| DOM ↔ 逻辑 | `ui.js` 只消费 `stats:update` / `mode:changed` 等事件与 `snapshot()` | 避免「判断 + 生成 + 更新 DOM」耦合在一个函数里 |

模块之间**只通过 EventBus 的事件与只读快照通信**，`main.js` 是唯一装配点。

### 4.2 两条独立的时间线

```
渲染循环  requestAnimationFrame  ──▶ dt 驱动粒子积分 + 相机/HUD（永不等待推理）
推理循环  requestVideoFrameCallback ──▶ 只在有新视频帧时推理，且「忙则跳过」
```

- 推理跑在 `requestVideoFrameCallback`（rVFC）里，视频帧到达才触发，天然与显示刷新解耦。
- `_inferBusy` 闸门：上一帧推理未结束就**丢弃**新回调，绝不排队堆积。
- 推理上限由 `config.inference.maxFps` 控制，与渲染帧率无关；渲染掉帧不影响手势响应。
- 所有逻辑用 `performance.now()` 时间戳 + `dt` 驱动，不依赖固定帧率。

### 4.3 坐标链路

```
video 归一化坐标 (0..1, y 向下)
   └─ 镜像（config.camera.mirrored）→ x' = 1 - x
   └─ 等距化：x'' = (x' - 0.5) * aspect，消除宽高比导致的距离失真
   └─ 手掌中心 → NDC：nx = x'' * 2, ny = -(y - 0.5) * 2
   └─ 投影到 z=0 平面：world = camera.unproject(vec3(nx, ny, 0))
   └─ OneEuroVec 二次平滑（抑制抖动，保留快速移动）
   └─ FireworkSystem.spawn({ position })
```

---

## 5. 核心类 / 接口 / 事件

### 5.1 `CameraSource`（camera.js）

```js
const cam = new CameraSource({ bus, config, video, canvas });
await cam.init();            // 权限 → 设备 → 模型 → 启动循环；失败返回 false 并 emit error
await cam.enable();          // 仅开摄像头（鼠标模式后可重试）
cam.pause(); cam.resume();
await cam.switchDevice(deviceId);
cam.setLandmarkVisible(true);
cam.dispose();               // 停轨道、断 rVFC、关 landmarker

cam.getStats();              // { fps, inferenceMs, frames, skipped, timeouts, lastFrameAt, resolution, devices, deviceId }
```

输出 **HandFrame**（所有下游模块唯一输入）：

```ts
type HandFrame = {
  timestamp: number,          // performance.now()
  hands: Array<{
    landmarks: Array<{x, y, z}>,   // 21 点，归一化，已镜像
    handedness: 'Left'|'Right',
    score: number,                 // 0..1 检测置信度
  }>,
  aspect: number,             // width / height
  mirrored: boolean,
  width: number, height: number,
  inferMs: number,
}
```

结构化错误码（`CAMERA_ERRORS`）：`PERMISSION_DENIED` / `DEVICE_BUSY` / `NO_DEVICE` / `MODEL_LOAD_FAILED` / `INSECURE_CONTEXT` / `INFERENCE_TIMEOUT` / `CAMERA_UNKNOWN`。每个错误都带 `{ code, message, hint }`，UI 直接渲染 `hint` 作为处置建议。

模型加载策略（抗弱环境）：

1. `modelLocal` + `delegate`(GPU)，超时 `loadTimeoutMs = 25000ms`；
2. 超时或失败 → `modelRemote` + `CPU`，超时 `cpuLoadTimeoutMs = 30000ms`；
3. 仍失败 → `MODEL_LOAD_FAILED`，页面继续可用（鼠标兜底）。
   超时后“姗姗来迟”的 GPU 实例会被 `close()`，不占显存。

### 5.2 `gesture-detector.js`（纯函数）

```js
import { detectHandFrame, detectHand, computeHandMetrics, scoreGestures, GESTURES }
  from './gesture-detector.js';

detectHandFrame(frame, CONFIG) → {
  gesture: 'num_1'…'num_6' | 'heart' | 'open_palm' | 'fist' | 'unknown',
  confidence: number,               // 0..1
  scores: { num_1…num_6, heart, open_palm, fist },
  hand: { palmCenter, palmSize, bounds, handedness, landmarks, extension, clipped },
  hands: [...],                     // 每只手的独立结果
  metrics: { ...关键几何指标 },
  multiHand: boolean,
  degraded: boolean,
  reason: '' | 'no-hand' | 'low-confidence' | ...
}

detectHand(landmarks21, { aspect, detectionScore, config, mirrored }) → 单只手的同结构结果
```

无副作用、无全局状态，可直接在 Node 里对录制数据跑（`tests/calibrate.mjs` 就是这么验的）。

### 5.3 `GestureStateMachine`

```js
const sm = new GestureStateMachine({ bus, config, now: () => performance.now() });
sm.update(detectResult);     // 每帧调用；返回 { mode, confirmed, gesture }
sm.snapshot();               // 只读快照，供 HUD / 调试面板
sm.setPaused(bool); sm.setError(err); sm.reset();
```

`snapshot()` 结构：

```ts
{
  mode, modeSince,
  candidate: { gesture, confidence, ratio } | null,   // 正在确认的手势
  windowFrames, cooldown: { heart: ms, ... }, nextReadyIn,
  lastTrigger: { gesture, at },
  stopRecoverFrames, stopRecoverRequired,
  autoNextIn, hasHand, paused, error,
  stats: { frames, confirmations, triggers, rejected }
}
```

### 5.4 `FireworkSystem`

```js
const fw = new FireworkSystem({ scene, config, bus, quality: 'high' });
fw.spawn({ gesture, position: {x,y,z}, scale, source });  // 唯一入口，纯数据
fw.update(dt);                                            // 主循环调用
fw.setQuality('low'); fw.setPixelRatio(pr);
fw.setPaused(true); fw.clear(); fw.dispose();
fw.getStats();  // { alive, capacity, activeLimit, pending, evicted, dropped, bursts, fill }
```

`spawn()` 的 `gesture` 是**形态名**，与手势解耦：`num_1`…`num_6` / `heart` / `open_palm` / `fist`(空操作) / `auto` / 其它 → `burst`。新增形态只需在 `spawn()` 里加一个 `case`。

### 5.5 事件一览（`EVENTS`）

| 事件 | 触发者 | 载荷 | 消费方 |
| --- | --- | --- | --- |
| `camera:ready` | CameraSource | `{ resolution, delegate }` | main, ui |
| `camera:state` | CameraSource | `{ state, message? }` | ui（启动页进度 / 徽标） |
| `camera:frame` | CameraSource | `HandFrame` | main（画关键点） |
| `gesture:detected` | 状态机 | `{ gesture, confidence, mode }` | ui（HUD 高亮） |
| `gesture:confirmed` | 状态机 | `{ gesture, confidence, hand }` | main（触发反馈） |
| `firework:triggered` | 状态机 | `{ gesture, position?, scale, source }` | FireworkSystem |
| `mode:changed` | 状态机 | `{ from, to, reason }` | ui |
| `error:occurred` | 任意 | `{ code, message, hint }` | ui（错误卡） |
| `error:cleared` | 任意 | `{}` | ui |
| `stats:update` | main（8Hz） | HUD 聚合数据 | ui |

订阅方式：

```js
bus.on(EVENTS.FIREWORK_TRIGGERED, (e) => console.log(e));
bus.once(EVENTS.CAMERA_READY, () => console.log('ready'));
```

`EventBus` 对每个 handler 做 try/catch 隔离：单个订阅者抛错不会中断其它订阅者，也不会污染渲染循环。

---

## 6. 手势状态机

### 6.1 迁移图

```
                    ┌──────────────────────────────┐
                    │            ERROR             │◀── 摄像头/模型/推理异常
                    └──────────────┬───────────────┘
                                   │ setError(null)
                                   ▼
        ┌──────────────────────▶  IDLE  ◀───────────────────┐
        │                          │                        │
        │   投票未达阈值            │ 投票达阈值 + 上升沿      │ 冷却到期
        │                          ▼                        │
        │                    CONFIRMING ───────────────▶ COOLDOWN
        │                          │                  （每手势独立）
        │                          │ gesture:confirmed
        │                          ▼
        │                    firework:triggered
        │
        │   握拳确认 ──▶ STOPPED ──(12 帧恢复 / 离手 2.5s)──▶ IDLE
        │
        └──── 5s 无手 ──▶ AUTO_FIRE ──(重新检测到手)──▶ IDLE
```

### 6.2 确认逻辑（防抖核心）

```
样本窗口（滑动时间窗 windowMs=260ms，最多 minFrames 条）
  └─ 每条样本：gesture, confidence
  └─ 加权投票：weight = confidence²，按手势累加
  └─ 条件全部满足才确认：
       ① 样本数 ≥ 自适应帧数门槛（30fps 时 6 帧；8fps 时 2 帧 + 持续 ≥140ms，
          避免低帧率设备永远凑不满 6 帧导致“识别到但不触发”）
       ② 该手势权重占比 ≥ voteRatio (0.72)
       ③ 窗口内无超过 maxGapMs (220ms) 的空档（手没丢）
       ④ 最新样本置信度 ≥ enterMinConfidence (0.58)
       ⑤ 该手势当前无冷却
       ⑥ 处于「上升沿」（armed）：上一次确认的握手势必须已松开过
```

第 ⑥ 条是关键：**按住不放只触发一次**，必须松手（或换成别的手势再换回来）才会再次触发。这比单纯冷却更符合现场直觉，也避免了「一直比心 → 每秒炸一次」的廉价感。

### 6.3 冷却表

| 手势 | 冷却 | 理由 |
| --- | --- | --- |
| heart | 1400ms | 爱心粒子寿命 2.6~3.6s，允许较快连发 |
| num_1 / num_2 | 700 / 800ms | 单发与双响，最轻的两个动作 |
| num_3 / num_4 | 900 / 1100ms | 三连与环爆 |
| num_5 / num_6 | 2600 / 1500ms | 满天花信息量最大；六六大顺略快 |
| open_palm | 2600ms | 与 num_5 同手型的别名，不单独调 |
| fist | 900ms | 只切换模式，不产生粒子 |
| burst（鼠标 / 自动） | 700ms | 兜底输入，响应要快 |

### 6.4 停止模式（STOPPED）

- 握拳确认 → 进入 STOPPED：**不再生成新粒子**，已有粒子按自身寿命自然消散（不清屏，不做淡出 hack）。
- 恢复条件（满足其一）：
  - **其他手势连续保持 12 帧**（`stop.recoverFrames`，且需落在 `recoverWindowMs=900ms` 内，防止慢帧率下误恢复）；
  - **手离开画面 2.5s**（`stop.handLostMs`）。
- 恢复后回到 IDLE，并解除该次握拳的冷却。

### 6.5 自动烟花（AUTO_FIRE）

- 连续 **5s** 没有检测到手（`autoFire.idleMs`）→ 进入 AUTO_FIRE。
- 间隔随机 `1600~3200ms`，位置在以画面中心 ±0.28 的范围随机，半径 `0.85~1.25` 倍随机，形态在 heart / ring / burst 中随机。
- **绝不覆盖主动手势**：只要 `hasHand` 为真就立刻退出 AUTO_FIRE；用户手势一旦确认，事件优先级高于自动事件。
- 自动模式下的触发带 `source: 'auto'`，便于区分统计。

---

## 7. 手势识别算法

### 7.1 为什么不用「手指是否伸直」

`tip.y < pip.y` 这类判断对掌部旋转、镜头俯仰、手离镜头远近全都不稳。本工程改用**三个可归一化的几何量**合成「伸展度」：

对每根手指（食指 5-8 / 中指 9-12 / 无名指 13-16 / 小指 17-20）：

```
turn      = 关节转折角  angleAt(MCP, PIP, DIP) 与 angleAt(PIP, DIP, TIP) 取平均
            → 伸直 ≈ 180°，弯曲 ≈ 30°~60°
mcpFlex   = 近节指骨方向 与「腕点→中指根」手掌主轴 的夹角（减去 16° 允许量）
            → 手指张开时分指角度不会误判为弯曲
tipDist   = |TIP - WRIST| / palmSize
            → 归一化后与距离/缩放无关

extension = 0.72 * ramp(turn, curledDeg=92 → straightDeg=26)
          + 0.28 * ramp(tipDist, tipNear=0.9 → tipFar=1.55)
          ，再按 mcpFlex 与手掌尺度做衰减
```

`palmSize = mean(|WRIST→MIDDLE_MCP|, |INDEX_MCP→PINKY_MCP|)`，所有长度除以它，因此**旋转、缩放、远近都不影响判定**。

### 7.2 手势的判定条件

主交互通道是**数字手势 1~6**（伸手指数数），另外保留比心、张开五指、握拳三个语义手势。每个手势的分数是「多个必要条件相乘」，任一条件不满足即被压到接近 0，避免单指标漏判。

| 手势 | 必要条件（全部相乘） | 阈值 |
| --- | --- | --- |
| **num_1~5** 数字 | 四指（食指/中指/无名指/小指）按「该伸的伸、该收的收」逐指相乘；伸展 ≥ `countHigh 0.66`、收起 ≤ `countLow 0.42`，中间地带两边都不得满分。4 与 5 靠拇指区分：拇指收进掌心 = 4，伸开 = 5。食指屈曲角 > `indexFlexMax 42°` 时整组数字分被压低（挡掉比心） | 0.62 |
| **num_6** 六 | 拇指伸展 ≥ `thumbMin 0.5` + 小指伸展 + 食指 / 中指 / 无名指全部收起 | 0.62 |
| **heart** 比心 | 捏合距离 ≤ `pinchMax 0.40`，距离取 `min(拇指尖→食指尖, 拇指尖→食指中段×1.15)`（真人比心常是拇指贴食指侧面，只测指尖会漏判）；食指屈曲角 `22°~95°`；其余三指弯曲度 ≥ `otherCurlMin 0.45` | 0.60 |
| **open_palm** 张开 | 四指平均伸展 ≥ `minExtension 0.55` **且最弯那一指 ≥ `perFingerMin 0.45`**；拇指伸展 ≥ `0.5`；指尖两两平均距离 / palmSize ≥ `minSpread 0.62`；拇指-食指距离 ≥ `pinchGuardMin 0.38`（否则按 smoothstep 压到 0.22 倍，避免比心混进来） | 0.62 |
| **fist** 握拳 | 四指平均伸展 ≤ `maxExtension 0.3`；拇指伸展 ≤ `maxThumbExtension 0.62`（辅助，容忍侧贴） | 0.60 |

**优先级仲裁**：比心与握拳在几何上高度重叠（都是四指弯曲 + 拇指靠近食指）。用 `priority: ['num_1'…'num_6','heart','open_palm','fist']` + `priorityMargin: 0.12`：当最高分与次高分差 < 0.12 时，取优先级更高的那个。数字手势排在最前，因为它们的条件最具体（逐指判定）；这让「特意比心」稳定胜出，而「真正握拳」因为 thumb 收拢更彻底仍能拿到 fist。

### 7.3 鲁棒性与降级

| 情况 | 处理 |
| --- | --- |
| 手掌旋转 / 远近变化 | 全部指标按 `palmSize` 归一化，`mcpFlex` 用掌轴作参考 |
| 手被画面边缘裁切 | 任一关键点距边缘 < `clipMargin 0.02` → 置信度 × `clipPenalty 0.75`，标 `clipped` |
| 检测置信度低 | 与 `handScore` 相乘后再判 `lowConfidenceFloor 0.45`，低于则 `unknown` + `degraded` |
| 双手同时出现 | 取 `palmSize × score` 更大的为主导手；`multiHand=true`、`degraded=true`（状态机降低灵敏度） |
| 无手 | 返回 `gesture: 'unknown'`, `reason: 'no-hand'` |
| 关键点缺失 / NaN | `computeHandMetrics` 返回 `null`，上层按 no-hand 处理 |

### 7.4 离线校准

`tests/calibrate.mjs` 用参数化合成手模型（21 点、两骨 IK）生成「数字 1~6 / 比心 / 张开 / 握拳」× 3 组旋转与缩放（0°/18°/-22°，0.3/0.36/0.42）= 27 组样本，断言分类结果与置信度。

```
$ node tests/calibrate.mjs
num_1~num_6  1.00  PASS      heart      0.98  PASS
open_palm    1.00  PASS      fist       1.00  PASS
... 27/27 PASS, fails=0
```

`tests/scoring-cases.mjs` 是第二层防线：直接给 `scoreGestures` 喂指标（绕开几何），复现真人最常踩的混淆——「拇指贴在食指侧面的比心」「拇指+小指的六」不许被判成张开手或数字 1，而真正张开五指仍要拿满分。

改阈值后先跑这两个，再上真机。

---

## 8. 粒子系统与渲染管线

### 8.1 数据结构：SoA + 交换删除

不使用 `Array<Particle>`（GC 压力 + 缓存不友好），而是并行的 `Float32Array`：

```js
px, py, pz        // 位置
vx, vy, vz        // 速度
r, g, b           // 颜色
aSize, aTtl, aMaxTtl, aAlpha, aPhase
aGScale, aDScale  // 每粒子的重力 / 阻尼倍率（爱心用 0.22 / 2.4）
```

- 容量 `poolSize`（high 26000 / low 9000），一次性预分配，**永不扩容**。
- 活跃粒子始终连续存放在 `[0, alive)`；粒子死亡时把最后一个活跃粒子搬到空位（swap-remove），O(1) 回收、零空洞。
- 每帧只对活跃区 `setDrawRange(0, alive)` + `addUpdateRange(0, alive)`，未用部分不上传 GPU。
- 池满时：在最近 32 个槽位里扫描「剩余寿命最低」的淘汰，而不是随机覆盖（避免闪断）。

### 8.2 基本形态

| 形态 | 生成方式 | 视觉 |
| --- | --- | --- |
| **heart** 爱心 | 沿爱心参数曲线取样（`x = 16sin³t`, `y = 13cos t - 5cos2t - 2cos3t - cos4t`），外圈初速 ∝ 半径 → 轮廓与扩散同步成形；`gravityScale 0.22`、`dragScale 2.4` 保证轮廓不被重力扯散；`fillRatio 0.25` 填充内部 | 可辨认的粉色心形 + 柔和光晕 + 中心爆闪 |
| **ring** 环形 | 角度均匀分布 + `thickness 0.06` 径向抖动 + `zSpread 0.25`；初速沿半径方向 `speed 4.2` | 稳定扩张的发光圆环 |
| **multi** 多簇 | `clusters 5` 个爆炸点，围绕手掌位置按 `spread 0.52×5` 世界单位分布，`delayStep 150ms` 错时绽放，半径 ×0.5 | 层次递进的连环爆 |
| **hex** 六边形（`num_6`） | 半径 `3.1 × scale` 的扁六边形上排 6 个爆炸点，顺时针每 120ms 一簇，环爆与球爆交替，单体半径 ×0.5 / ×0.58 | 环绕一周依次点亮，像一圈小灯笼 |
| **burst** 普通 | 球面均匀采样方向 + `speed 5.6` 初速 | 经典球形烟花 |

外加 `flash`：单颗大粒子（`size 16`, `life 0.18s`）代替独立 pass，成本近乎为零。

拖尾（trails）：每隔 `interval 0.055s` 在粒子位置补一颗短寿命（0.34s）、低速、小尺寸的粒子，每帧预算 `budgetPerFrame 220`，低画质关闭。

### 8.3 着色器

顶点着色器：

```glsl
float speed   = length(vVelocity);
float size    = aSize * uSizeScale * (1.0 + speed * 0.04);   // 快的更大，有速度感
size         *= uPixelRatio * (1.0 + (1.0 - life) * 0.6);    // 临终略放大
gl_PointSize  = size / max(-mvPosition.z, 0.001) * uDistanceFalloff;  // 透视衰减
```

- `aSize` 为世界单位，除以视深实现**近大远小**；`uMaxPointSize` 夹紧，防止贴近相机时铺满屏。
- `vLife` / `vAlpha` / `vPhase` / `vColor` 传给片元。

片元着色器：

```glsl
float d    = length(gl_PointCoord - 0.5) * 2.0;      // 0 中心 → 1 边缘
float core = smoothstep(1.0, 0.0, d);                // 软边，避免方点
float glow = pow(core, 2.2);                         // 径向辉光
float sparkle = 1.0 - uFlicker * (0.5 + 0.5 * sin(vPhase + uTime * 30.0));
vec3  col  = vColor * (0.86 + 0.08 * core) + vec3(core * core * 0.08);  // 白核仅 8%
gl_FragColor = vec4(col * sparkle, vAlpha * glow * uOpacity);
```

- `AdditiveBlending` + `depthWrite: false` + `depthTest: true`：叠加发光但保留深度遮挡。
- 白核压到 0.08、`opacity 0.68`、bloom 阈值 0.32——这三项是解决「中心过曝成一坨白光」的关键，逐项调过。

### 8.4 后期链

```
RenderPass → AfterimagePass(damp 0.62) → UnrealBloomPass(strength 0.55, radius 0.6, threshold 0.32) → OutputPass
```

低画质时**跳过 composer**（直接 `renderer.render`），像素比钉在 1，bloom 关闭，粒子数降到 1/3。

### 8.5 性能保护

| 机制 | 触发 | 动作 |
| --- | --- | --- |
| 自适应降级 | 连续 90 帧平均帧时 > 26ms | 像素比降一级（最低 1.0），仍差则自动切低画质 |
| 硬上限 | `hardCap 40000` | `_spawn` 前检查，超限立刻淘汰最老粒子 |
| 池满淘汰 | `alive === capacity` | 32 槽扫描，淘汰剩余寿命最低者，计 `evicted` |
| 推理超时 | 单帧 > `inference.timeoutMs 2000` | 丢弃该帧结果 + 计数，不阻塞 |
| 推理跳帧 | 上一帧未完成 | 新回调直接 return |
| 分辨率降级 | 设备能力不足 | 请求 1280×720，失败降级到 640×480，保证推理帧率 |

---

## 9. 配置与调参

所有参数集中在 **`js/config.js`** 的 `CONFIG` 对象，运行时可直接改（调试面板就是这么做的）。完整字段与调参方法见 **[docs/tuning.md](docs/tuning.md)**，这里给最快的路径。

### 9.1 五个高频参数

| 症状 | 参数 | 建议 |
| --- | --- | --- |
| 手势不灵敏、要摆很久才触发 | `stateMachine.confirm.minFrames` 6→4，`enterMinConfidence` 0.58→0.5 | 更快但更抖 |
| 误触发多（甩手就炸） | `minFrames` 6→8，`voteRatio` 0.72→0.82 | 更稳但更迟钝 |
| 比心被识别成握拳 | `gestures.heart.pinchMax` 0.40→0.46；`priorityMargin` 0.12→0.16 | 放宽比心 |
| 握拳停不下来 | `gestures.fist.maxExtension` 0.3→0.38 | 更容易进入 STOPPED |
| 画面过曝 | `fireworks.opacity` 0.68→0.5；`quality.high.bloomStrength` 0.55→0.4；`bloomThreshold` 0.32→0.38 | 降亮度保层次 |

### 9.2 调参流程（现场）

1. 按 `D` 打开调试面板，**先看「手势判定」组**：HUD 会实时显示四个手势的分数与关键指标。
2. 摆出目标手势，观察目标手势分数是否稳定 > 0.7，且比其它手势高 0.12 以上。
3. 不稳定 → 微调该手势的单一必要条件（一次只动一个），立刻看分数变化。
4. 分数稳了但触发慢 → 进「确认与冷却」组调 `minFrames` / `voteRatio`。
5. 视觉不满意 → 进「烟花物理」组调重力、阻尼、半径、粒子数。
6. 调好后点 **复制配置**，把 JSON 覆盖回 `js/config.js`（面板只改内存，不持久化）。

### 9.3 参数总览（节选）

```js
CONFIG = {
  camera:      { width, height, frameRate, facingMode, deviceId, mirrored },
  inference:   { maxFps, numHands, delegate, modelLocal, modelRemote, wasmRoot,
                 loadTimeoutMs, cpuLoadTimeoutMs, timeoutMs, min*Confidence },
  smoothing:   { palm: {minCutoff 1.1, beta 0.012}, landmark: {minCutoff 2.2, beta 0.05} },
  gestures:    { minPalmSize 0.06, minDetectionScore 0.55, clipMargin 0.02,
                 clipPenalty 0.75, lowConfidenceFloor 0.45, priorityMargin 0.12,
                 numbers{countLow 0.42, countHigh 0.66, thumbMin 0.5, indexFlexMax 42},
                 heart{...}, open_palm{...}, fist{...}, priority[...], priorityMargin },
  stateMachine:{ confirm{windowMs 260, minFrames 6, voteRatio 0.72, maxGapMs 220, enterMinConfidence 0.58},
                 cooldown{heart 1400, num_1..num_6, open_palm 2600, fist 900, burst 700},
                 stop{recoverFrames 12, recoverWindowMs 900, handLostMs 2500},
                 autoFire{idleMs 5000, intervalMs [1600,3200], positionJitter 0.28, radiusScale [0.85,1.25]} },
  fireworks:   { poolSize{high 26000, low 9000}, hardCap 40000, gravity 2.4, drag 0.62,
                 heart{count, radius, expandSpeed, life, gravityScale, dragScale, size, fillRatio},
                 ring{...}, burst{...}, multi{...}, flash{...}, trails{...}, opacity, flicker },
  quality:     { high{pixelRatioCap, bloom*, afterimageDamp}, low{...} },
  render:      { fov, cameraZ, pointSizeScale, maxPointSize, starCount },
  ui:          { hudHz, showLandmarks, showDebug, gestureLabels },
}
```

---

## 10. 交互与快捷键

| 操作 | 效果 |
| --- | --- |
| 1️⃣~6️⃣ 数字手势 | 1 单发 / 2 双响 / 3 三连 / 4 环爆 / 5 满天花 / 6 六六大顺 |
| 🫰 比心 | 爱心烟花 |
| ✋ 张开五指 | 多簇连环烟花 |
| ✊ 握拳 | 进入停止模式（不再生成新烟花） |
| 鼠标点击画面 | 兜底烟花（不依赖摄像头，随时可用） |
| 长时间无手 | 自动烟花（5s 后） |

快捷键：

| 键 | 功能 | 键 | 功能 |
| --- | --- | --- | --- |
| `D` | 调试面板 | `空格` | 暂停 / 继续 |
| `C` | 清空粒子 | `L` | 关键点显示 |
| `Q` | 高 / 低画质 | `H` | 隐藏 / 显示 HUD |
| `O` | 重置摄像头 | `P` | 重新请求权限 |
| `1`~`6` | 试放对应数字烟花 | | |
| `F` | 全屏 | | |

HUD 显示：当前手势 + 置信度、状态机模式、摄像头 FPS / 推理耗时 / 渲染 FPS、活跃粒子数 / 池容量 / 丢帧、最近触发 + 冷却剩余、摄像头 / 模型 / WebGL / 权限状态。

---

## 11. 测试与验收

### 11.1 自动化

```bash
npm test                           # 一次跑完三套（下面前三条）
node tests/calibrate.mjs           # 分类器：27 组姿态，期望 fails=0
node tests/scoring-cases.mjs       # 评分边界：30 条，期望全部通过
node tests/state-machine.test.mjs  # 状态机：25 项断言
node tests/smoke.mjs               # 无头 Chromium：模块图 / 渲染 / 粒子 / 无异常
```

`tests/smoke.mjs` 校验项：模块图加载成功、启动页隐藏、粒子数在区间内、`bursts` 递增、HUD 有数值、无 `exceptionThrown`、无 console error、无失败请求。

### 11.2 手工验收清单

| # | 场景 | 期望 |
| --- | --- | --- |
| 1 | 数字 1~6 / 比心 / 张开 / 握拳 | 均能触发，响应 < 500ms |
| 2 | 快速切换手势 | 不重复触发，冷却期间同类被拒 |
| 3 | 单帧抖动（手抖一下） | 不触发（投票窗口挡掉） |
| 4 | 手轻微移动 / 旋转 / 前后移动 | 仍能稳定识别 |
| 5 | 手移到画面边缘被裁切 | 置信度下降，不误触发 |
| 6 | 双手同时出现 | 由较大手掌主导，HUD 标 `multiHand` |
| 7 | 握拳停止 → 比心恢复 | 12 帧后恢复并触发 |
| 8 | 握拳停止 → 手离开 2.5s | 自动恢复 IDLE |
| 9 | 长时间无手 | 5s 后自动烟花，半径/间隔随机 |
| 10 | 拒绝摄像头权限 | 错误卡 + hint，鼠标点击仍有烟花 |
| 11 | 拔掉摄像头 / 设备被占用 | 对应错误码，可点「重新连接」 |
| 12 | 模型文件缺失 | `MODEL_LOAD_FAILED`，鼠标兜底可用 |
| 13 | 禁用 WebGL | 错误卡提示，不白屏 |
| 14 | 高 / 低画质切换 | 粒子数、bloom、像素比同步变化，无闪烁残留 |
| 15 | 暂停 / 清空 / 关键点开关 | 立即生效，恢复后状态一致 |
| 16 | 连续运行 10 分钟 | 粒子数回到 0、内存无持续增长、FPS 无衰减 |

### 11.3 10 分钟稳定性自查

浏览器控制台执行：

```js
const s = () => window.__fw.fireworks.getStats();
let base = performance.memory?.usedJSHeapSize;
setInterval(() => {
  const m = performance.memory?.usedJSHeapSize;
  console.log('alive', s().alive, 'cap', s().capacity, 'heap(MB)',
    m ? (m / 1048576).toFixed(1) : 'n/a',
    'Δ', m && base ? ((m - base) / 1048576).toFixed(1) : 'n/a');
}, 10000);
```

判据：`alive` 在停止触发后能回落至 0；`heap` 波动而非单调上升（V8 GC 会有锯齿）；`evicted` 只在实际触顶时增长。

---

## 12. 常见问题排查

完整表见 **[docs/troubleshooting.md](docs/troubleshooting.md)**，速查：

| 现象 | 最可能原因 | 处置 |
| --- | --- | --- |
| 白屏 / 控制台 `Failed to resolve module specifier` | 未走 http，或 importmap 被拦截 | 用 `http://localhost` 访问，确认网络可达 jsDelivr |
| 一直停在启动页 | 模型 404 或 wasm 加载失败 | 检查 `models/hand_landmarker.task` 是否存在；Network 面板看 `.task` 与 `.wasm` |
| `NotAllowedError` | 权限被拒 / 非安全上下文 | 地址栏左侧允许摄像头；确认是 `localhost` 或 https |
| `NotReadableError` | 设备被其他程序占用 | 关闭腾讯会议 / OBS / 相机 App 后点「重新连接」 |
| `NotFoundError` | 无摄像头 | 用键鼠兜底；插外置摄像头后重试 |
| 报错 `MODEL_LOAD_FAILED` | ① 模型缺失 ② 无硬件加速 / 驱动问题导致 delegate 初始化过慢 | 先确认模型 7.5MB；仍失败就点错误卡的「改用 CPU 重试」，或访问 `?delegate=CPU` |
| 模型加载卡很久（30s+） | 软件渲染 / 老显卡初始化慢 | 属正常，启动页会显示已用秒数；`?delegate=CPU` 通常更快 |
| 手势一直 `unknown` | 光线太暗 / 手太远 / palmSize 过小 | 开灯、靠近、调低 `minDetectionScore` |
| 手势能识别但总不触发 | 低帧率下凑不满投票帧数（已自适应）/ 门槛仍偏高 | 看 HUD 提示行；必要时降 `enterMinConfidence`、`minHoldMs` |
| 疯狂误触发 | 门槛过低 / 背景有类似手形物体 | 提高 `voteRatio`、收紧 `pinchMax` |
| 帧率低、粒子卡 | 集显 + 高画质 | 按 `Q` 切低画质；降 `pixelRatioCap` |
| 画面一片白 | bloom 过强 / 粒子叠加过多 | 降 `bloomStrength`、`opacity`、`hardCap` |
| 人物移动时烟花位置抖 | 平滑不足 | 降 `smoothing.palm.minCutoff`（更平滑），或升 `beta`（更快跟随） |

---

## 13. 扩展预留

详细接口设计见 **[docs/extending.md](docs/extending.md)**。

### 13.1 新增手势（4 步）

1. `gesture-detector.js`：在 `scoreGestures()` 里加一个评分函数（返回 0..1），加进 `GESTURES` 与 `priority`。
2. `config.js`：`stateMachine.confirm` 已有全局门槛；如需独立门槛，给 `gestures.<name>` 加 `threshold`，并在 `cooldown` 加一项。
3. `firework-system.js`：若需要新形态，在 `spawn()` 加 `case`（或复用 `burst`）。
4. `ui.js`：`CONFIG.ui.gestureLabels` 加 `{ name, icon, hint }`；调试面板会自动出现该手势的滑杆分组。

**不改** `state-machine`、`main`、`camera` 的任何逻辑。

### 13.2 动态手势（挥手 / 画圈）

预留了三处钩子，不改现有代码即可插入：

- `main.js` 的 `_onHandFrame()` 里已经有 `history` 环形缓冲（最近 24 帧手掌中心 + 时间戳），可直接喂给动态识别器。
- `gesture-detector.js` 的纯函数签名保证「无状态」，动态识别器写成 `detectDynamic(history, config) → {gesture, confidence}` 即可并列挂上。
- 状态机对「事件源」无感知：只要 `sm.update()` 收到 `{gesture, confidence}`，它就按同一套确认 / 冷却逻辑处理。动态手势建议单独一条状态机实例（`window.__fw.dynamicSM`），避免与静态手势争用投票窗口。

### 13.3 双手协同

- `detectHandFrame` 已返回 `hands: [...]`（每只手的完整结果），`multiHand` 已置位。
- 新增 `gesture-pair.js`：`detectPair(frame) → { gesture: 'double_heart', confidence, anchor }`，在 `main._onHandFrame` 里优先调用；命中则绕过单手机器，直接 `bus.emit(FIREWORK_TRIGGERED)`。
- 双手距离、对称性、同时性都可以从 `hands[0].metrics.palmCenter` 与 `hands[1]` 直接算，无需改检测器。

### 13.4 音效联动

- `main.js` 已预留 `_audio` 钩子位置：订阅 `EVENTS.FIREWORK_TRIGGERED`，按 `gesture` 取样本。
- 建议结构：`audio.js` 导出 `class AudioEngine { unlock(); play(kind, {gain, pan}) }`，内部用 `AudioContext` + `AudioBuffer` 池；**首次用户手势时 `resume()`**（浏览器自动播放策略）。
- 声像可用手掌中心的 `x` 映射到 `StereoPannerNode.pan`。

### 13.5 录音回放

- `mock-hand.js` 的 `MockHandSource` 与 `CameraSource` **同构**：都产出 `HandFrame`，`main.js` 只依赖 `onFrame` 回调。
- 录制：在 `_onHandFrame` 里把 `{t, hands}` 推数组，`JSON.stringify` 导出。
- 回放：`new RecordedHandSource(data)` 实现 `init/enable/pause/resume/dispose` + 按时间戳 `emit('camera:frame')`，在 `main.js` 里替换 `cameraSource` 即可，状态机与粒子系统零改动。
- 这也是**离线回归测试**的基础：录一段现场素材，回放验证不误触发。

---

## 14. 已知限制

1. **推理在主线程**：`detectForVideo()` 同步执行。真实 GPU 上约 10~30ms，可接受；若要彻底不阻塞渲染，把 `CameraSource` 的推理挪到 `Worker` + `OffscreenCanvas`（MediaPipe 支持 WebGL2 in worker），接口不变。
2. **软件渲染（SwiftShader / 无 GPU 的无头浏览器）极慢**：模型加载可能 50s+、单帧推理 3s+。真实设备 1~3s / 10~30ms。本工程已加 25s→CPU 回退，但仍可能超时——纯软件渲染环境属于非目标场景，会正确降级为鼠标模式而不是崩溃。
3. **手部遮挡**：MediaPipe 对严重遮挡（手背朝镜头、五指交叠）会丢点，此时走 `degraded` 路径，宁可不触发。
4. **模型不内置**：需自行下载 `hand_landmarker.task`（见第 2 节）。
5. **CDN 依赖**：Three.js 与 MediaPipe wasm 默认从 jsDelivr 拉取。完全离线部署需本地化（见第 2 节说明）。
6. **移动端**：已做响应式与降级（低画质、限制像素比、前后摄像头切换），但 iOS Safari 的 rVFC 行为有差异，首次可能需点按解锁视频播放。

---

MIT-ISH · 仅用于演示与二次开发，请自备模型与素材的授权。
