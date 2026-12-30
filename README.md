# 手势烟花 · Gesture Fireworks

用手势在屏幕上放烟花的网页项目：**打开摄像头 → MediaPipe 识别单手 21 个关键点 → 在指尖位置炸开 3D 粒子烟花**。
纯前端、无构建工具、无需后端，摄像头画面只在本地处理，不上传任何数据。

| 手势 | 判定要点 | 效果 |
| --- | --- | --- |
| **比心** | 拇指尖与食指尖相抵成心尖，食指接近伸直，中指/无名指/小指收拢 | 爱心轮廓烟花（心形参数方程） |
| **比 O** | 拇指与食指捏成闭合圆环、中间有明显空洞，其余手指半弯不握死 | 圆环烟花（随机倾斜的 3D 环） |
| **张开手** | 五指充分伸展、指尖分散 | 大范围球形烟花（体积明显大于其他形态） |
| **握拳** | 四指全部收拢、拇指收起 | **停止发射**，已有粒子继续飞并自然消散 |

---

## 1. 快速开始

必须通过 HTTP 打开（`file://` 无法使用摄像头，也无法加载 ES Module）。

```bash
# 进入项目目录
cd gesture-fireworks

# 方式一：Python（macOS / Linux 自带，Windows 用 py -m http.server 8000）
python3 -m http.server 8000

# 方式二：Node
npx serve -l 8000
# 或者用项目自带的一行脚本
node -e "const h=require('http'),f=require('fs'),p=require('path');h.createServer((q,s)=>{let u=decodeURIComponent(q.url.split('?')[0]);if(u==='/')u='/index.html';const fp=p.join(process.cwd(),u);f.readFile(fp,(e,d)=>{if(e){s.writeHead(404);return s.end('404');}const t={'.html':'text/html','.js':'text/javascript','.css':'text/css','.task':'application/octet-stream','.json':'application/json'}[p.extname(fp)]||'application/octet-stream';s.writeHead(200,{'Content-Type':t});s.end(d);});}).listen(8000,()=>console.log('http://localhost:8000'))"
```

然后浏览器打开 **<http://localhost:8000>**，点击「启动摄像头」并允许权限。

> `python3 -m http.server` 默认会把 `.task` 当 `application/octet-stream` 返回，MediaPipe 用 `fetch` 拿二进制，不受 MIME 影响，可放心使用。

### 浏览器要求

* Chrome / Edge 111+、Safari 16.4+、Firefox 115+（需要 WebGL2 + `getUserMedia` + importmap + ES Module）
* 需要 **安全上下文**：`http://localhost` 或 `https`。用局域网 IP（`http://192.168.x.x`）访问时浏览器会禁用摄像头，请改用 localhost 或配置 https。
* 建议独立显卡 / 较新的集显；移动端建议竖屏使用。

### 网络要求（CDN）

首屏只依赖两个 CDN 模块，都带 CORS 响应头：

| 资源 | 地址 | 版本 |
| --- | --- | --- |
| Three.js | `https://cdn.jsdelivr.net/npm/three@0.169.0/build/three.module.min.js` | 0.169.0（r169） |
| MediaPipe Tasks Vision（JS 包） | `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs` | 0.10.14 |
| MediaPipe wasm（运行时由 `FilesetResolver` 拉取） | `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm` | 必须与上面 **同版本** |
| 手部模型 `hand_landmarker.task` | 优先用项目自带 `./models/hand_landmarker.task`（7.5 MB）；缺失时回落到 `https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task` | float16 / v1 |

**完全离线运行**（内网演示 / CDN 被墙时）：

1. 下载 `three.module.min.js`、`vision_bundle.mjs` 和整个 `wasm/` 目录到本地，例如 `vendor/`；
2. 把 `index.html` 里的 importmap 改成相对路径：
   ```json
   { "imports": {
       "three": "./vendor/three.module.min.js",
       "@mediapipe/tasks-vision": "./vendor/vision_bundle.mjs"
   } }
   ```
3. 把 `js/config.js` 里的 `mediapipe.wasmPath` 改成 `'./vendor/wasm'`；
4. 模型已随项目提供（`models/hand_landmarker.task`），无需额外操作。

---

