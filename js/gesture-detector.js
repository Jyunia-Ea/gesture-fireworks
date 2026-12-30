/**
 * gesture-detector.js — 手部几何特征 → 手势语义（纯函数，零副作用）
 *
 * 设计要点：
 * 1. 不靠"某根手指是否伸直"的朴素判断，而是综合：
 *    - 关节屈曲角 flexion（相邻指骨段的方向夹角），对旋转 / 缩放 / 透视天然不变；
 *    - 指尖到腕点的相对距离（辅助，防止屈曲角在遮挡时失真）；
 *    - 指尖张开度 spread（指尖两两平均距离）；
 *    - 捏合距离 pinch 与"圆孔"直径 pinchHole。
 * 2. 所有长度以 palmSize 归一化，手掌远近不影响判定。
 * 3. 输出每个手势的置信度 + 全部几何指标，便于 HUD 与现场调参。
 * 4. 本文件零运行时依赖（只 import 纯数学），可直接在 Node 中做离线回放测试。
 */

import { clamp, smoothstep, dist3, angleBetween, pick } from './core/math.js';

/**
 * 帧级手势：需要两只手同时参与，无法在单只手上评分。
 * heart（双手比心）由 `detectHandFrame` 在配对上计算，单手评分里恒为 0。
 */
export const FRAME_GESTURES = ['heart'];

export const GESTURES = ['heart', 'open_palm', 'fist'];

/** 数字手势：比出 1~6。比抽象手势更不容易误判，作为主要交互通道 */
export const NUMBER_GESTURES = ['num_1', 'num_2', 'num_3', 'num_4', 'num_5', 'num_6'];

/** 参与仲裁的全部手势（数字优先） */
export const ALL_GESTURES = [...NUMBER_GESTURES, ...GESTURES];

/**
 * 同义手势：几何上是同一个手型，只是叫法不同。
 * 五种手指全开既可能是「张开五指」也可能是数字 5，两者分数必然相同；
 * 计算"与次优的区分度"时必须互相当自己，否则区分度恒为 0、置信度被无谓压低。
 */
export const GESTURE_ALIASES = [['num_5', 'open_palm']];

export const FINGER_CHAINS = {
  thumb: [1, 2, 3, 4],
  index: [5, 6, 7, 8],
  middle: [9, 10, 11, 12],
  ring: [13, 14, 15, 16],
  pinky: [17, 18, 19, 20],
};

/** 归一化坐标 → 等尺度空间（消除画面宽高比导致的 x 方向拉伸） */
export function toMetricSpace(landmarks, aspect = 16 / 9) {
  const out = new Float64Array(landmarks.length * 3);
  for (let i = 0; i < landmarks.length; i++) {
    const p = landmarks[i];
    out[i * 3] = (p.x ?? 0) * aspect;
    out[i * 3 + 1] = p.y ?? 0;
    out[i * 3 + 2] = (p.z ?? 0) * aspect;
  }
  return out;
}

const dist = (m, a, b) =>
  dist3(m[a * 3], m[a * 3 + 1], m[a * 3 + 2], m[b * 3], m[b * 3 + 1], m[b * 3 + 2]);

/** 三点构成的转折角（度）：0 = 完全伸直，180 = 完全折回 */
function turnAngle(m, a, b, c) {
  const v1 = [m[b * 3] - m[a * 3], m[b * 3 + 1] - m[a * 3 + 1], m[b * 3 + 2] - m[a * 3 + 2]];
  const v2 = [m[c * 3] - m[b * 3], m[c * 3 + 1] - m[b * 3 + 1], m[c * 3 + 2] - m[b * 3 + 2]];
  return angleBetween(v1, v2);
}

/**
 * 计算一只手的全部几何指标。
 * @param {Array<{x:number,y:number,z:number}>} landmarks 21 点（显示坐标系，已镜像）
 * @param {number} aspect 画面宽高比
 * @param {object} gConf CONFIG.gestures
 */
