# 手势交互烟花系统 · Gesture Fireworks

摄像头 → MediaPipe HandLandmarker（21 关键点）→ 手势语义 → 状态机 → Three.js 粒子烟花 + 自定义 GLSL。

比出数字 1~6 放出对应烟花，双手合拢比心出爱心，握拳停止。

```
技术栈：MediaPipe Tasks Vision 0.10.14 + Three.js 0.160.1 + 原生 ES Module + importmap + 自定义 GLSL
无需打包工具：直接静态服务器打开即可运行
```

---

## 1. 快速开始

**必须通过 HTTP(S) 访问**：`file://` 下 ES Module、`importmap`、`getUserMedia`（安全上下文）全部不可用。任选一种方式起服务，然后打开 `http://localhost:8000`：

```bash
# Python（零依赖，推荐）
python3 -m http.server 8000          # macOS / Linux
python  -m http.server 8000          # Windows（没有 python3，用 python 或 py）

# Node
npm start                            # = npx serve . -l 8000
npx serve . -l 8000                  # 或 npx http-server . -p 8000

# VS Code：装 Live Server 扩展 → 右键 index.html → Open with Live Server（127.0.0.1:5500）
```

> **Windows 用户注意**：PowerShell 里 `mkdir`、`curl`、`wget` 都是别名（`curl` 实为 `Invoke-WebRequest`），不接受 `-p` / `-L` / `-o`。本仓库脚本已改成跨平台写法，直接 `npm run xxx`，不要照抄 bash 命令。

**首次进入**：启动页两个入口——「开启摄像头」（授权后加载手部模型，真实 GPU 约 1~3 秒）、「仅用鼠标」（不请求摄像头，用于演示与排障）。

**URL 参数**：

| 参数 | 说明 |
| --- | --- |
| `?autostart=1` | 跳过启动页自动请求摄像头 |
| `?mock=1` | 用合成手数据源，不请求摄像头（`?mock=heart,num_6` 可指定序列） |
| `?quality=low` | 低画质启动（省电 / 弱显卡 / 投屏） |
| `?debug=1` | 直接展开调试面板 |
| `?cdn=unpkg` | 强制使用 unpkg（`fastly` / `jsdelivr` 同理） |
| `?delegate=CPU` | 跳过 GPU，直接用 CPU 加载与推理 |

**依赖加载**：`index.html` 没有静态 importmap，由 `js/bootstrap.js` 依次探测 fastly.jsdelivr → unpkg → cdn.jsdelivr（各 2.6s 超时），选中后注入 importmap、记录 `window.__CDN_BASE__`（wasm 跟随同源），再动态加载 `./js/main.js`；看门狗 12s 给软提示、25s 才报错，之后若自行成功会自动收起。

**内置自检**：

```bash
npm test                 # 校准 27 组 + 评分边界 30 条 + 状态机 25 项
node tests/smoke.mjs     # 无头 Chromium 冒烟：模块图 / 渲染 / 粒子 / 事件 / 控制台
```

浏览器内可视单测：打开 `tests/gesture-detector.test.html`，实时查看数字 1~6、双手比心、握拳的分数与 PASS/FAIL。

---

## 2. 模型文件放置

```
gesture-fireworks/
└── models/
    └── hand_landmarker.task      ← 7.5 MB，float16 版
```

推荐用仓库自带脚本（Windows / macOS / Linux 通用，会自动建目录、带进度下载、校验大小、原子重命名）：

```bash
npm run download-model            # 已存在且完整则跳过
npm run download-model -- --force # 强制重下
```

手动下载（官方地址 `https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task`）：

```bash
# macOS / Linux
mkdir -p models && curl -L -o models/hand_landmarker.task <上面的地址>

# Windows PowerShell（不要用 curl，用 Invoke-WebRequest）
New-Item -ItemType Directory -Force models | Out-Null
Invoke-WebRequest -Uri "<上面的地址>" -OutFile "models\hand_landmarker.task"
```

- 模型必须自行提供，仓库不内置二进制。缺失时报 `MODEL_LOAD_FAILED`，页面仍可用鼠标兜底。
- `config.inference.modelLocal` 指向 `./models/hand_landmarker.task`；`modelRemote` 只是兜底（jsDelivr 上的 `@mediapipe/tasks-vision` 包不含 `.task`，生产以本地文件为准）。
- WASM 运行时从 CDN 加载（`config.inference.wasmRoot`）。完全离线部署时，把 `@mediapipe/tasks-vision@0.10.14/wasm` 拷到 `vendor/wasm/` 并改 `wasmRoot`，Three.js 的 ESM 与 `examples/jsm/` 拷到 `vendor/three/` 并改 importmap。

---

## 3. 目录结构

