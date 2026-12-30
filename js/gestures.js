/* ==========================================================================
 *  gestures.js  —  手势几何判定 + 状态机
 *
 *  设计原则：
 *  1) 只用「夹角 + 归一化距离 + 闭合环面积」这三类几何量，全部以手掌尺寸归一化，
 *     因此对远近、手大手小、摄像头分辨率都不敏感（不依赖绝对像素阈值）。
 *  2) 每个手势输出一个 0~4.x 的分数，取优先级最高且超过阈值的那个，
 *     避免「一个动作同时命中两种烟花」。
 *  3) 所有中间特征都能在页面调试面板里看到，方便现场微调阈值。
 *
 *  MediaPipe Hands 21 点索引：
 *    0 腕  1-4 拇指(4=尖)  5-8 食指(8=尖)  9-12 中指(12=尖)
 *    13-16 无名指(16=尖)   17-20 小指(20=尖)
 * ========================================================================== */

import { CFG } from './config.js';
import { clamp01 } from './utils.js';

export const TIP = { thumb: 4, index: 8, middle: 12, ring: 16, pinky: 20 };

/** 指节配置：mcp=掌指关节, pip=第一指间关节 */
const FINGERS = [
  { key: 'index', mcp: 5, pip: 6, tip: 8 },
  { key: 'middle', mcp: 9, pip: 10, tip: 12 },
  { key: 'ring', mcp: 13, pip: 14, tip: 16 },
  { key: 'pinky', mcp: 17, pip: 18, tip: 20 },
];

const dist2 = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

/** 三个点构成的夹角（度），b 为顶点。180° = 伸直 */
function angleAt(a, b, c) {
  const v1x = a.x - b.x;
  const v1y = a.y - b.y;
  const v2x = c.x - b.x;
  const v2y = c.y - b.y;
  const n1 = Math.hypot(v1x, v1y);
  const n2 = Math.hypot(v2x, v2y);
  if (n1 < 1e-6 || n2 < 1e-6) return 0;
  const cos = (v1x * v2x + v1y * v2y) / (n1 * n2);
  return (Math.acos(Math.max(-1, Math.min(1, cos))) * 180) / Math.PI;
}

/** 多边形面积（鞋带公式，取绝对值）。自交多边形面积会互相抵消 → 接近 0，
 *  这正是区分「比心（指尖交叉、无洞）」和「OK（有明显圆洞）」的关键信号。 */
function polygonArea(pts) {
  let s = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    s += a.x * b.y - b.x * a.y;
  }
  return Math.abs(s) / 2;
}

/** 把归一化关键点转成「各向同性」坐标：x 乘上画面宽高比，避免斜向距离被拉伸 */
function toIso(landmarks, aspect) {
  const out = new Array(21);
  for (let i = 0; i < 21; i++) {
    const p = landmarks[i];
    out[i] = { x: p.x * aspect, y: p.y, z: p.z || 0 };
  }
  return out;
}

export class GestureRecognizer {
  constructor() {
    this.features = null;   // 平滑后的特征
    this.scores = null;
    this.gesture = 'none';
  }

  reset() {
    this.features = null;
    this.scores = null;
    this.gesture = 'none';
  }

  /**
   * @param {Array} landmarks 21 个归一化关键点
   * @param {number} aspect 视频宽高比 width/height
   * @param {number} handScore MediaPipe 给出的手部置信度（0~1）
   */
  analyze(landmarks, aspect, handScore = 1) {
    const raw = this._extract(toIso(landmarks, aspect));
    const cur = this.features
      ? this._smooth(this.features, raw, CFG.gesture.smooth)
      : raw;
    this.features = cur;

    const scores = this._score(cur);
    this.scores = scores;

    // 置信度太低直接判为未识别，避免抖动的手被强行分类
    if (handScore < CFG.gesture.minHandScore) {
      this.gesture = 'none';
      return { gesture: 'none', scores, features: cur };
    }

    // 按优先级取第一个过线的手势
    let hit = 'none';
    for (const name of CFG.gesture.priority) {
      if (scores[name] >= CFG.gesture.minScore[name]) {
        hit = name;
        break;
      }
    }
    this.gesture = hit;
    return { gesture: hit, scores, features: cur };
  }

