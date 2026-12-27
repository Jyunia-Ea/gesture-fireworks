# 调参指南

所有参数在 `js/config.js` 的 `CONFIG`。改文件 = 改默认值；改调试面板 = 只改运行内存（刷新即恢复）。

调参顺序建议：**识别分数 → 确认门槛 → 冷却节奏 → 视觉物理**。前一档不稳，后一档白调。

---

## 0. 先看三个数

按 `D` 打开调试面板，HUD 上有：

| 指标 | 健康值 | 含义 |
| --- | --- | --- |
| 目标手势 `scores.<g>` | **> 0.72**，且比次高 **> 0.15** | 判定是否清晰 |
| `confidence` | > 0.7 | 综合置信（含检测分、裁切惩罚） |
| `palmSize` | > 0.12 | 手在画面里够不够大（< 0.06 直接被过滤） |

低于这些值，先解决**环境和手型**，不要动参数。

---

## 1. 手势识别阈值（`CONFIG.gestures`）

### 1.1 全局

| 参数 | 默认 | 作用 | 调法 |
| --- | --- | --- | --- |
| `minPalmSize` | 0.06 | 手掌尺度下限（归一化） | 远距离识别不到就降到 0.045；误把背景当前景就升到 0.09 |
| `minDetectionScore` | 0.55 | MediaPipe 手部检测置信度门槛 | 暗光下调到 0.45，误检多升到 0.65 |
| `clipMargin` | 0.02 | 边缘判定阈值 | 手常贴边就升到 0.035 |
| `clipPenalty` | 0.75 | 裁切时的置信度折扣 | 贴边误触发多就降到 0.6 |
| `lowConfidenceFloor` | 0.45 | 低于此值输出 `unknown` | 想更"敢判"降到 0.35 |
| `priorityMargin` | 0.12 | 优先级仲裁的分数容差 | 见 §1.3 |

### 1.2 手指伸展度映射（`gestures.straighten`）

伸展度 `extension` 是四种手势的公共基础量，来自「关节转折角」与「指尖归一化距离」的加权和。

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `straightDeg` | 26 | 转折角 ≤ 26° 视为完全伸直（映射到 1） |
| `curledDeg` | 92 | 转折角 ≥ 92° 视为完全弯曲（映射到 0） |
| `tipNear` | 0.9 | 指尖/手掌尺度比 ≤ 0.9 视为"贴近掌心" |
| `tipFar` | 1.55 | ≥ 1.55 视为"完全伸展" |
| `thumbStraightDeg` / `thumbCurledDeg` | 30 / 85 | 拇指专用（拇指骨段短，角度更陡） |

**诊断法**：手完全伸直时，若某指的 `extension` 只有 0.6，说明该指在画面里被透视压缩了 → 把 `straightDeg` 提到 32~35。

### 1.3 四种手势的专属参数

#### heart（比心）

| 参数 | 默认 | 调法 |
| --- | --- | --- |
| `pinchMax` | 0.40 | 捏合距离上限（/palmSize）。比心不测"指尖对指尖"，而测 `min(拇指尖-食指尖, 拇指尖-食指中段×1.15)`——真人比心多半是拇指贴在食指侧面 |
| `pinchIdeal` | 0.08 | 捏合"最完美"距离，用于给满分 |
| `indexFlexMin/Max` | 22 / 95 | 食指屈曲角区间。比心时食指需明显弯下 |
| `otherCurlMin` | 0.45 | 其余三指的弯曲度下限（1 - extension） |
| `threshold` | 0.60 | 低于此分不参与竞争 |

#### ok_circle（OK）

| 参数 | 默认 | 调法 |
| --- | --- | --- |
| `pinchMax` | 0.38 | OK 的圆孔通常比比心大，比心已改用"拇指尖-食指中段"指标，两者不再抢同一指标 |
| `holeMin/Max` | 0.22 / 1.05 | 圆孔直径区间，防"捏死"和"没碰上" |
| `otherExtensionMin` | 0.55 | 其余三指必须伸展——这是 OK 与比心的核心区别 |
| `indexFlexMin/Max` | 28 / 100 | 食指弯成圈的角度带 |
| `threshold` | 0.62 | |

#### open_palm（张开）