## 2. 目录结构

```
gesture-fireworks/
├── index.html              # 页面骨架 + importmap + UI 结构
├── css/
│   └── style.css           # 玻璃态 HUD / 预览窗 / 加载与错误覆盖层 / 响应式
├── js/
│   ├── config.js           # ★ 所有可调参数（粒子上限、发射频率、阈值、颜色、重力…）
│   ├── utils.js            # 数学 / HSL 颜色 / toast 小工具
│   ├── gestures.js         # 21 点特征提取 + 四种手势打分 + 防抖状态机
│   ├── fireworks.js        # GLSL 着色器 + 粒子对象池 + 爱心/圆环/球形采样
│   ├── handtracker.js      # 摄像头、MediaPipe HandLandmarker、关键点绘制、资源释放
│   └── main.js             # Three.js 场景、坐标映射、手势→发射、FPS、UI 接线
├── models/
│   └── hand_landmarker.task  # MediaPipe 手部模型（float16，7.5 MB）
├── tools/
│   ├── download-model.sh     # 重新下载模型（可选）
│   └── gesture-test.mjs      # 手势判定离线单元测试（不需要摄像头）
├── TEST-CHECKLIST.md          # 上线前测试清单 + 结果记录
└── README.md
```

模块依赖方向：`main.js` → (`handtracker`, `gestures`, `fireworks`, `config`)；`gestures` / `fireworks` 不反向依赖 UI，可单独测试。

---

## 3. 实现要点

### 3.1 粒子系统（`fireworks.js`）

* **固定槽位对象池**：启动时一次性分配 `maxCount × 13` 个 float（位置/速度/颜色/出生时间/寿命/尺寸/随机种子），
  环形游标复用最旧的槽位，运行期**不创建任何对象**，不会触发 GC 抖动。
* **解析式运动，CPU 零计算**：顶点着色器里直接解带线性阻力的抛物线方程

  \[
  \vec p(t)=\vec p_0+\left(\vec v_0-\frac{\vec g}{k}\right)\frac{1-e^{-kt}}{k}+\frac{\vec g}{k}t
  \]

  每帧 CPU 只更新一个 `uTime` uniform，3600 个粒子也只占一个 draw call。
* **只在有新粒子的帧上传 buffer**：握拳静默时完全不上传，GPU 继续按时间自行演化 —— 这就是「握拳只停止发射、已有粒子自然消散」的实现方式。
* **圆形柔化 + 发光**：片元着色器用 `gl_PointCoord` 做圆形裁切，叠加"柔光晕（`smoothstep(0.5→0)`）+ 白热核"两层；
  透明度按 `smoothstep` 淡入、`pow(1-f, α)` 淡出，并带轻微闪烁。
* **双层辉光**：同一份 BufferGeometry 画两遍 —— 核心层（size×1）+ 辉光层（size×2.8、亮度×0.16），
  用极低成本模拟 bloom（移动端默认关闭辉光层）。
* **形态采样**
  * 爱心：`x=16sin³t`、`y=13cos t−5cos2t−2cos3t−cos4t`，归一化后 × 初速度，附加轻微厚度与 z 抖动；
  * O：单位圆 × 随机欧拉角旋转（每次倾斜不同，形成 3D 环）；
  * 张开手：球面均匀采样，75% 落在球壳、25% 填充内部。

### 3.2 坐标映射（`main.js` 的 `projectToWorld`）

1. **镜像**：`x' = 1 - x`（自拍视角，手往右移烟花就往右移）；
2. **宽高比**：`fit = min(1, 屏幕宽高比 / 视频宽高比)`，把整幅视频等比"装进"屏幕，避免圆形手势被拉成椭圆；
3. **边界**：世界坐标钳制在可视范围的 94% 内，防止爱心贴边被裁；
4. **深度**：MediaPipe 的 `z`（越靠近相机越负）映射到世界 z（±3），只做轻微的发射点纵深 + 3.5% 的尺寸缩放，并做了平滑，不会跳动。

发射点还会用指数阻尼跟随指尖（`1-exp(-14dt)`），既跟手又不抖。

### 3.3 手势判定（`gestures.js`）

不依赖任何绝对像素阈值，全部以**手掌尺寸**（腕 → 中指根）归一化：

