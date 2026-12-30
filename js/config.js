/**
 * config.js — 全系统唯一配置源（Single Source of Truth）
 *
 * 设计约定：
 * 1. 任何模块都不得内联魔法数字，阈值一律从这里读取；
 * 2. 运行时可被调试面板直接修改（对象引用共享），模块在下一帧即生效；
 * 3. 新增手势：在 gestures 下加一段阈值 + 在 detector 中加一个评分函数即可。
 */

export const CONFIG = {
  /* ============================ 摄像头 / 推理 ============================ */
  camera: {
    // ideal：请求值；实际值以设备返回为准（集成显卡笔记本常被降级到 640x480）
    width: 1280,
    height: 720,
    frameRate: 30,
    facingMode: 'user',
    deviceId: '',            // 空 = 使用默认摄像头，可在 UI 中切换
    mirrored: true,          // 镜像显示（自拍视角），影响关键点与烟花位置
  },

  inference: {
    maxFps: 30,              // 推理帧率上限，独立于渲染帧率
    minFps: 12,              // 低于该值触发自动降级（降低分辨率）
    timeoutMs: 2000,         // 单帧推理超时（超过则本帧丢弃并计数）
    // 硬超时只防"挂死"，不做性能淘汰：慢机器上模型初始化可能需要 30~60s，
    // 提前掐断反而会永远等不到结果（旧版 25s 强制切 CPU 的坑）。
    hardLoadTimeoutMs: 120000,
    allowRemoteFallback: true, // 本地模型彻底失败时，是否尝试 CDN 上的模型
    // 模型：优先本地 models/，失败自动回落 CDN
    modelLocal: './models/hand_landmarker.task',
    modelRemote:
      'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task',
    wasmRoot: 'https://fastly.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm',
    delegate: 'GPU',         // GPU 失败自动回退 CPU
    numHands: 2,
    minHandDetectionConfidence: 0.55,
    minHandPresenceConfidence: 0.55,
    minTrackingConfidence: 0.5,
  },

  /* ============================ 平滑 ============================ */
  smoothing: {
    // One Euro Filter：低频（静止）强平滑，高频（快速移动）低延迟
    landmark: { minCutoff: 2.2, beta: 0.05, dCutoff: 1.0 },
    palm: { minCutoff: 1.1, beta: 0.012, dCutoff: 1.0 }, // 烟花出生点更稳
    palmDeadZone: 0.004,     // 归一化坐标死区，抑制微抖
  },

  /* ============================ 手势几何阈值 ============================ */
  // 所有长度都用 palmSize（腕点→中指根 + 食指根→小指根 的均值）归一化，
  // 因此与手掌远近、分辨率无关。
  gestures: {
    // 手掌尺度与遮挡容错
    minPalmSize: 0.06,        // 归一化高度占比，小于此值认为手太远 / 不可信
    minDetectionScore: 0.55,  // MediaPipe 置信度下限
    clipMargin: 0.02,         // 关键点距画面边缘小于该值视为被裁切
    clipPenalty: 0.75,        // 被裁切时置信度乘子
    lowConfidenceFloor: 0.45, // 低于此值直接降级为 unknown

    // 手指伸展：屈曲角（相邻指骨段转折角，0°=伸直）+ 指尖到腕点距离
    straighten: {
      straightDeg: 26,        // <= 该屈曲角视为完全伸直
      curledDeg: 92,          // >= 该屈曲角视为完全弯曲
      tipNear: 0.9,           // 指尖到腕点距离 / palmSize 的下限
      tipFar: 1.55,           // 达到该比例视为完全伸展
      thumbStraightDeg: 30,
      thumbCurledDeg: 85,
      thumbNear: 0.85,
      thumbFar: 1.55,
    },

    open_palm: {
      minExtension: 0.55,     // 四指平均伸展度
      perFingerMin: 0.45,     // 每根手指都要伸展：比心里食指是弯的，只看平均值会被三根伸直的指头拉高
      minSpread: 0.62,        // 指尖两两平均距离 / palmSize（五指张开约 0.8）
      minThumb: 0.5,
      pinchGuardMin: 0.38,    // 拇指与食指距离小于此值 → 明确不是张开手（捏合中的手）
      pinchGuardMax: 0.78,
      threshold: 0.62,
    },

    fist: {
      maxExtension: 0.3,      // 四指平均伸展度上限
      maxThumbExtension: 0.62,
      threshold: 0.6,
    },


    // 双手比心（帧级手势）：两只手各比「半个心」，四个指尖（两拇指尖 + 两食指尖）
    // 合拢成心形。单只手比心不再触发，必须在同一帧里出现两只符合手型的手。
    heart: {
      gapMax: 3.4,            // 两手掌心距离上限（× 平均 palmSize）
      boxWidth: 2.0,          // 四个指尖包围盒的宽度上限
      boxHeight: 4.0,         // 高度上限（比心时两手加起来接近一个半手掌高）
      tipMax: 0.6,            // 至少一对指尖要真正贴上（× palmSize）
      thumbMin: 0.34,         // 每只手的拇指要张开
      othersMax: 0.5,         // 中间三指平均伸展度上限（必须收起来）
      indexFlexMin: 10,       // 食指略微拱起，与「双手各比 1」区分
      indexFlexMax: 118,
      threshold: 0.35,
    },

    // 数字手势：数比出几根手指（1~5）。比四个具名手势更容易稳定触发
    numbers: {
      countLow: 0.42,        // 伸展度低于此视为"收起来"
      countHigh: 0.66,       // 高于此视为"伸直"（中间地带降低置信度，宁可不触发）
      thumbMin: 0.5,         // 拇指伸展门限：伸开算 5，收进掌心算 4，伸开 + 只翘小指算 6
      indexFlexMax: 42,      // 食指屈曲角上限：比心 / OK 的食指是弯的，靠这项挡掉
      threshold: 0.62,
    },

    // 双手同时出现时：取手掌更大 / 置信度更高的一只作为主导手
    preferLargerHand: true,

    // 分值接近时的优先级：heart 是帧级（双手）判定，一旦达标直接生效；
    // 其余按"越具体越靠前"排序，避免数字与张开手、握拳互相抢。
    priority: ['heart', 'num_1', 'num_2', 'num_3', 'num_4', 'num_5', 'num_6', 'open_palm', 'fist'],
    priorityMargin: 0.12,
  },

  /* ============================ 状态机 ============================ */
  stateMachine: {
    confirm: {
      windowMs: 260,          // 滑动时间窗口
      minFrames: 6,           // 窗口内最少有效帧
      voteRatio: 0.72,        // 加权投票占比阈值
      maxGapMs: 220,          // 超过该间隔无帧则清空窗口（手部丢失）
      enterMinConfidence: 0.58,
    },
    // 每种手势独立冷却（ms）：同一手势冷却内不会重复触发
    cooldown: {
      heart: 1600,          // 双手比心：两只手都要合拢，冷却略长

      open_palm: 2600,
      fist: 900,
      num_1: 700,
      num_2: 800,
      num_3: 900,
      num_4: 1100,
      num_5: 2600,
      num_6: 1500,
      burst: 700,             // 鼠标兜底
    },
    stop: {
      enterFrames: 4,         // 握拳确认后进入 STOPPED 的额外稳定帧
      recoverFrames: 12,      // STOPPED 下其他手势连续保持帧数
      recoverWindowMs: 900,   // 或连续保持该时长
      handLostMs: 2500,       // 手离开画面多久后自动解除 STOPPED
    },
    autoFire: {
      idleMs: 5000,           // 无手多久进入自动模式
      intervalMs: [1600, 3200], // 两次自动烟花间隔范围
      positionJitter: 0.28,   // 归一化位置抖动半径
      radiusScale: [0.85, 1.25],
    },
    degrade: {
      lowConfidenceFrames: 8, // 连续低置信度帧数 → 清空候选
      maxMissedFrames: 30,    // 超过视为手已离开
    },
  },

  /* ============================ 烟花粒子 ============================ */
  fireworks: {
    poolSize: { high: 26000, low: 9000 },
    hardCap: 40000,           // 硬上限保护
    gravity: 2.4,             // 世界单位/s²（场景高约 10 单位）
    drag: 0.62,               // 空气阻力系数（指数衰减）
    maxParticlesPerBurst: { high: 520, low: 220 },

    heart: {
      count: { high: 520, low: 210 },
      radius: 2.3,
      expandSpeed: 2.2,
      life: [2.6, 3.6],
      gravityScale: 0.22,     // 重力削弱，保持轮廓
      dragScale: 2.4,         // 阻力加大，快速定形
      size: [1.8, 3.2],
      theme: 'heart',
      jitter: 0.05,           // 曲线抖动比例，过大轮廓模糊
      fillRatio: 0.25,        // 填充内部粒子占比
    },

    ring: {
      count: { high: 340, low: 150 },
      radius: 1.3,
      speed: 4.2,
      life: [1.6, 2.4],
      gravityScale: 0.35,
      dragScale: 1.0,
      size: [1.5, 2.8],
      theme: 'cool',
      thickness: 0.06,        // 环带厚度（相对半径）
      zSpread: 0.25,
    },

    burst: {
      count: { high: 300, low: 130 },
      radius: 1.3,
      speed: 5.6,
      life: [1.3, 2.2],
      gravityScale: 1.0,
      dragScale: 1.0,
      size: [1.4, 2.6],
      theme: 'warm',
      speedJitter: 0.35,
    },

    multi: {
      clusters: { high: 5, low: 3 },
      spread: 0.52,           // 相对手掌张开的空间扩散（×5 世界单位）
      delayStep: 150,         // ms，簇间错时，形成层次
      radiusScale: 0.5,
    },

    flash: {
      enabled: true,
      life: 0.18,
      size: 16,
      color: '#ffffff',
    },

    trails: {
      enabled: true,
      interval: 0.055,        // 每颗粒子产生拖尾的间隔（s）
      life: 0.34,
      sizeScale: 0.5,
      alphaScale: 0.55,
      budgetPerFrame: 220,    // 每帧最多新增拖尾粒子，防止池被拖尾吃光
    },

    // 颜色主题（线性插值到粒子）
    themes: {
      warm: ['#ffd166', '#ff8f3f', '#ff4d6d', '#fff3c4'],
      cool: ['#7afcff', '#4f8cff', '#b18cff', '#d9fbff'],
      heart: ['#ff5fa2', '#ff9ecd', '#ffd6e8', '#ff2d6f'],
      rainbow: ['#ff004d', '#ff9f1c', '#ffe74c', '#38f9a5', '#2ec4ff', '#9b5de5'],
      mono: ['#ffffff', '#dfe9ff', '#b8c6ff'],
    },

    // 粒子生存期内的全局透明度与闪烁
    opacity: 0.68,
    flicker: 0.18,
  },

  /* ============================ 画质 ============================ */
  quality: {
    mode: 'auto',             // 'high' | 'low' | 'auto'
    high: {
      pixelRatioCap: 2,
      bloom: true,
      bloomStrength: 0.55,
      bloomRadius: 0.6,
      bloomThreshold: 0.32,
      afterimage: true,
      afterimageDamp: 0.62,
      trails: true,
      pointScale: 1.0,
      shadow: false,
    },
    low: {
      pixelRatioCap: 1,
      bloom: false,
      afterimage: false,
      trails: false,
      pointScale: 0.85,
      shadow: false,
    },
    // 自适应降级：连续超时则降画质 / 降分辨率
    adaptive: {
      enabled: true,
      frameBudgetMs: 26,      // 单帧预算（约 38fps 下限）
      windowFrames: 90,
      degradeThreshold: 0.55, // 超预算帧占比超过此值则降级
      minPixelRatio: 0.75,
    },
  },

  /* ============================ 渲染 ============================ */
  render: {
    fov: 45,
    cameraZ: 12,
    background: '#05060d',
    starCount: 260,
    pointSizeScale: 34,
    maxPointSize: 120,
  },

  /* ============================ UI ============================ */
  ui: {
    showHud: true,
    showDebug: false,
    showLandmarks: true,
    hudHz: 8,                 // HUD 刷新频率，避免每帧写 DOM
    haptic: true,             // 移动端轻震动反馈
    toastMs: 3200,
    gestureLabels: {
      num_1: { name: '1 · 单发', icon: '1', hint: '竖一根食指，放一朵' },
      num_2: { name: '2 · 双响', icon: '2', hint: '食指 + 中指，左右双响' },
      num_3: { name: '3 · 三连', icon: '3', hint: '三指，三簇连放' },
      num_4: { name: '4 · 环爆', icon: '4', hint: '四指，拇指收进掌心，环形扩散' },
      num_5: { name: '5 · 满天花', icon: '5', hint: '五指全开，环形 + 多簇齐放' },
      num_6: { name: '6 · 六六大顺', icon: '6', hint: '拇指 + 小指，六簇错时齐放' },
      heart: { name: '双手比心', icon: '♥', hint: '两只手各比半个心，指尖相对合拢' },
      open_palm: { name: '张开五指', icon: '✋', hint: '五指张开，触发多簇烟花' },
      fist: { name: '握拳', icon: '✊', hint: '握拳进入停止模式' },
      unknown: { name: '待识别', icon: '·', hint: '把手放进画面中央' },
    },
  },

  /* ============================ 调试 ============================ */
  debug: {
    enabled: true,
    logEvents: true,          // 事件总线日志
    drawLandmarks: true,
    mock: null,               // ?mock=1 时由 main 注入合成手数据
    statsIntervalMs: 500,
  },
};

/** 画质参数访问器：统一取 high / low 两套值 */
export function qualityProfile() {
  const mode = CONFIG.quality.mode === 'low' ? 'low' : 'high';
  return CONFIG.quality[mode];
}