| 参数 | 默认 | 调法 |
| --- | --- | --- |
| `minExtension` | 0.55 | 四指**平均**伸展度下限（用于加分，不再单独决定判定） |
| `perFingerMin` | 0.45 | 四指里**最弯那一指**的下限。OK / 比心的食指是弯的，靠这一项把它们从张开手里剔除 |
| `pinchGuardMin/Max` | 0.38 / 0.78 | 拇指-食指距离落在此区间（说明在捏合）时，把张开手分数按 smoothstep 压到 0.22 倍 |
| `minSpread` | 0.62 | 指尖两两平均距离 / palmSize。**手指并拢张开手掌**会掉到 0.4 → 降到 0.5 |
| `minThumb` | 0.5 | 拇指伸展下限 |
| `threshold` | 0.62 | |

#### fist（握拳）

| 参数 | 默认 | 调法 |
| --- | --- | --- |
| `maxExtension` | 0.30 | 四指平均伸展度上限。握不紧 → 升到 0.38 |
| `maxThumbExtension` | 0.62 | 拇指辅助（允许侧贴不包住） |
| `threshold` | 0.60 | |

### 1.4 优先级仲裁

```js
priority: ['heart', 'ok_circle', 'open_palm', 'fist'],
priorityMargin: 0.12
```

规则：最高分与次高分差 < `priorityMargin` 时，取优先级更高的。

- 比心被误判成握拳 → 升到 0.16（更偏向 heart）。
- 真握拳被误判成比心 → 降到 0.06，同时把 `heart.pinchMax` 收紧。
- `fist` 排最后是有意的：握拳是最"宽容"的手势（四指弯曲），必须让更具体的形态先赢。

---

## 2. 确认与冷却（`CONFIG.stateMachine`）

### 2.1 确认门槛

| 参数 | 默认 | 影响 |
| --- | --- | --- |
| `confirm.windowMs` | 260 | 投票窗口时长。加大 → 更稳更慢 |
| `confirm.minFrames` | 6 | 窗口内最少样本数。**最常用的灵敏度旋钮** |
| `confirm.voteRatio` | 0.72 | 目标手势的加权占比门槛。**最常用的防误触旋钮** |
| `confirm.maxGapMs` | 220 | 窗口内允许的最大空档，超过视为"手丢了" |
| `confirm.enterMinConfidence` | 0.58 | 最新一帧的置信度硬门槛 |

典型组合：

| 场景 | minFrames | voteRatio | enterMinConfidence |
| --- | --- | --- | --- |
| 展台现场（人多、光线杂） | 8 | 0.82 | 0.65 |
| 普通办公环境 | 6 | 0.72 | 0.58 |
| 昏暗 / 远距离 / 想更灵敏 | 4 | 0.62 | 0.50 |

经验公式：`windowMs ≈ minFrames / 推理FPS * 1000 * 1.4`。30FPS 推理时 6 帧 ≈ 200ms，窗口给到 260ms 留了容错。

### 2.2 冷却

| 参数 | 默认(ms) | 说明 |
| --- | --- | --- |
| `cooldown.heart` | 1400 | 爱心寿命 2.6~3.6s，1.4s 允许叠两发 |
| `cooldown.ok_circle` | 1600 | |
| `cooldown.open_palm` | 2600 | 多簇信息量大，压慢节奏 |
| `cooldown.fist` | 900 | 只切模式 |
| `cooldown.burst` | 700 | 鼠标 / 自动 |

冷却太短 → 现场"机关枪"，观感廉价；太长 → 交互迟钝。**建议先按上表，再按现场节奏 ±30%。**

注意：**上升沿（armed）机制独立于冷却**。按住不放只触发一次，即使冷却已过。

### 2.3 停止模式

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `stop.recoverFrames` | 12 | 其他手势需连续保持的帧数 |
| `stop.recoverWindowMs` | 900 | 该计数必须落在此时长内（防低帧率下凑帧） |
| `stop.handLostMs` | 2500 | 手离开画面多久自动恢复 |

握拳"停不下来"→ 降 `recoverFrames` 到 8；容易误恢复 → 升到 16 或把 `recoverWindowMs` 收到 700。

### 2.4 自动烟花

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `autoFire.idleMs` | 5000 | 多久无手后启动 |
| `autoFire.intervalMs` | [1600, 3200] | 间隔随机区间 |
| `autoFire.positionJitter` | 0.28 | 位置随机范围（NDC 比例） |
| `autoFire.radiusScale` | [0.85, 1.25] | 半径随机倍率 |