  /* ---------------- 特征提取 ---------------- */
  _extract(P) {
    const wrist = P[0];
    // 手掌尺度：腕 → 中指根，作为所有距离的归一化基准
    const scale = Math.max(dist2(wrist, P[9]), 1e-4);

    const f = { scale: scale * 1000 }; // 便于调试面板观察（乘 1000 只为可读性）

    // ---- 四指伸展度 ----
    for (const def of FINGERS) {
      const mcp = P[def.mcp];
      const pip = P[def.pip];
      const tip = P[def.tip];
      const angle = angleAt(mcp, pip, tip);            // 180° = 完全伸直
      const ratio = dist2(tip, wrist) / Math.max(dist2(pip, wrist), 1e-4);
      // 60° 完全蜷起 → 0，155° 伸直 → 1（中间值代表"半弯"）
      const angleScore = clamp01((angle - 60) / 95);
      // 指尖到腕 / 指节到腕：伸直约 1.5，蜷起约 0.85
      const ratioScore = clamp01((ratio - 0.85) / 0.55);
      f[def.key] = {
        angle,
        ext: angleScore * 0.62 + ratioScore * 0.38,
        ratio,
      };
    }

    // ---- 拇指 ----
    const thumbAngle = angleAt(P[2], P[3], P[4]);        // 180° = 拇指伸直
    f.thumb = {
      angle: thumbAngle,
      ext: clamp01((thumbAngle - 125) / 45),
      // 拇指尖到食指根的距离：握拳时拇指收起 → 很小
      reach: dist2(P[4], P[5]) / scale,
      // 拇指尖比拇指 IP 关节更靠上（画面 y 更小）→ 竖起来的拇指
      tipAbove: (P[3].y - P[4].y) / scale,
    };

    // ---- 拇指尖 ↔ 食指尖（比心 / OK 的核心信号）----
    f.gapTI = dist2(P[4], P[8]) / scale;
    // 食指 PIP 到拇指尖：食指伸直时较远，弯成 C 形时较近
    f.pipToThumb = dist2(P[6], P[4]) / scale;
    // 拇指-食指围成的环面积（5→6→7→8→4→3→2→1 顺时针绕一圈）
    f.loopArea = polygonArea([P[5], P[6], P[7], P[8], P[4], P[3], P[2], P[1]]) / (scale * scale);

    // ---- 手掌张开程度 ----
    const cx = (P[0].x + P[5].x + P[9].x + P[13].x + P[17].x) / 5;
    const cy = (P[0].y + P[5].y + P[9].y + P[13].y + P[17].y) / 5;
    const center = { x: cx, y: cy };
    f.tipsAvgDist =
      (dist2(P[4], center) + dist2(P[8], center) + dist2(P[12], center) +
        dist2(P[16], center) + dist2(P[20], center)) / (5 * scale);
    // 相邻指尖间距均值：张开手明显大，握拳几乎贴在一起
    f.spread = (dist2(P[8], P[12]) + dist2(P[12], P[16]) + dist2(P[16], P[20])) / (3 * scale);

    return f;
  }

  /** 对数值型特征做指数平滑，抑制单帧抖动 */
  _smooth(prev, next, a) {
    const out = {};
    for (const k in next) {
      const v = next[k];
      const p = prev[k];
      if (typeof v === 'number') {
        out[k] = p === undefined ? v : p + (v - p) * a;
      } else if (v && typeof v === 'object') {
        out[k] = this._smooth(p || {}, v, a);
      } else {
        out[k] = v;
      }
    }
    return out;
  }

