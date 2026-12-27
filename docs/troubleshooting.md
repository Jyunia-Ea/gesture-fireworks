# 常见问题排查表

先做一个 30 秒体检：打开控制台，执行

```js
window.__fw.diagnose()
```

会输出摄像头状态、模型状态、WebGL 信息、当前 FPS 与粒子统计。多数问题一眼定位。

---

## A. 页面加载

| 现象 | 原因 | 处置 |
| --- | --- | --- |
| 白屏，控制台 `Failed to resolve module specifier "three"` | 用 `file://` 打开了；或 importmap 不被支持 | 用 http 服务器打开：`python3 -m http.server 8000`。Safari < 16.4 不支持 importmap，请用 Chrome/Edge |
| 白屏，`net::ERR_NAME_NOT_RESOLVED fastly.jsdelivr.net` | 无法访问 CDN | 检查网络/代理；或按 README §2 把 three 与 wasm 本地化 |
| 一直停在启动页，按钮无反应 | JS 语法或模块循环依赖报错 | 看 Console 第一条红字；`node --check js/*.js`（先复制为 `.mjs`） |
| 启动页闪一下就没了，但画面全黑 | WebGL 上下文创建失败 | 见 D 组 |
| 样式全乱 | `css/style.css` 未加载（路径错） | Network 面板看 404 |
| 控制台报 `__fw is not defined` | ① 页面尚未启动完（`__fw` 在 App 构造末尾才挂载）② 模块图加载失败，App 根本没构造 | 等启动页出现；10s 后仍报 → 看是否有「初始化超时」卡片，换 `?cdn=unpkg`；再看控制台第一条红字 |
| `favicon.ico 404` | 浏览器默认请求图标 | 最新版本已内联 SVG favicon；旧版本可忽略，不影响功能 |
| 启动页卡在「正在检查依赖 CDN…」 | 所有 CDN 都探测失败（离线 / 代理拦截） | `?cdn=unpkg` 或 `?cdn=jsdelivr`；彻底离线的做法见 README §2 |

---

## B. 摄像头

| 错误码 / 现象 | 原因 | 处置 |
| --- | --- | --- |
| `PERMISSION_DENIED` (`NotAllowedError`) | 用户拒绝 / 浏览器策略 / 非安全上下文 | 地址栏左侧的相机图标 → 允许；确认是 `localhost` 或 `https`；`chrome://settings/content/camera` 里移除该站点的阻止记录 |
| `DEVICE_BUSY` (`NotReadableError`) | 摄像头被其他程序占用 | 关闭腾讯会议 / 钉钉 / OBS / 相机 App；或换浏览器标签页（同一摄像头不能被两个标签同时占用） |
| `NO_DEVICE` (`NotFoundError`) | 没有可用摄像头 | 插外置 USB 摄像头；Windows 设置 → 隐私 → 相机 → 允许桌面应用访问 |
| `INSECURE_CONTEXT` | 用 IP 或 http 非 localhost 访问 | 换成 `localhost` / `127.0.0.1`，或用 `https`，或 `chrome://flags/#unsafely-treat-insecure-origin-as-secure` 加白名单（仅调试） |
| 摄像头亮但画面黑 | 驱动 / 虚拟机无摄像头直通 | 在系统「相机」应用里验证；VM 需开启 USB 直通 |
| 画面是左右反的 | 镜像显示 | `config.camera.mirrored = false` |
| 画面卡成 5fps | USB 带宽不足 / 分辨率过高 | 降 `camera.width/height` 到 640×480 |
| 切换设备后黑屏 | 旧轨道未释放 | 点「重新连接」；代码里 `switchDevice` 已先 `stop()` 旧轨道 |

---

## C. 模型

| 现象 | 原因 | 处置 |
| --- | --- | --- |
| `MODEL_LOAD_FAILED` + `Failed to fetch` | 模型文件缺失 | 下载到 `models/hand_landmarker.task`（见 README §2） |
| `MODEL_LOAD_FAILED` + `model-XXX 超过 120s 未完成` | 极端慢的软件渲染环境 | 换 `?delegate=CPU`；确认 `chrome://gpu` 里 WebGL2 是 Hardware accelerated |
| 日志 `Graph successfully started running` 出现在超时之后 | 旧版 25s 硬超时把一次即将成功的初始化掐断了 | 已改为「硬超时只防挂死（120s）+ 每秒进度上报」，升级到最新代码即可 |
| 模型加载 30~60s 才成功 | 无硬件加速（SwiftShader）下的正常耗时 | 进度条会显示已用秒数；想更快就 `?delegate=CPU` 或修好显卡加速 |
| `MODEL_LOAD_FAILED` + wasm 404 | CDN 不可达或版本不对 | 检查 `inference.wasmRoot` 版本与 importmap 里的 `@mediapipe/tasks-vision` 版本一致（本工程均为 0.10.14） |
| `RuntimeError: Aborted()` | wasm 与 JS 版本不匹配 | 三者版本必须一致：importmap 的 tasks-vision、`wasmRoot`、模型 API |
| 加载极慢（>30s） | 无 GPU 加速（虚拟机 / 无头浏览器 / 远程桌面） | 正常现象，会回退 CPU；生产机器请用带硬件加速的浏览器 |
| 模型加载成功但永远检测不到手 | 模型文件损坏（下载不完整） | 校验大小应为 7.5MB 左右；重新下载 |