"自动烟花太频繁"→ 把 `intervalMs` 提到 `[2600, 4200]`；"人走了半天才炸"→ `idleMs` 降到 3000。

---

## 3. 平滑（`CONFIG.smoothing`）

采用 OneEuro 滤波器：低速时强平滑（消抖），高速时弱平滑（不拖尾）。

| 参数 | 默认 | 作用 |
| --- | --- | --- |
| `palm.minCutoff` | 1.1 | **越小越平滑**、延迟越大 |
| `palm.beta` | 0.012 | **越大跟随越快**、抖动越多 |
| `landmark.minCutoff` | 2.2 | 关键点绘制用，可比手掌更跟手 |
| `landmark.beta` | 0.05 | |

调法：

- 烟花位置抖 → `minCutoff` 1.1 → 0.7。
- 手快速移动时烟花"追不上" → `beta` 0.012 → 0.05。
- 手静止但位置缓慢漂移 → 降 `minCutoff` 到 0.5。

---

## 4. 烟花物理与形态（`CONFIG.fireworks`）

### 4.1 全局

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `poolSize.high` | 26000 | 高画质池容量 |
| `poolSize.low` | 9000 | 低画质池容量 |
| `hardCap` | 40000 | 绝对上限，任何情况不越过 |
| `gravity` | 2.4 | 世界单位/s²（重力加速度） |
| `drag` | 0.62 | 基础阻尼系数（每粒子还会乘自己的 `dScale`） |
| `opacity` | 0.68 | 全局不透明度 |
| `flicker` | 0.18 | 闪烁幅度（0 = 不闪） |

`gravity` 与 `drag` 是**观感基调**：
- `gravity` 大 → 烟花"沉"，下坠快；小 → 漂浮感强。
- `drag` 大 → 扩散迅速衰减，爆炸"闷"；小 → 扩散远，像礼花。

### 4.2 heart（爱心）

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `count.high/low` | 520 / 210 | 粒子数 |
| `radius` | 2.3 | 心形尺度（世界单位） |
| `expandSpeed` | 2.2 | 从中心向外扩散的初速 |
| `life` | [2.6, 3.6] | 寿命区间（s） |
| `gravityScale` | 0.22 | **爱心专用的重力倍率，压得很低** |
| `dragScale` | 2.4 | 阻尼放大，让粒子"停"在轮廓上 |
| `size` | [1.8, 3.2] | 粒子尺寸 |
| `fillRatio` | 0.25 | 内部填充比例（0 = 纯轮廓，1 = 实心） |

**爱心轮廓糊掉的三条原因**（按概率排序）：

1. `gravityScale` 太大（>0.4）→ 下半部被拉长。保持 ≤0.3。
2. `dragScale` 太小（<1.5）→ 粒子还在扩散，来不及"定形"。提到 2.0~3.0。
3. `expandSpeed` 与 `radius` 不匹配 → 外圈和中圈不同步到达。经验：`expandSpeed ≈ radius * 0.95`。

### 4.3 ring（环形）

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `count` | 340 / 150 | |
| `radius` | 1.3 | 初始环半径（不是最终半径） |
| `speed` | 4.2 | 径向初速 |
| `life` | [1.6, 2.4] | |
| `gravityScale` | 0.35 | |
| `dragScale` | 1.0 | |
| `thickness` | 0.06 | 环带厚度（径向抖动） |
| `zSpread` | 0.25 | 深度抖动，让环有立体感 |

环"不圆"→ 检查 `thickness` 与 `speed`：`speed` 不均会让环偏。当前实现角度严格均匀，所以不圆通常来自 `zSpread` 过大。

### 4.4 burst（普通爆炸）

`count 300/130`、`radius 1.3`、`speed 5.6`、`life [1.3, 2.2]`、`size [1.4, 2.6]`。
球面均匀采样（避免两极堆积），适合做自动烟花的默认形态。

### 4.5 multi（多簇）

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `clusters` | 5 / 3 | 爆炸点数量 |
| `spread` | 0.32 | 相对手掌位置的扩散（×5 得世界单位） |
| `delayStep` | 130 | 相邻簇的延迟（ms） |
| `radiusScale` | 0.55 | 每簇半径相对 burst 的缩放 |