export function computeHandMetrics(landmarks, aspect, gConf) {
  const m = toMetricSpace(landmarks, aspect);

  const palmSize = Math.max(0.02, 0.5 * (dist(m, 0, 9) + dist(m, 5, 17)));

  // 手掌中心：按解剖权重加权，比简单平均更稳定
  const weights = [[0, 0.18], [5, 0.2], [9, 0.26], [13, 0.2], [17, 0.16]];
  let cx = 0, cy = 0, cz = 0;
  for (const [idx, w] of weights) {
    cx += m[idx * 3] * w;
    cy += m[idx * 3 + 1] * w;
    cz += m[idx * 3 + 2] * w;
  }

  const fingers = {};
  // 手掌主轴：腕点 → 中指根。用于判断 MCP 关节是否已经屈曲（指尖朝掌心）
  const axis = [
    m[9 * 3] - m[0 * 3],
    m[9 * 3 + 1] - m[0 * 3 + 1],
    m[9 * 3 + 2] - m[0 * 3 + 2],
  ];

  for (const [name, chain] of Object.entries(FINGER_CHAINS)) {
    const [a, b, c, t] = chain;
    const seg1 = dist(m, a, b);
    const seg2 = dist(m, b, c);
    const seg3 = dist(m, c, t);
    const chainLen = seg1 + seg2 + seg3;
    const chord = dist(m, a, t);
    const straightness = chainLen > 1e-6 ? chord / chainLen : 0;

    const flexionDeg = turnAngle(m, a, b, t);      // PIP/DIP 转折角（主指标）
    const jointAngleDeg = 180 - flexionDeg;        // 关节内角（调试用）
    const tipFromPalm = dist3(m[t * 3], m[t * 3 + 1], m[t * 3 + 2], cx, cy, cz) / palmSize;
    const tipFromWrist = dist(m, 0, t) / palmSize;

    // MCP 屈曲：近节指骨与手掌主轴的夹角（拇指不适用）
    let mcpFlexDeg = 0;
    if (name !== 'thumb') {
      const prox = [m[b * 3] - m[a * 3], m[b * 3 + 1] - m[a * 3 + 1], m[b * 3 + 2] - m[a * 3 + 2]];
      mcpFlexDeg = Math.max(0, angleBetween(axis, prox) - (gConf.straighten.mcpAllowanceDeg ?? 16));
    }

    // 综合屈曲：PIP 弯曲 或 MCP 弯曲都算"收拢"
    const flexTotal = Math.max(flexionDeg, mcpFlexDeg * 0.95);

    fingers[name] = {
      indices: chain,
      tip: t,
      straightness,
      flexionDeg,
      flexTotal,
      mcpFlexDeg,
      jointAngleDeg,
      tipFromPalm,
      tipFromWrist,
      extension: 0, // 稍后填充
    };
  }

  // ---- 伸展度：屈曲角为主，指尖离腕距离为辅 ----
  const s = gConf.straighten;
  for (const name of ['index', 'middle', 'ring', 'pinky']) {
    const f = fingers[name];
    const byFlexion = 1 - smoothstep(s.straightDeg, s.curledDeg, f.flexTotal);
    const byReach = smoothstep(s.tipNear, s.tipFar, f.tipFromWrist);
    f.extension = clamp(0.72 * byFlexion + 0.28 * byReach, 0, 1);
  }
  {
    const f = fingers.thumb;
    const byFlexion = 1 - smoothstep(s.thumbStraightDeg ?? s.straightDeg, s.thumbCurledDeg ?? s.curledDeg, f.flexionDeg);
    const byReach = smoothstep(s.thumbNear ?? 0.85, s.thumbFar ?? 1.5, f.tipFromWrist);
    f.extension = clamp(0.7 * byFlexion + 0.3 * byReach, 0, 1);
  }

  // ---- 张开度：指尖两两平均距离 / 手掌尺度 ----
  const tips = [8, 12, 16, 20];
  let sumPair = 0, pairs = 0;
  for (let i = 0; i < tips.length; i++) {
    for (let j = i + 1; j < tips.length; j++) {
      sumPair += dist(m, tips[i], tips[j]);
      pairs++;
    }
  }
  const spread = sumPair / pairs / palmSize;

  // ---- 捏合 ----
  const pinch = dist(m, 4, 8) / palmSize;        // 拇指尖 ↔ 食指尖（比心 / 数字 6 的捏合判定）
  const pinchHole = dist(m, 3, 7) / palmSize;    // 拇指 IP ↔ 食指 DIP（"圆孔"直径）
  // 拇指尖 ↔ 食指中段（PIP/DIP）。诊断用：真人做捏合类手型时拇指常贴在食指侧面，
  // 只测指尖距离会低估贴合程度（现在没有手势直接依赖它，保留给 HUD/调试）。
  const pinchMid = Math.min(dist(m, 4, 6), dist(m, 4, 7)) / palmSize;

  // 手部包围盒（归一化坐标），用于 HUD / 位置映射
  let minX = 1, minY = 1, maxX = 0, maxY = 0;
  for (const p of landmarks) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }

  // 距画面边缘过近 → 视为被裁切
  const margin = gConf.clipMargin;
  let clippedCount = 0;
  for (const p of landmarks) {
    if (p.x < margin || p.x > 1 - margin || p.y < margin || p.y > 1 - margin) clippedCount++;
  }

  return {
    palmSize,
    palmCenter: { x: cx / aspect, y: cy, z: cz / aspect }, // 还原为归一化坐标
    fingers,
    spread,
    pinch,
    pinchMid,
    pinchHole,
    extension: {
      thumb: fingers.thumb.extension,
      index: fingers.index.extension,
      middle: fingers.middle.extension,
      ring: fingers.ring.extension,
      pinky: fingers.pinky.extension,
    },
    bounds: { minX, minY, maxX, maxY },
    clippedCount,
    clipped: clippedCount >= 3,
    metric: m,
  };
}