---

## D. WebGL / 渲染

| 现象 | 原因 | 处置 |
| --- | --- | --- |
| 错误卡「WebGL 不可用」 | 硬件加速被禁 / 驱动黑名单 | `chrome://gpu` 查看；启用 `chrome://settings/system` → 硬件加速；更新显卡驱动 |
| 画面全黑但有 UI | 相机 z 裁剪 / 后期链未初始化 | 控制台看 `__fw.composer` 是否为 null；按 `Q` 切低画质（绕过 composer）验证 |
| 一片白 / 中心过曝 | bloom 过强 | 见 docs/tuning.md §5 的三个参数 |
| 粒子是方块 | 着色器未生效（材质降级） | 检查 `shaders.js` 是否被正确 import；看 Console 有无 GLSL 编译错误 |
| 拖影残留不消失 | AfterimagePass 的 `damp` 过高 | `quality.high.afterimageDamp` 0.62 → 0.5；或低画质（关闭该 pass） |
| 窗口缩放后画面拉伸 | 未处理 resize | 本工程已监听 `resize`；若自行改造，务必同步 `composer.setSize()` |
| 高 DPI 屏上糊 | 像素比被限制 | `quality.high.pixelRatioCap` 2 → 3（代价是性能） |

---

## E. 手势识别

| 现象 | 原因 | 处置 |
| --- | --- | --- |
| 一直 `unknown` | 光线暗 / 手太远 / 背景干扰 | 开灯（500 lux 以上）；靠近到手掌占画面 1/5；`minDetectionScore` 0.55 → 0.45 |
| 识别到手势但从不放烟花 | ① 推理帧率过低，260ms 窗口凑不满 6 帧（旧版的典型坑） ② 置信度不够 ③ 投票被稀释 | 已改为帧率自适应：低帧率自动降为「按住 200ms」。仍不触发就看 HUD 提示行（会显示"置信度偏低 / 正在确认 / 手势不太稳定"）与 `__fw.stateMachine.snapshot().blocked` |
| 疯狂误触发 | 门槛过低 / 背景有手掌状物体 | 提高 `voteRatio` 到 0.82；检查背景（深色纯色墙最佳） |
| 比心被判成握拳 | 捏合距离不够紧 | `heart.pinchMax` 0.40→0.46，或 `priorityMargin` 0.12→0.16 |
| 握拳被判成比心 | 拇指没收进去 | 收紧 `heart.pinchMax` 到 0.30；`priorityMargin` 降到 0.06 |
| 比心被判成张开手 | 有一两根手指是弯的，但四指平均值仍高 | 先看 HUD 调试面板的 `perFingerMin` 是否 ≤ 0.5，再调 `open_palm.perFingerMin`（0.45→0.55）与 `pinchGuardMax` |
| 比心判不出来（显示"未知手势"） | 拇指贴在食指侧面而非指尖相触 | 已内置"拇指尖→食指中段"指标；若仍不够，把 `heart.pinchMax` 升到 0.46 |
| 数字 6 判不出来 | 拇指没往外张 / 其余三指没收回 | 提醒拇指与小指同时翘起、中间三指贴掌心；`numbers.thumbMin` 0.5→0.42 |
| 数字 3 被认成 2 或 4 | 无名指或中指半弯，落在门限中间地带 | 收紧 `numbers.countLow/countHigh` 的间距（0.45 / 0.62） |
| 张开手判不出来 | 五指并拢 | `open_palm.minSpread` 0.62→0.5 |
| 只有右手能识别 | 镜像坐标导致 handedness 反转 | 模型输出的是**镜像后**的左右手标签，与真实手相反；本工程只用主导手，不影响功能 |
| 手一移动就丢 | 平滑过强 + 窗口空档 | `maxGapMs` 220→300；`smoothing.palm.minCutoff` 1.1→1.5 |
| 双手时乱跳 | 主导手切换 | 正常设计（取 palmSize×score 更大者）；`multiHand` 时置信度已降权 |
| 手移到边缘就失效 | 裁切惩罚 | 属预期行为（防误判）；可把 `clipPenalty` 0.75→0.85 放宽 |