```
gesture-fireworks/
├── index.html                      # 页面骨架 + DOM 结构（importmap 由 bootstrap.js 注入）
├── css/style.css                   # HUD / 控制栏 / 调试抽屉 / 错误卡 / 启动页
├── js/
│   ├── bootstrap.js                # CDN 探测 + 动态 importmap + 看门狗
│   ├── config.js                   # ★ 唯一配置源 CONFIG + qualityProfile()
│   ├── main.js                     # App：装配、主循环、坐标投影、自适应降级
│   ├── camera.js                   # CameraSource：摄像头 + HandLandmarker + HandFrame
│   ├── gesture-detector.js         # ★ 纯函数手势分类（无副作用，可离线跑）
│   ├── gesture-state-machine.js    # ★ 确认 / 投票 / 冷却 / 停止 / 自动烟花
│   ├── firework-system.js          # ★ 粒子池（SoA）+ 形态生成 + 物理
│   ├── shaders.js                  # GLSL：粒子 / 星空
│   ├── ui.js                       # HUD、控制栏、调试面板、Toast、错误卡
│   ├── mock-hand.js                # 合成手数据源（无摄像头开发 / 回放基座）
│   └── core/
│       ├── event-bus.js            # EventBus + EVENTS 常量
│       └── math.js                 # OneEuroFilter / 向量 / 角度 / 随机
├── models/hand_landmarker.task     # 模型（npm run download-model）
├── scripts/download-model.mjs      # 跨平台模型下载器
├── tests/
│   ├── calibrate.mjs               # 分类器离线校准（合成手 × 旋转缩放）
│   ├── scoring-cases.mjs           # 评分边界用例（易混淆手型）
│   ├── state-machine.test.mjs      # 状态机单测
│   ├── smoke.mjs                   # 无头浏览器冒烟
│   └── gesture-detector.test.html  # 浏览器内可视单测
└── docs/images/                    # 效果截图（heart / ring / multi / six）
```

---

## 4. 分层与单向数据流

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
│  → scoreGestures(多必要条件相乘) → detectHandFrame(主导手 / 双手配对)  │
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

**三条硬性边界**：

| 边界 | 规则 | 原因 |
| --- | --- | --- |
| 手势 → Three.js | `gesture-detector.js` 不 import three，不碰 scene / material | 可离线单测、可搬进 Worker、可替换 |
| 粒子 → 手势 | `firework-system.js` 不读状态机、不改手势状态 | 粒子只管自己的生命周期 |
| DOM ↔ 逻辑 | `ui.js` 只消费 `stats:update` / `mode:changed` 等事件与 `snapshot()` | 避免「判断 + 生成 + 更新 DOM」耦合在一起 |

模块之间只通过 EventBus 的事件与只读快照通信，`main.js` 是唯一装配点。

**两条独立的时间线**：

```
渲染循环  requestAnimationFrame    ──▶ dt 驱动粒子积分 + 相机/HUD（永不等待推理）
推理循环  requestVideoFrameCallback ──▶ 只在有新视频帧时推理，且「忙则跳过」
```

推理上限由 `config.inference.maxFps` 控制，渲染掉帧不影响手势响应；所有逻辑用 `performance.now()` + `dt` 驱动，不假设固定帧率。

**坐标链路**：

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

## 5. 已知限制

| 限制 | 具体表现 | 应对 |
| --- | --- | --- |
| **推理在主线程** | `detectForVideo()` 同步执行，真实 GPU 约 10~30ms，可接受但会占渲染时间片 | 要彻底不阻塞渲染，把推理挪到 Worker + OffscreenCanvas（接口不变） |
| **软件渲染极慢** | 无硬件加速时（`chrome://gpu` 显示 SwiftShader），模型加载 50~100s，单帧推理 0.4~3s，`inferFps` 1~3 | 加 `?delegate=CPU`；超时保护已放宽到 120s，不会中途掐断；纯软件渲染属非目标场景，会降级而不是崩溃 |
| **双手只服务比心** | 除「双手比心」外，其他手势只认主导手（手掌更大 / 置信度更高的一只），另一只忽略并标记 `multiHand` 降级 | 比数字、握拳时用一只手 |
| **数字 6 与 1 的边界** | 6 要求「拇指外张 + 小指翘起 + 中间三指全收」，缺一项就判不出来 | 拇指主动往外张；或把 `numbers.thumbMin` 从 0.5 降到 0.42 |
| **手指「半弯」不给分** | 伸展度落在 `countLow 0.42` ~ `countHigh 0.66` 之间时两侧分数都不够，判为未知 | 手指要么伸直要么收回；或收窄这两个门槛 |
| **静态手势** | 挥手、画圈、推掌等动态动作不识别 | 只支持静态手型；动态手势需另建轨迹缓冲区与独立状态机 |
| **按住不放只触发一次** | 上升沿（armed）机制要求先松手或换手势才能再触发 | 这是防连发的设计，不是缺陷 |
| **手部遮挡会丢点** | 手背朝镜头、五指交叠时 MediaPipe 丢关键点，走 `degraded` 路径宁可不触发 | 手掌朝向镜头、拉开手指 |
| **依赖 CDN 首次加载** | Three.js / MediaPipe 从 jsDelivr 拉取，完全断网打不开 | 用 `?cdn=` 切源，或按第 2 节把依赖拷到 `vendor/` |
| **必须 https / localhost** | `file://` 下 `getUserMedia` 与 ES Module 均不可用；局域网 IP 需 https | 用本地服务器（第 1 节三种方式） |
| **需要 WebGL2** | 老浏览器 / 老驱动直接报错退出 | Chrome 90+ / Edge 90+ / Safari 16.4+ |
| **模型不内置** | 缺 `models/hand_landmarker.task` 时报 `MODEL_LOAD_FAILED` | `npm run download-model`（7.5MB） |
| **固定 1280×720@30 采集** | 摄像头不支持时由浏览器自行降级，可能影响远距离识别 | 靠近镜头，或调低 `gestures.minPalmSize` |
| **移动端 rVFC 差异** | iOS Safari 的 `requestVideoFrameCallback` 行为不同，首次可能需点按解锁视频 | 点一下画面即可 |