* 四指伸展度 = `0.6 × PIP 夹角得分 + 0.4 × (指尖到腕 / 指节到腕) 得分`；
* 拇指伸展度、拇指"收起程度"（拇指尖到食指根的距离）；
* `gapTI`：拇指尖↔食指尖距离；`loopArea`：`5→6→7→8→4→3→2→1` 围成的多边形面积。
  **自交多边形面积会互相抵消**，所以「指尖交叉的比心」`loopArea≈0`，而「真正有洞的 O」`loopArea` 明显更大 —— 这是区分两者的关键信号。
* 每个手势输出 0~4.x 分，并乘上**门控**：
  * 比心 × `heartGate`（食指必须接近伸直）× `touchGate`（两指尖必须靠近）；
  * 比 O × `okGate`（食指必须弯成 C）× `touchGate`；
  * 握拳 × `fistGate`（四指平均夹角必须足够小）；
  * 张开手要求四指**最小**伸展度达标（用最小值而不是平均值，防止"一指伸直"蒙混过关）。
* 判定顺序（`gesture.priority`）：**握拳 > 比心 > 比 O > 张开**，先过线先返回，一次只会出一种烟花。
* 稳定性：特征指数平滑 → 连续 `debounceFrames` 帧一致才切换 → 切换后 `switchCooldownMs` 静默期 → 每种烟花独立发射间隔 → 手离开画面 `graceMs` 后才回到待机。

`tools/gesture-test.mjs` 用 4 组合成骨架跑离线单测（含缩放 70% + 抖动 2% 的鲁棒用例）：

```bash
node tools/gesture-test.mjs   # 期望输出 4/4，4/4
```

### 3.4 资源与异常

* 摄像头：`getUserMedia({ video: { facingMode:'user', 640×480 } })`，**仅在点击按钮后请求**；
* 「关闭摄像头」会 `track.stop()` 并置空 `srcObject`，MediaStream 立即释放（预览窗显示"摄像头未开启"）；
* 页面 `pagehide`（非 bfcache）/ `beforeunload` 时 `landmarker.close()` + `renderer.dispose()`；
* 页面切到后台自动暂停识别循环，切回来自动恢复；
* 权限拒绝 / 无设备 / 被占用 / 非安全上下文 / WebGL 不可用 / 模型加载失败 / 摄像头中断，都有独立的中文提示 + 「重试」按钮，不会白屏。

---

## 4. 可调参数（全部在 `js/config.js`）

| 配置 | 默认值（桌面 / 移动） | 说明 |
| --- | --- | --- |
| `particle.maxCount` | 3600 / 1600 | 粒子池容量 = 粒子硬上限 |
| `particle.countScale` | 1.0 / 0.55 | 单次发射数量系数（移动端省填充率） |
| `particle.drag` / `gravity` | 1.75 / -1.7 | 阻力系数、重力加速度 |
| `particle.sizeRange` | 0.22 ~ 0.40 | 粒子世界尺寸 |
| `particle.life` | 1.5 ~ 2.2 s | 单粒子寿命 |
| `particle.glowLayer` | 开 / 关 | 辉光层（第二遍绘制） |
| `emit.heart` | 420 粒 / 300 ms | 爱心：数量、初速度 9.0、发射间隔 |
| `emit.ok` | 380 粒 / 330 ms | 圆环：数量、初速度 9.2、发射间隔 |
| `emit.open` | 780 粒 / 620 ms | 球形：数量、初速度 12.0、发射间隔 |
| `emit.trail` | 3 粒 / 45 ms | 指尖拖尾 |
| `gesture.debounceFrames` | 5 | 连续 N 帧一致才切换手势 |
| `gesture.graceMs` | 420 ms | 手消失后沿用上一手势的时间 |
| `gesture.switchCooldownMs` | 150 ms | 切换手势后的静默期 |
| `gesture.minScore.*` | 心 2.4 / O 2.5 / 开 2.5 / 拳 2.4 | 各手势过线分数 |
| `gesture.thresholds.touchRatio` | 0.40 | 两指尖相抵的距离阈值（相对手掌） |
| `gesture.thresholds.loopArea` | 0.035 | 判断"有明显圆洞"的面积阈值 |
| `gesture.thresholds.indexStraight` | 140° | 食指伸直判定角 |
| `perf.lowFps` / `lowFpsTimes` | 40 / 3 | 连续 3 秒低于 40fps 自动降级 |
| `perf.qualitySteps` | 1.0 → 0.72 → 0.5 → 0.35 | 自动降级时依次采用的粒子系数 |