---

## F. 状态机

| 现象 | 原因 | 处置 |
| --- | --- | --- |
| 握拳后停不下来（一直 STOPPED） | 恢复门槛高 | `stop.recoverFrames` 12→8；`stop.handLostMs` 2500→1500 |
| 握拳后立刻被恢复 | 恢复门槛低 | `recoverFrames` 12→16；`recoverWindowMs` 900→700 |
| 冷却期间还在触发 | 换了手势（不同冷却表） | 属设计行为；如需全局冷却，在 `_confirm` 里加 `if (this._anyCooldownActive())` |
| 按住不放反复炸 | armed 未重置 | 检查 `_pushSample` 里的 `armed` 复位逻辑是否被改动 |
| 自动烟花不出现 | 未真正"无手"（背景被误检） | 控制台看 `snapshot().hasHand`；若恒为 true，提高 `minDetectionScore` |
| 自动烟花在有手时也炸 | AUTO_FIRE 退出条件失效 | `update()` 里 `hasHand` 分支必须先退出 AUTO_FIRE（已在实现中保证） |

---

## G. 性能

| 现象 | 处置顺序 |
| --- | --- |
| 整体卡顿 | ① 按 `Q` 切低画质 → ② 降 `pixelRatioCap` → ③ 降 `inference.maxFps` 到 15 → ④ `numHands` 改 1 |
| 只在爆炸瞬间卡 | ① 降 `poolSize.high` → ② 关 trails → ③ 降各形态 `count` |
| 推理耗时高（>50ms） | ① 分辨率降到 640×480 → ② `delegate: 'CPU'`（某些集显 GPU 反而更慢）→ ③ 降 `maxFps` |
| 渲染 FPS 高但手势响应慢 | 推理帧率被 `maxFps` 限制；提高它，或降分辨率换取更快推理 |
| 长时间运行后越来越卡 | 粒子泄漏 → 控制台 `__fw.fireworks.getStats()` 看 `alive` 是否回落；正常应在停止触发后归零 |
| 内存持续增长 | 用 DevTools Memory 拍两次堆快照对比；重点看 `Float32Array` 数量是否 >1（应恒为 1 组） |

---

## H. 交互

| 现象 | 处置 |
| --- | --- |
| 鼠标点击没反应 | 检查是否点在 canvas 上（HUD/控制栏会拦截事件，这是设计） |
| 快捷键无效 | 焦点在输入框里；或调试面板的滑杆获得了焦点（按 `Esc` 退出） |
| 全屏后关键点错位 | 全屏时 canvas 尺寸变化，`resize` 监听已处理；若自行改过渲染尺寸需同步 |
| 移动端没有摄像头 | iOS 需 https；Android Chrome 可用 http://localhost 调试 |
| 移动端画面上下颠倒 | 前置摄像头方向问题，`facingMode: 'user'` + CSS `transform: scaleX(-1)` 已处理；个别机型需换 `'environment'` |

---

## I. 部署 / 离线

| 需求 | 做法 |
| --- | --- |
| 完全离线 | 下载 three.module.js + examples/jsm 全量 + tasks-vision wasm 到 `vendor/`，改 importmap 与 `wasmRoot`；模型放 `models/` |
| 内网部署 | 同上；注意 `.task` 文件的 MIME 必须是 `application/octet-stream` 或 `application/wasm` 之外均可（fetch 不校验 MIME） |
| 多机演示 | 用同一台机器跑 `python3 -m http.server`，其他机器访问 `http://<内网IP>:8000`——但**摄像头会被判为非安全上下文**，需 https 或 Chrome flag 白名单 |
| 打包成桌面应用 | Electron：`webPreferences: { media: true }`，并在主进程 `session.setPermissionRequestHandler` 放行 camera |

---

## J. 仍然无法解决时

收集以下信息再排查：

```js
// 一键采集环境信息
JSON.stringify({
  ua: navigator.userAgent,
  webgl: (() => { const c=document.createElement('canvas'); const g=c.getContext('webgl2')||c.getContext('webgl');
    return g ? g.getParameter(g.VERSION)+' / '+g.getParameter(g.RENDERER) : 'none'; })(),
  secure: window.isSecureContext,
  devices: (await navigator.mediaDevices.enumerateDevices()).filter(d=>d.kind==='videoinput').length,
  app: window.__fw?.diagnose?.(),
}, null, 2)
```
