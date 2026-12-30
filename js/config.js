/* ==========================================================================
 *  config.js  —  全局配置（所有可调参数都集中在这里）
 *  改完保存、刷新浏览器即可生效，无需构建。
 * ========================================================================== */

/** 简易移动端判定：用于降低像素比 / 粒子数 / 关闭抗锯齿 */
const UA = navigator.userAgent || '';
export const IS_MOBILE = /Android|iPhone|iPad|iPod|Mobile|HarmonyOS|OpenHarmony/i.test(UA);

/** 视觉调色板（每种手势一套配色，每个烟花随机取一个） */
export const PALETTE = {
  heart: ['#ff2d6f', '#ff6ba8', '#ff9ecb', '#ffd166', '#ff3860'],
  ok: ['#38e1ff', '#5b8cff', '#7c5cff', '#b6ffe0', '#00d0ff'],
  open: ['#ffd166', '#ff8a3d', '#8ef0ff', '#ff5fa2', '#a8ff60'],
  trail: ['#ffe9b0', '#ffd08a', '#bfe8ff'],
};

export const CFG = {
  /* ------------------------------------------------------------------ *
   * 1. 渲染
   * ------------------------------------------------------------------ */
  render: {
    pixelRatioMax: IS_MOBILE ? 1.6 : 2, // 高分屏上限，移动端刻意压低
    antialias: !IS_MOBILE,              // 移动端关抗锯齿换帧率
    fov: 55,                            // 透视相机 FOV
    cameraZ: 18,                        // 相机在 +z 轴上的距离
    near: 0.1,
    far: 200,
    starCount: IS_MOBILE ? 140 : 420,   // 背景星点数量
  },

  /* ------------------------------------------------------------------ *
   * 2. 粒子系统（GPU 解析式运动 + 固定槽位对象池）
   * ------------------------------------------------------------------ */
  particle: {
    maxCount: IS_MOBILE ? 1600 : 3600,  // 对象池容量 = 粒子硬上限
    countScale: IS_MOBILE ? 0.55 : 1.0, // 移动端单次发射数量系数（省 GPU 填充率）
    drag: 1.75,                          // 线性空气阻力系数 k（越大越"顿"）
    gravity: -1.7,                       // 重力加速度（世界单位/秒²，负值向下）
    sizeRange: [0.22, 0.40],             // 粒子世界尺寸（越大越亮、越占屏）
    sizeShrink: 0.45,                    // 生命末期尺寸收缩到的比例
    pixelClamp: [2.0, 64.0],             // gl_PointSize 像素钳制
    life: [1.5, 2.2],                    // 单粒子寿命区间（秒）
    glowLayer: !IS_MOBILE,               // 辉光层（第二遍绘制，移动端默认关）
    glowSize: 2.8,                       // 辉光层光斑放大倍数
    glowAlpha: 0.16,                     // 辉光层亮度系数
    twinkle: 26.0,                       // 闪烁频率
    alphaGamma: 1.35,                    // 透明度衰减曲线指数（越大消失越快）
  },

  /* ------------------------------------------------------------------ *
   * 3. 烟花形态与发射节奏
   *    speed = 初速度（未受阻力衰减），实际视觉半径 ≈ speed * 0.42
   * ------------------------------------------------------------------ */
  emit: {
    heart: { count: 420, speed: 9.0, interval: 300, zSpread: 0.10 },
    ok: { count: 380, speed: 9.2, interval: 330, zSpread: 0.35 },
    open: { count: 780, speed: 12.0, interval: 620, zSpread: 0.55 },
    trail: { count: 3, interval: 45, speed: 0.55, life: 0.55 },
  },

  /* ------------------------------------------------------------------ *
   * 4. 手势判定
   * ------------------------------------------------------------------ */
  gesture: {
    debounceFrames: 5,      // 连续 N 帧一致才切换（30fps 下约 165ms）
    graceMs: 420,           // 手消失后沿用上一手势的时间
    switchCooldownMs: 150,  // 切换手势后的静默期（防止同一次动作触发两种烟花）
    smooth: 0.45,           // 特征指数平滑系数（0=不平滑，1=完全跟随新值）
    minHandScore: 0.5,      // MediaPipe 手部置信度下限
    minScore: { heart: 2.4, ok: 2.5, open: 2.5, fist: 2.4 },
    // 优先级：握拳 > 比心 > OK > 张开（先命中先返回，保证一次只出一种烟花）
    priority: ['fist', 'heart', 'ok', 'open'],
    thresholds: {
      touchRatio: 0.40,     // 拇指尖-食指尖距离 / 手掌尺寸，小于此值视为"相抵"
      loopArea: 0.035,      // 拇指-食指闭合环面积 / 手掌尺寸²，越大越像 OK
      indexStraight: 140,   // 食指 PIP 夹角（度），大于此值认为食指接近伸直
      thumbReach: 0.62,     // 拇指尖到食指根距离 / 手掌尺寸，小于此值视为"拇指收起"
      extOpen: 0.62,        // 四指最小伸展度，超过视为张开手
      extFist: 0.42,        // 四指最大伸展度，低于视为握拳
    },
  },

  /* ------------------------------------------------------------------ *
   * 5. MediaPipe 资源（版本、CDN、模型地址）
   * ------------------------------------------------------------------ */
  mediapipe: {
    // wasm 目录必须与 vision_bundle.mjs 的版本严格一致
    wasmPath: 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm',
    // 模型依次尝试，任一成功即停止：
    // 1) 本地副本（项目自带；删掉后会自动回落到 2，也可用 tools/download-model.sh 重新下载）
    // 2) Google 官方模型库（响应头 access-control-allow-origin: *）
    modelUrls: [
      './models/hand_landmarker.task', // 随项目提供的本地副本（离线可用、启动最快）
      'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task',
    ],
    detectIntervalMs: IS_MOBILE ? 45 : 33, // 手势识别节流（移动端约 22fps）
    numHands: 1,
    camera: { width: 640, height: 480 },   // 摄像头请求分辨率（够用且省 CPU）
  },

  /* ------------------------------------------------------------------ *
   * 6. 性能守卫
   * ------------------------------------------------------------------ */
  perf: {
    sampleMs: 1000,       // FPS 采样窗口
    lowFps: 40,           // 低于该值开始累积告警
    lowFpsTimes: 3,       // 连续 3 次采样都低 → 自动降级
    qualitySteps: [1.0, 0.72, 0.5, 0.35], // 粒子数量系数
    minPixelRatio: 1.0,
  },
};