/**
 * 数字手势评分：数「比出了几根手指」。
 *
 * 1~5 只数食指 / 中指 / 无名指 / 小指，拇指单独用来区分 4 与 5——
 * 「四指伸直 + 拇指收进去」= 4，「五指全开」= 5。拇指伸展度落在中间地带时
 * 两个分数都不够高，自然回落到 open_palm，避免 4/5 之间抖动。
 *
 * 6 不按数量数：拇指 + 小指翘起、中间三指收起来，是中式「六」的固定手型。
 *
 * 食指屈曲角单独把「比心」挡掉：比心的食指是弯的，
 * 光看「另外三根手指收起来了」会把它误认成 1。
 */
export function scoreNumbers(metrics, gConf) {
  const cfg = gConf.numbers ?? {};
  const lo = cfg.countLow ?? 0.42;
  const hi = cfg.countHigh ?? 0.66;
  const ext = metrics.extension;
  const names = ['index', 'middle', 'ring', 'pinky'];
  const straight = names.map((n) => smoothstep(lo + 0.02, hi, ext[n]));
  const curl = names.map((n) => 1 - smoothstep(lo, hi, ext[n]));
  const thumbStraight = smoothstep((cfg.thumbMin ?? 0.5) * 0.6, cfg.thumbMin ?? 0.5, ext.thumb);
  const thumbCurl = 1 - thumbStraight;
  const flexMax = cfg.indexFlexMax ?? 42;
  const indexStraight = 1 - smoothstep(flexMax, flexMax + 26, metrics.fingers.index.flexionDeg);

  const out = {};
  for (let n = 1; n <= 5; n++) {
    let sc = 1;
    for (let i = 0; i < 4; i++) sc *= n > i ? straight[i] : curl[i];
    if (n === 4) sc *= thumbCurl;
    else if (n === 5) sc *= thumbStraight;
    out[`num_${n}`] = clamp(sc * indexStraight, 0, 1);
  }
  // 6 是唯一"不按数量数"的手势：拇指 + 小指翘起，中间三指收起来（中式「六」）。
  // 因此它不能乘 indexStraight（食指本来就该是弯的）。
  out.num_6 = clamp(straight[3] * curl[0] * curl[1] * curl[2] * thumbStraight, 0, 1);
  return out;
}

/**
 * 单只手的「半心」手型分：拇指张开 + 食指拱起 + 中间三指收起。
 * 单独不为手势，只作为两手配对的必要条件之一。
 */
export function halfHeartScore(metrics, gConf) {
  const cfg = gConf.heart ?? {};
  const ext = metrics.extension;
  const others = (ext.middle + ext.ring + ext.pinky) / 3;
  const thumbMin = cfg.thumbMin ?? 0.34;
  const othersMax = cfg.othersMax ?? 0.5;
  const flexMin = cfg.indexFlexMin ?? 10;
  const flexMax = cfg.indexFlexMax ?? 118;

  const thumb = smoothstep(thumbMin * 0.62, thumbMin, ext.thumb);
  const curled = 1 - smoothstep(othersMax * 0.72, othersMax, others);
  const flex = metrics.fingers.index.flexionDeg;
  const arch = smoothstep(flexMin, flexMin + 26, flex) * (1 - smoothstep(flexMax, flexMax + 30, flex));
  return clamp(thumb * curled * (0.4 + 0.6 * arch), 0, 1);
}

const TIPS_TOUCHING = [[4, 4], [8, 8], [4, 8], [8, 4]];