**想立刻更省性能**：把 `particle.maxCount` 调到 1500、`emit.open.count` 调到 420，或直接把右上角的「画质」下拉切到「低（50%）」。
**想让画面更炸**：调大 `emit.*.count` 与 `particle.sizeRange`，保持 `maxCount` 至少是「同时存在的最大爆发量 × 1.3」。

---

## 5. 调试

* 点「关键点调试」或按 **D**：预览窗显示 21 点编号 + 拇指尖-食指尖连线，左下角实时打印
  `gapTI / loopArea / indexAngle / 各指伸展度 / 拇指 / 四项得分`，方便对照阈值微调。
* 按 **C**：开 / 关摄像头。
* 控制台里有调试钩子，不接摄像头也能验证渲染：

  ```js
  __fw.spawn('heart', 0, 0.5, 0);  // 在世界坐标 (0,0.5,0) 放一颗爱心烟花
  __fw.spawn('ok', -3, 1, 0);
  __fw.spawn('open', 3, -1, 0);
  __fw.app.fireworks.activeCount(); // 当前存活粒子数
  ```

---

## 6. 常见问题

| 现象 | 原因 / 解决 |
| --- | --- |
| 点了按钮没反应 / 标题一直"正在准备" | 多半是 `file://` 打开的。必须 `http://localhost:8000`。 |
| 提示"摄像头权限被拒绝" | 点地址栏左侧的相机图标 → 允许 → 点「重试」。iOS 需在 设置 → Safari → 相机 里放开。 |
| 提示"当前浏览器不支持 getUserMedia" | 用局域网 IP 或旧版浏览器访问。请用 localhost / https + 新版 Chrome、Edge、Safari。 |
| 一直卡在"正在下载手势模型" | 网络访问不了 `storage.googleapis.com`。项目已自带 `models/hand_landmarker.task`，确认它没被删除；或改 `mediapipe.modelUrls` 指向你自己的镜像。 |
| 控制台出现一次 `404 (models/hand_landmarker.task)` | 只有在你删掉本地模型时才出现，随后会自动回落 CDN，**不影响功能**。 |
| 黑屏但 UI 正常 | WebGL 被禁用或显卡驱动异常，看控制台是否报 WebGL 错误，开启浏览器「硬件加速」。 |
| 很卡 | 下拉「画质」选「低」；或调小 `particle.maxCount`；关闭其他占用摄像头的程序。 |
| 手势老是识别成别的 | 按 D 打开调试面板，看四项得分与特征值，微调 `gesture.thresholds`；见下方"判定说明"。 |
| 移动端没有预览窗口 | 预览窗会缩小到右下角（148×111），属正常响应式布局。 |

### 关于「比心」和「比 O」的判定说明（UI 中也写明了）

* **比心**：拇指尖与食指尖**相抵/交叉**形成心尖，**食指接近伸直**（PIP 夹角 > ~140°），其余三指收拢。
  几何上两指尖交叉会让 `loopArea` 趋近 0。
* **比 O**：拇指与食指捏成**闭合圆环**且中间有明显空洞（`loopArea` 大），**食指弯成 C 形**（PIP 夹角 < ~145°），
  其余手指半弯、不握死。
* 两者都要求"两指尖靠近"，区别就在「食指是直还是弯」+「中间有没有洞」。

---

## 7. 数据与隐私

* 视频流只进入 `<video>` 和 MediaPipe 的 wasm，**不经过任何网络请求**；
* 不上传、不录制、不落盘；关闭摄像头即释放 MediaStream；
* 唯一的网络请求是上面表格里的 CDN 资源与模型文件。

## 8. 许可

代码可自由使用与修改。内置模型 `hand_landmarker.task` 来自 Google MediaPipe（Apache-2.0），
Three.js 为 MIT。