"层次不够" → 提 `delayStep` 到 180~220；"散得太开像杂点" → 降 `spread` 到 0.22。

### 4.6 flash 与 trails

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `flash.enabled` | true | 中心爆闪（单颗大粒子，非独立 pass） |
| `flash.life` / `size` | 0.18s / 16 | |
| `trails.interval` | 0.055 | 拖尾采样间隔（s） |
| `trails.life` | 0.34 | 拖尾寿命 |
| `trails.budgetPerFrame` | 220 | 每帧最多生成多少拖尾粒子（限流阀） |

拖尾是最吃粒子数的项。卡顿优先降 `budgetPerFrame` 或直接 `enabled: false`。

---

## 5. 画质（`CONFIG.quality`）

| 参数 | high | low | 说明 |
| --- | --- | --- | --- |
| `pixelRatioCap` | 2 | 1 | 像素比上限 |
| `bloomStrength` | 0.55 | 0 | 辉光强度 |
| `bloomRadius` | 0.6 | 0 | 辉光半径 |
| `bloomThreshold` | 0.32 | 1 | 触发辉光的亮度阈值 |
| `afterimageDamp` | 0.62 | 0 | 拖影强度（0 = 关闭） |

**过曝（白团）的调整顺序**：
1. `bloomThreshold` 0.32 → 0.42（先抬阈值，只让最亮的核心发光）；
2. `bloomStrength` 0.55 → 0.35；
3. `opacity` 0.68 → 0.5；
4. 着色器里的白核项 `0.08` → 0.04（`shaders.js` 中 `vec3(core*core*0.08)`）。

**反之发暗**：按相反顺序抬回去，但 `bloomThreshold` 不要低于 0.25，否则背景星空也会发光。

---

## 6. 渲染（`CONFIG.render`）

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `fov` | 45 | 透视视场角 |
| `cameraZ` | 12 | 相机距离 |
| `pointSizeScale` | 34 | 点尺寸全局系数（着色器 `uSizeScale`） |
| `maxPointSize` | 120 | 单点像素上限（防贴近相机时铺屏） |
| `starCount` | 260 | 背景星点数量 |

粒子"太小看不见" → `pointSizeScale` 34 → 44；但注意这会同时放大拖尾粒子。

---

## 7. 摄像头与推理（`CONFIG.camera` / `CONFIG.inference`）

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `camera.width/height` | 1280×720 | 请求值；设备不支持会自动降到 640×480 |
| `camera.frameRate` | 30 | |
| `inference.maxFps` | 30 | 推理上限；集显建议 15~20 |
| `inference.numHands` | 2 | 降到 1 可省约 30% 推理时间 |
| `inference.delegate` | `'GPU'` | 老设备改 `'CPU'` 更稳 |
| `inference.loadTimeoutMs` | 25000 | GPU 模型加载超时 → 回退 CPU |
| `inference.cpuLoadTimeoutMs` | 30000 | CPU 回退路径超时 |
| `inference.timeoutMs` | 2000 | 单帧推理超时（仅计数，不中断） |

集显笔记本（Intel Iris / UHD）建议：`maxFps: 20`、`numHands: 1`、低画质。

---

## 8. 现场调参 SOP

```
① 光线：正面补光，别背光，别让窗在身后
② 距离：手掌占画面 1/5 ~ 1/3（palmSize 0.12~0.30）
③ 开 D，看 scores：目标 > 0.72 且领先 > 0.15
   ├─ 不达标 → 调 gestures.<g> 的单一必要条件（一次一个）
   └─ 达标 → 下一步
④ 摆 10 次，看触发几次
   ├─ < 6 次 → 降 minFrames 或 enterMinConfidence
   ├─ > 10 次（重复触发）→ 升 voteRatio / 加冷却
   └─ 手不动也触发 → 提 minDetectionScore、检查背景
⑤ 扫一遍四种手势，确认互不串台（尤其 heart vs fist）
⑥ 调视觉：重力/阻尼/半径/粒子数（先形状后亮度）
⑦ 点「复制配置」→ 覆盖回 js/config.js
⑧ 刷新页面，复跑 ④⑤，确认持久化生效
```

---

## 9. 一次改动只动一个参数

调试面板每组参数旁都有重置按钮。改完立刻做 10 次触发统计，再动下一个。同时改三个参数，你无法归因——这是现场调参最常见的翻车方式。