/**
 * 双手比心评分：两只手各比「半个心」，四个指尖（两手拇指尖 + 食指尖）
 * 相互靠拢、围成一个小盒子，就算心合上了。
 *
 * 只看"两只手离得近"会把「双手各比一根手指并排」误判成比心，所以这里要求：
 * 1. 掌心相距不超过 gapMax 个手掌大小；
 * 2. 四个指尖围成的包围盒足够小（张开的双手会撑得很宽）；
 * 3. 至少有一对指尖真的贴上；
 * 4. 两只手都是"半心"手型（拇指伸开、中间三指收起、食指略拱）。
 */
export function scoreTwoHandHeart(a, b, gConf) {
  const cfg = gConf.heart ?? {};
  const ma = a.metric;
  const mb = b.metric;
  if (!ma || !mb) return 0;

  const avgPalm = Math.max(0.02, (a.palmSize + b.palmSize) / 2);

  // 1. 掌心距离
  const ca = palmCenterOf(ma);
  const cb = palmCenterOf(mb);
  const gap = dist3(ca[0], ca[1], ca[2], cb[0], cb[1], cb[2]) / avgPalm;
  const gapMax = cfg.gapMax ?? 3.4;
  const near = 1 - smoothstep(gapMax * 0.55, gapMax, gap);

  // 2. 四个指尖的包围盒
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  let dMin = Infinity;
  for (const [i, m] of [[4, ma], [8, ma], [4, mb], [8, mb]]) {
    const x = m[i * 3], y = m[i * 3 + 1];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  const bw = (maxX - minX) / avgPalm;
  const bh = (maxY - minY) / avgPalm;
  const boxW = cfg.boxWidth ?? 2.0;
  const boxH = cfg.boxHeight ?? 4.0;
  const compact =
    (1 - smoothstep(boxW * 0.5, boxW, bw)) * (1 - smoothstep(boxH * 0.55, boxH, bh));

  // 3. 最近的一对指尖
  for (const [ia, ib] of TIPS_TOUCHING) {
    const d = dist3(ma[ia * 3], ma[ia * 3 + 1], ma[ia * 3 + 2], mb[ib * 3], mb[ib * 3 + 1], mb[ib * 3 + 2]) / avgPalm;
    if (d < dMin) dMin = d;
  }
  const tipMax = cfg.tipMax ?? 0.6;
  const touch = 1 - smoothstep(tipMax * 0.45, tipMax, dMin);

  // 4. 两只手都得是半心
  const half = Math.sqrt(halfHeartScore(a, gConf) * halfHeartScore(b, gConf));

  return clamp(near * compact * (0.35 + 0.65 * touch) * half, 0, 1);
}

/** 等尺度空间里的手掌中心（与 computeHandMetrics 同权重） */
function palmCenterOf(m) {
  const weights = [[0, 0.18], [5, 0.2], [9, 0.26], [13, 0.2], [17, 0.16]];
  let cx = 0, cy = 0, cz = 0;
  for (const [idx, w] of weights) {
    cx += m[idx * 3] * w;
    cy += m[idx * 3 + 1] * w;
    cz += m[idx * 3 + 2] * w;
  }
  return [cx, cy, cz];
}

/**
 * 手势评分：每个分数由若干"必要条件"相乘得到，任一条件不满足都会拉低分数，
 * 避免单条件（例如只看捏合）导致的误判。
 *
 * 注意：heart（双手比心）需要两只手，单手上恒为 0，见 `scoreTwoHandHeart`。
 * @returns {{heart:number, open_palm:number, fist:number, num_1:number, ..., num_6:number}}
 */
export function scoreGestures(metrics, gConf) {
  const ext = metrics.extension;
  const others = (ext.middle + ext.ring + ext.pinky) / 3;
  const othersCurl = 1 - others;
  const fourExt = (ext.index + ext.middle + ext.ring + ext.pinky) / 4;

  // ---------- 张开五指：每根手指都伸展 + 指尖张开 + 不是捏合 ----------
  const oCfg = gConf.open_palm;
  const oExt = smoothstep(oCfg.minExtension * 0.62, oCfg.minExtension, fourExt);
  // 关键：只看平均值会让「比心」蒙混过关——它的食指是弯的，但另三根伸直，
  // 平均值仍然很高。这里要求最弱的那根手指也伸展。
  const weakest = Math.min(ext.index, ext.middle, ext.ring, ext.pinky);
  const perFingerMin = oCfg.perFingerMin ?? 0.45;
  const oEach = smoothstep(perFingerMin * 0.55, perFingerMin, weakest);
  // 拇指与食指捏在一起时（比心 / 数字 6 的靠近瞬间），一定不是张开手
  const oPinchGuard = smoothstep(oCfg.pinchGuardMin ?? 0.38, oCfg.pinchGuardMax ?? 0.78, metrics.pinch);
  const oThumb = smoothstep(0.28, oCfg.minThumb, ext.thumb);
  const oSpread = smoothstep(oCfg.minSpread * 0.62, oCfg.minSpread, metrics.spread);
  const oScore = oExt * oEach * (0.32 + 0.68 * oSpread) * (0.6 + 0.4 * oThumb) * (0.22 + 0.78 * oPinchGuard);

  // ---------- 握拳：四指弯曲 + 拇指收拢 ----------
  const fCfg = gConf.fist;
  const fCurl = 1 - smoothstep(fCfg.maxExtension * 0.55, fCfg.maxExtension, fourExt);
  const fThumb = 1 - smoothstep(fCfg.maxThumbExtension * 0.85, fCfg.maxThumbExtension, ext.thumb);
  const fScore = fCurl * (0.8 + 0.2 * fThumb);

  return {
    heart: 0, // 双手比心是帧级手势，单手上不给分
    open_palm: clamp(oScore, 0, 1),
    fist: clamp(fScore, 0, 1),
    ...scoreNumbers(metrics, gConf),
  };
}

/**
 * 单只手 → 手势结果
 * @returns {{gesture:string, confidence:number, scores:object, metrics:object, degraded:boolean, reason:string}}
 */
export function detectHand(landmarks, { aspect = 16 / 9, detectionScore = 1, config, mirrored = true } = {}) {
  const gConf = config;
  const metrics = computeHandMetrics(landmarks, aspect, gConf);

  // 手掌过小 → 太远 / 不可信，直接降级
  if (metrics.palmSize < gConf.minPalmSize) {
    return { gesture: 'unknown', confidence: 0, scores: {}, metrics, degraded: true, reason: 'hand-too-far' };
  }

  let quality = clamp(detectionScore, 0, 1);
  if (metrics.clipped) quality *= gConf.clipPenalty;

  const scores = scoreGestures(metrics, gConf);

  // 数字手势的阈值统一取 numbers.threshold
  const thresholdOf = (g) =>
    gConf[g]?.threshold ?? (g.startsWith('num_') ? gConf.numbers?.threshold ?? 0.62 : 0.6);

  let best = 'unknown';
  let bestScore = 0;
  let second = 0;
  for (const g of ALL_GESTURES) {
    const sc = scores[g] ?? 0;
    if (sc > bestScore) {
      second = bestScore;
      bestScore = sc;
      best = g;
    } else if (sc > second) {
      second = sc;
    }
  }

  // 分值接近时按 priority 选择更"具体"的手势（数字与张开手的几何有重叠）
  const priority = gConf.priority ?? GESTURES;
  const margin = gConf.priorityMargin ?? 0;
  let chosen = best;
  for (const g of priority) {
    const sc = scores[g] ?? 0;
    const th = thresholdOf(g);
    if (sc >= th && sc >= bestScore - margin) {
      chosen = g;
      break;
    }
  }
  best = chosen;
  const chosenScore = scores[best] ?? 0;

  const threshold = thresholdOf(best);

  if (chosenScore < threshold) {
    return {
      gesture: 'unknown',
      confidence: chosenScore * quality,
      scores,
      metrics,
      bestGuess: best,
      degraded: true,
      reason: metrics.clipped ? 'hand-clipped' : 'low-score',
    };
  }

  // 置信度 = 分值 × 手部质量，再叠加"与次优手势的区分度"
  // 先剔除与 best 同义的手势，避免"张开五指 / 数字 5"互相压低区分度
  const aliasGroup = (gConf.aliases ?? GESTURE_ALIASES).find((grp) => grp.includes(best)) ?? [];
  let runnerUp = second;
  if (aliasGroup.length) {
    runnerUp = 0;
    for (const g of ALL_GESTURES) {
      if (g === best || aliasGroup.includes(g)) continue;
      const sc = scores[g] ?? 0;
      if (sc > runnerUp) runnerUp = sc;
    }
  }
  const separation = chosenScore > 0 ? clamp((chosenScore - runnerUp) / chosenScore, 0, 1) : 0;
  const confidence = clamp(chosenScore * quality * (0.72 + 0.28 * separation), 0, 1);

  if (confidence < gConf.lowConfidenceFloor) {
    return { gesture: 'unknown', confidence, scores, metrics, bestGuess: best, degraded: true, reason: 'low-confidence' };
  }

  return {
    gesture: best,
    confidence,
    scores,
    metrics,
    degraded: false,
    reason: '',
    mirrored,
  };
}

/**
 * 处理一帧多手数据：选主导手并标记降级。
 * @param {{hands:Array, timestamp:number, aspect:number, mirrored:boolean}} frame
 */
export function detectHandFrame(frame, config) {
  const hands = frame.hands ?? [];
  if (!hands.length) {
    return {
      gesture: 'unknown', confidence: 0, hand: null, hands: [],
      multiHand: false, degraded: true, reason: 'no-hand',
    };
  }

  const results = hands.map((h) => {
    const res = detectHand(h.landmarks, {
      aspect: frame.aspect,
      detectionScore: h.score ?? 1,
      config,
      mirrored: frame.mirrored,
    });
    return { ...res, handedness: h.handedness, handScore: h.score ?? 1, landmarks: h.landmarks };
  });

  const preferLarger = config.preferLargerHand !== false;

  // ---------- 双手比心：帧级判定，优先于任何单手手势 ----------
  if (results.length >= 2) {
    let pair = null;
    for (let i = 0; i < results.length; i++) {
      for (let j = i + 1; j < results.length; j++) {
        const score = scoreTwoHandHeart(results[i].metrics, results[j].metrics, config);
        if (!pair || score > pair.score) pair = { score, a: results[i], b: results[j] };
      }
    }
    const threshold = config.heart?.threshold ?? 0.35;
    if (pair && pair.score >= threshold) {
      const { a, b, score } = pair;
      const quality = clamp((a.handScore + b.handScore) / 2, 0, 1);
      // 双手比心是 6 个条件连乘（距离 × 包围盒 × 贴合 × 两只手的手型），
      // 直接当置信度会被多重乘积压得过低、过不了状态机的 0.58 门槛。
      // 开方后映射回 0~1，既保留单调性，也让"明显是心"的手势拿得到高置信度。
      const confidence = clamp(Math.sqrt(score) * quality, 0, 1);
      const pa = a.metrics.palmCenter;
      const pb = b.metrics.palmCenter;
      return {
        gesture: 'heart',
        confidence,
        scores: { heart: score },
        hand: {
          // 两手之间：烟花在双手合拢处绽放
          palmCenter: { x: (pa.x + pb.x) / 2, y: (pa.y + pb.y) / 2, z: 0 },
          palmSize: (a.metrics.palmSize + b.metrics.palmSize) / 2,
          bounds: {
            minX: Math.min(a.metrics.bounds.minX, b.metrics.bounds.minX),
            minY: Math.min(a.metrics.bounds.minY, b.metrics.bounds.minY),
            maxX: Math.max(a.metrics.bounds.maxX, b.metrics.bounds.maxX),
            maxY: Math.max(a.metrics.bounds.maxY, b.metrics.bounds.maxY),
          },
          handedness: [a.handedness, b.handedness],
          score: quality,
          landmarks: null,
          extension: a.metrics.extension,
          clipped: a.metrics.clipped || b.metrics.clipped,
        },
        hands: results,
        metrics: a.metrics,
        multiHand: true,
        twoHand: true,
        pairScore: score,
        degraded: false,
        reason: '',
      };
    }
  }

  const primary = results.reduce((a, b) => {
    if (!a) return b;
    if (preferLarger) {
      const sa = a.metrics.palmSize * a.handScore;
      const sb = b.metrics.palmSize * b.handScore;
      return sb > sa ? b : a;
    }
    return b.confidence > a.confidence ? b : a;
  }, null);

  return {
    gesture: primary.gesture,
    confidence: primary.confidence,
    scores: primary.scores,
    hand: {
      palmCenter: primary.metrics.palmCenter,
      palmSize: primary.metrics.palmSize,
      bounds: primary.metrics.bounds,
      handedness: primary.handedness,
      score: primary.handScore,
      landmarks: primary.landmarks,
      extension: primary.metrics.extension,
      clipped: primary.metrics.clipped,
    },
    hands: results,
    metrics: primary.metrics,
    multiHand: results.length > 1,
    degraded: primary.degraded || results.length > 1,
    reason: primary.reason,
  };
}

/** 给 UI / 调试用的手势描述 */
export function describeGesture(gesture, uiConf) {
  return uiConf?.gestureLabels?.[gesture] ?? { name: gesture, icon: '·', hint: '' };
}

export { pick };