  /* ---------------- 打分 ---------------- */
  _score(f) {
    const T = CFG.gesture.thresholds;
    const s = {};

    // 四指最大/最小伸展度：用极值而不是均值，防止"一指伸直"被平均掉
    const exts = [f.index.ext, f.middle.ext, f.ring.ext, f.pinky.ext];
    const maxExt = Math.max(...exts);
    const minExt = Math.min(...exts);
    const mean3 = (f.middle.ext + f.ring.ext + f.pinky.ext) / 3;

    /* --- 握拳：四指全部收拢 + 拇指收起 + 指尖贴近掌心 --- */
    const meanAngle = (f.index.angle + f.middle.angle + f.ring.angle + f.pinky.angle) / 4;
    // 门控：OK / 比心的手指是"半弯"（均值 70°~90°），握拳才是"全弯"（<45°）
    const fistGate = clamp01((100 - meanAngle) / 55);
    s.fist =
      fistGate *
      (1.9 * clamp01((T.extFist - maxExt) / 0.3) +
        1.1 * clamp01((T.thumbReach - f.thumb.reach) / 0.25) +
        0.7 * clamp01((1.0 - f.tipsAvgDist) / 0.45));

    /* --- 张开手：四指都充分伸展 + 拇指外张 + 指尖分散 --- */
    s.open =
      1.9 * clamp01((minExt - T.extOpen) / 0.3) +
      1.0 * clamp01((f.thumb.ext - 0.55) / 0.45) +
      0.8 * clamp01((f.spread - 0.3) / 0.28);

    /* --- 公共项：拇指尖与食指尖相抵的程度 --- */
    const ringClosed = clamp01((T.touchRatio - f.gapTI) / 0.22);
    // 更宽松的门控：张开手时 gapTI 远大于 0.55，直接归零
    const touchGate = clamp01((0.55 - f.gapTI) / 0.3);

    /* --- 比 O（OK）：食指弯成 C 形 + 拇指食指围出明显的洞 --- */
    // 关键判别：食指"弯"才是 O。用门控乘上去，
    // 这样"食指伸直的心形手"永远不会被算成 O，反之亦然。
    const okGate = clamp01((T.indexStraight + 10 - f.index.angle) / 45); // 165°→0，120°→1
    s.ok =
      okGate *
      touchGate *
      (1.5 * ringClosed +
        1.0 * clamp01((f.loopArea - T.loopArea) / 0.045) +   // 有明显的洞
        0.7 * clamp01((f.thumb.ext - 0.45) / 0.45) +          // 拇指伸展开
        0.5 * clamp01(1 - Math.abs(f.middle.angle - 105) / 75)); // 中指半弯不握死

    /* --- 比心：食指接近伸直 + 两指尖相抵（交叉成心尖）+ 其余三指收拢 --- */
    const heartGate = clamp01((f.index.angle - (T.indexStraight - 12)) / 26); // 128°→0，154°→1
    s.heart =
      heartGate *
      touchGate *
      (1.6 * ringClosed +
        1.0 * clamp01((f.index.angle - (T.indexStraight - 10)) / 30) +
        0.9 * clamp01((T.loopArea + 0.01 - f.loopArea) / 0.045) + // 没有洞（指尖交叉自交）
        0.9 * clamp01((0.45 - mean3) / 0.35) +                    // 中指/无名/小指收拢
        0.8 * clamp01((f.pipToThumb - 0.42) / 0.2) +              // 食指 PIP 远离拇指尖
        0.4 * clamp01(f.thumb.tipAbove / 0.15));

    // 保留两位小数便于调试面板阅读
    for (const k in s) s[k] = Math.round(s[k] * 100) / 100;
    return s;
  }
}

/* ==========================================================================
 *  GestureStateMachine —— 防抖 / 冷却 / 发射节流
 * ========================================================================== */
export class GestureStateMachine {
  constructor() {
    this.current = 'none';
    this.pending = 'none';
    this.pendingCount = 0;
    this.lastSeen = 0;
    this.switchedAt = 0;
    this.lastEmit = { heart: -1e9, ok: -1e9, open: -1e9, trail: -1e9 };
  }

  reset(now = performance.now()) {
    this.current = 'none';
    this.pending = 'none';
    this.pendingCount = 0;
    this.lastSeen = now;
    this.switchedAt = 0;
    this.lastEmit = { heart: -1e9, ok: -1e9, open: -1e9, trail: -1e9 };
  }

  /**
   * 每帧调用。
   * @returns {{changed:boolean, from?:string, to?:string}}
   */
  update(gesture, now) {
    if (gesture !== 'none') this.lastSeen = now;

    if (gesture === this.pending) this.pendingCount++;
    else {
      this.pending = gesture;
      this.pendingCount = 1;
    }

    // 连续 N 帧一致 → 切换（"未识别"不参与防抖，交给 grace 处理）
    if (
      this.pending !== 'none' &&
      this.pending !== this.current &&
      this.pendingCount >= CFG.gesture.debounceFrames
    ) {
      const from = this.current;
      this.current = this.pending;
      this.switchedAt = now;
      return { changed: true, from, to: this.current };
    }

    // 手离开画面超过 graceMs → 回到待机（保持上一状态直到超时）
    if (
      gesture === 'none' &&
      this.current !== 'none' &&
      now - this.lastSeen > CFG.gesture.graceMs
    ) {
      const from = this.current;
      this.current = 'none';
      this.pending = 'none';
      this.pendingCount = 0;
      return { changed: true, from, to: 'none' };
    }

    return { changed: false };
  }

  /** 握拳 / 待机 / 冷却期内一律不发射 */
  canEmit(kind, now) {
    if (this.current === 'none' || this.current === 'fist') return false;
    if (kind !== 'trail' && kind !== this.current) return false;
    if (now - this.switchedAt < CFG.gesture.switchCooldownMs) return false;
    return now - this.lastEmit[kind] >= CFG.emit[kind].interval;
  }

  markEmit(kind, now) {
    this.lastEmit[kind] = now;
  }
}
