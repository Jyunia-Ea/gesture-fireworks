/**
 * mock-hand.js — 合成手部关键点（用于离线测试 / 无摄像头演示）
 *
 * 作用：
 * 1. 用一个参数化的二维手模型生成 21 个关键点，可指定手势、旋转、缩放、位置、噪声；
 * 2. `MockHandSource` 以固定帧率吐出与真实摄像头同构的 HandFrame，让整条链路
 *    （detector → stateMachine → firework → UI）在无摄像头环境下也能被完整验证。
 *
 * 坐标约定：本地单位 y 向下、腕点在原点、手掌高度约 1.0；输出为归一化屏幕坐标。
 */

import { FINGER_CHAINS } from './gesture-detector.js';

/** 手掌骨骼基准点（本地单位） */
export const HAND_MODEL = {
  wrist: [0, 0],
  mcp: {
    index: [-0.36, -0.96],
    middle: [-0.10, -1.0],
    ring: [0.14, -0.97],
    pinky: [0.36, -0.88],
  },
  baseAngle: { index: -104, middle: -90, ring: -78, pinky: -66 },
  segLen: {
    index: [0.30, 0.26, 0.22],
    middle: [0.32, 0.28, 0.24],
    ring: [0.30, 0.26, 0.22],
    pinky: [0.24, 0.20, 0.17],
  },
  thumb: {
    cmc: [0.22, -0.26],
    baseAngle: -50,
    segLen: [0.24, 0.30, 0.24], // cmc→mcp, mcp→ip, ip→tip
    ikSegLen: [0.30, 0.24],     // mcp→ip, ip→tip
  },
};

const D2R = Math.PI / 180;
const dir = (deg) => [Math.cos(deg * D2R), Math.sin(deg * D2R)];

/** 四点指链：MCP → 三节，按关节屈曲角生成 */
function buildFinger(mcp, baseDeg, segLen, mcpFlex, bends) {
  const dir0 = baseDeg + mcpFlex;
  const dir1 = dir0 + bends[0];
  const dir2 = dir1 + bends[1];
  const p0 = [mcp[0], mcp[1]];
  const p1 = [p0[0] + segLen[0] * Math.cos(dir0 * D2R), p0[1] + segLen[0] * Math.sin(dir0 * D2R)];
  const p2 = [p1[0] + segLen[1] * Math.cos(dir1 * D2R), p1[1] + segLen[1] * Math.sin(dir1 * D2R)];
  const p3 = [p2[0] + segLen[2] * Math.cos(dir2 * D2R), p2[1] + segLen[2] * Math.sin(dir2 * D2R)];
  return [p0, p1, p2, p3];
}

/** 两骨 IK：已知 base、目标、两段长度，求关节位置（超出可达范围时夹紧） */
function solveTwoBone(base, target, l1, l2, bendSign = 1) {
  const dx = target[0] - base[0];
  const dy = target[1] - base[1];
  const dist = Math.hypot(dx, dy) || 1e-6;
  const d = Math.min(Math.max(dist, Math.abs(l1 - l2) + 1e-4), l1 + l2 - 1e-4);
  const cosA = (l1 * l1 + d * d - l2 * l2) / (2 * l1 * d);
  const a1 = Math.acos(Math.min(1, Math.max(-1, cosA)));
  const a2 = Math.acos(Math.min(1, Math.max(-1,
    (l2 * l2 + d * d - l1 * l1) / (2 * l2 * d)
  )));
  const theta = Math.atan2(dy, dx);
  const joint = [
    base[0] + l1 * Math.cos(theta + bendSign * a1),
    base[1] + l1 * Math.sin(theta + bendSign * a1),
  ];
  // 指尖落在 theta 方向上距 base 为 d 的位置：可达时正好等于目标点
  const tip = [
    base[0] + d * Math.cos(theta + bendSign * (a1 - a2)),
    base[1] + d * Math.sin(theta + bendSign * (a1 - a2)),
  ];
  return { joint, tip };
}

const POSE_EXTEND = { mcpFlex: 0, bends: [3, 3] };
const POSE_CURL = { mcpFlex: 82, bends: [84, 56] };

/**
 * 数字手势：比出 n。
 * n = 1~4 → 依次竖起食指 / 中指 / 无名指，其余收起来；n = 5 → 四指全伸 + 拇指外展。
 * n = 4 时拇指收进掌心，用来和「五指全开」区分。
 * n = 6 → 中式「六」：拇指 + 小指伸出，中间三指收起。
 */
function buildNumberHand(n) {
  const M = HAND_MODEL;
  const pts = new Array(21).fill(null).map(() => [0, 0]);
  pts[0] = [M.wrist[0], M.wrist[1]];

  const order = ['index', 'middle', 'ring', 'pinky'];
  const up = Math.min(n, 4);
  order.forEach((name, i) => {
    // 6 只有小指立起；1~5 按数量依次竖起
    const extend = n === 6 ? name === 'pinky' : i < up;
    const pose = extend ? POSE_EXTEND : POSE_CURL;
    const pts4 = buildFinger(M.mcp[name], M.baseAngle[name], M.segLen[name], pose.mcpFlex, pose.bends);
    FINGER_CHAINS[name].forEach((idx, k) => { pts[idx] = pts4[k]; });
  });

  const T = M.thumb;
  const cmc = [T.cmc[0], T.cmc[1]];
  const mcpBase = T.baseAngle;
  const mcp = [
    cmc[0] + T.segLen[0] * Math.cos(mcpBase * D2R),
    cmc[1] + T.segLen[0] * Math.sin(mcpBase * D2R),
  ];

  let ip, tip;
  if (n === 4) {
    // 拇指收进掌心
    const sol = solveTwoBone(mcp, [0.16, -0.5], T.ikSegLen[0], T.ikSegLen[1], -1);
    ip = sol.joint;
    tip = sol.tip;
  } else if (n === 6) {
    // 拇指往外侧张开（与收进掌心的 4 明确区分）
    const d1 = mcpBase + 34;
    const d2 = d1 + 12;
    ip = [mcp[0] + T.ikSegLen[0] * Math.cos(d1 * D2R), mcp[1] + T.ikSegLen[0] * Math.sin(d1 * D2R)];
    tip = [ip[0] + T.ikSegLen[1] * Math.cos(d2 * D2R), ip[1] + T.ikSegLen[1] * Math.sin(d2 * D2R)];
  } else {
    const d1 = mcpBase + 18;
    const d2 = d1 + 14;
    ip = [mcp[0] + T.ikSegLen[0] * Math.cos(d1 * D2R), mcp[1] + T.ikSegLen[0] * Math.sin(d1 * D2R)];
    tip = [ip[0] + T.ikSegLen[1] * Math.cos(d2 * D2R), ip[1] + T.ikSegLen[1] * Math.sin(d2 * D2R)];
  }

  pts[1] = cmc;
  pts[2] = mcp;
  pts[3] = ip;
  pts[4] = tip;
  return pts;
}

/**
 * 生成 21 点本地坐标
 * @param {string} gesture heart | open_palm | fist | num_1 ~ num_6
 */
export function buildLocalHand(gesture) {
  const numMatch = /^num_([1-6])$/.exec(gesture ?? '');
  if (numMatch) return buildNumberHand(Number(numMatch[1]));
  // 比心已经是双手动作：单只手在本地模型里只表现为"半个心"
  if (gesture === 'heart') return buildHalfHeartLocal(1);

  const M = HAND_MODEL;
  const pts = new Array(21).fill(null).map(() => [0, 0]);

  pts[0] = [M.wrist[0], M.wrist[1]];

  const fingerPose = {
    open_palm: { mcpFlex: 0, bends: [4, 4], thumb: { target: null, base: -58, mcpFlex: 0 } },
    fist: { mcpFlex: 78, bends: [86, 58], thumb: { target: [0.18, -0.55], base: -45 } },
  }[gesture] ?? { mcpFlex: 0, bends: [0, 0], thumb: { target: null, base: -50 } };

  // 不同手势下中指/无名指/小指的弯曲度
  const othersPose = gesture === 'fist'
    ? { mcpFlex: 78, bends: [84, 56] }
    : { mcpFlex: 0, bends: [3, 3] };

  const perFinger = {
    index: gesture === 'open_palm' ? { mcpFlex: 0, bends: [3, 3] } : fingerPose,
    middle: othersPose,
    ring: othersPose,
    pinky: othersPose,
  };

  for (const [name, chain] of Object.entries(FINGER_CHAINS)) {
    if (name === 'thumb') continue;
    const pts4 = buildFinger(
      M.mcp[name],
      M.baseAngle[name],
      M.segLen[name],
      perFinger[name].mcpFlex,
      perFinger[name].bends
    );
    chain.forEach((idx, i) => { pts[idx] = pts4[i]; });
  }

  // ---- 拇指 ----
  const T = M.thumb;
  const cmc = [T.cmc[0], T.cmc[1]];
  const mcpBase = T.baseAngle;
  const mcp = [
    cmc[0] + T.segLen[0] * Math.cos(mcpBase * D2R),
    cmc[1] + T.segLen[0] * Math.sin(mcpBase * D2R),
  ];

  let ip, tip;
  if (gesture === 'fist') {
    const sol = solveTwoBone(mcp, [0.18, -0.55], T.ikSegLen[0], T.ikSegLen[1], -1);
    ip = sol.joint;
    tip = sol.tip;
  } else {
    // 张开：拇指自然外展
    const d1 = mcpBase + 18;
    const d2 = d1 + 14;
    ip = [mcp[0] + T.ikSegLen[0] * Math.cos(d1 * D2R), mcp[1] + T.ikSegLen[0] * Math.sin(d1 * D2R)];
    tip = [ip[0] + T.ikSegLen[1] * Math.cos(d2 * D2R), ip[1] + T.ikSegLen[1] * Math.sin(d2 * D2R)];
  }

  pts[1] = cmc;
  pts[2] = mcp;
  pts[3] = ip;
  pts[4] = tip;

  return pts;
}

/**
 * 半心手型（本地坐标）：食指拱起向上、拇指横向张开、中间三指收起。
 * 单独一只手只是"半个心"，必须两只手合起来才是「双手比心」。
 * @param {number} mirror 1 = 原始朝向（拇指在 +x 侧）；-1 = 左右镜像
 */
export function buildHalfHeartLocal(mirror = 1, opts = {}) {
  const thumbA1 = opts.thumbA1 ?? 62;
  const thumbA2 = opts.thumbA2 ?? 74;
  const indexBends = opts.indexBends ?? [25, 15];
  const M = HAND_MODEL;
  const pts = new Array(21).fill(null).map(() => [0, 0]);
  pts[0] = [M.wrist[0], M.wrist[1]];

  const perFinger = {
    index: { mcpFlex: 0, bends: indexBends },
    middle: POSE_CURL,
    ring: POSE_CURL,
    pinky: POSE_CURL,
  };

  for (const name of ['index', 'middle', 'ring', 'pinky']) {
    const p = perFinger[name];
    const pts4 = buildFinger(M.mcp[name], M.baseAngle[name], M.segLen[name], p.mcpFlex, p.bends);
    FINGER_CHAINS[name].forEach((idx, k) => { pts[idx] = pts4[k]; });
  }

  // 拇指：从掌心朝下内侧伸展，与拱起的食指一起勾出半个心的侧边。
  // 注意：整条链保持近乎共线（CMC 处也只转 12°），否则"伸展度"会被判成蜷曲。
  const T = M.thumb;
  const cmc = [T.cmc[0], T.cmc[1]];
  const d0 = thumbA1 - 14;
  const mcp = [
    cmc[0] + T.segLen[0] * Math.cos(d0 * D2R),
    cmc[1] + T.segLen[0] * Math.sin(d0 * D2R),
  ];
  const d1 = thumbA1;
  const d2 = thumbA2;
  const ip = [mcp[0] + T.ikSegLen[0] * Math.cos(d1 * D2R), mcp[1] + T.ikSegLen[0] * Math.sin(d1 * D2R)];
  const tip = [ip[0] + T.ikSegLen[1] * Math.cos(d2 * D2R), ip[1] + T.ikSegLen[1] * Math.sin(d2 * D2R)];

  pts[1] = cmc;
  pts[2] = mcp;
  pts[3] = ip;
  pts[4] = tip;

  if (mirror < 0) pts.forEach((p) => { p[0] = -p[0]; });
  return pts;
}

/**
 * 双手比心：两只"半心"手对称合拢，食指尖在上方相接、拇指尖在下方相接。
 * @returns {Array<{handedness:string, score:number, landmarks:Array}>} 两只手的 HandFrame.hands 结构
 */
export function buildSyntheticHeartPair(opts = {}) {
  const {
    scale = 0.26,
    center = { x: 0.5, y: 0.4 },
    aspect = 16 / 9,
    noise = 0,
    tiltDeg = 14,
    gapX = 0.012,
  } = opts;

  const half = buildHalfHeartLocal(1);
  const place = (local, mirror, rotDeg, target) => {
    const c = Math.cos(rotDeg * D2R);
    const s = Math.sin(rotDeg * D2R);
    const rotated = local.map(([x, y]) => {
      const mx = x * mirror;
      return [mx * c - y * s, mx * s + y * c];
    });
    const [tipX, tipY] = rotated[8];
    const offX = target.x - (tipX * scale) / aspect;
    const offY = target.y - tipY * scale;
    const jitter = () => (noise ? (Math.random() - 0.5) * noise : 0);
    return rotated.map(([x, y]) => ({
      x: offX + (x * scale) / aspect + jitter(),
      y: offY + y * scale + jitter(),
      z: (Math.random() - 0.5) * 0.004,
    }));
  };

  const top = { y: center.y - 0.02 };
  return [
    { handedness: 'Right', score: 0.95, landmarks: place(half, 1, tiltDeg, { x: center.x - gapX, ...top }) },
    { handedness: 'Left', score: 0.95, landmarks: place(half, -1, -tiltDeg, { x: center.x + gapX, ...top }) },
  ];
}

/**
 * 本地坐标 → 归一化屏幕坐标
 * @param {Array<[number,number]>} local
 * @param {{scale?:number, rotationDeg?:number, center?:{x:number,y:number}, aspect?:number, noise?:number}} opts
 */
export function projectHand(local, opts = {}) {
  const {
    scale = 0.36,
    rotationDeg = 0,
    center = { x: 0.5, y: 0.78 },
    aspect = 16 / 9,
    noise = 0,
  } = opts;
  const cos = Math.cos(rotationDeg * D2R);
  const sin = Math.sin(rotationDeg * D2R);
  return local.map(([x, y]) => {
    const rx = x * cos - y * sin;
    const ry = x * sin + y * cos;
    const nx = noise ? (Math.random() - 0.5) * noise : 0;
    const ny = noise ? (Math.random() - 0.5) * noise : 0;
    return {
      x: center.x + (rx * scale) / aspect + nx,
      y: center.y + ry * scale + ny,
      z: (Math.random() - 0.5) * 0.004,
    };
  });
}

/**
 * 直接生成某个手势的 21 点归一化坐标
 */
export function buildSyntheticHand(gesture, opts = {}) {
  return projectHand(buildLocalHand(gesture), opts);
}

/**
 * 合成手势源：无摄像头时驱动整条链路。
 * 用法：
 *   const src = new MockHandSource({ bus, config, sequence: ['heart','num_6',...] });
 *   src.start();
 */
export class MockHandSource {
  constructor({ bus, config, fps = 30, sequence = null, holdMs = 1600, pauseMs = 1200 } = {}) {
    this.bus = bus;
    this.config = config;
    this.fps = fps;
    this.sequence = sequence ?? ['num_1', 'num_2', 'num_3', 'num_4', 'num_5', 'num_6', 'heart', 'fist', null];
    this.holdMs = holdMs;
    this.pauseMs = pauseMs;
    this.aspect = 16 / 9;
    this.mirrored = true;
    this._timer = null;
    this._start = 0;
    this._idx = 0;
    this._phaseStart = 0;
    this.phase = 'hold';
    this.stats = { frames: 0 };
  }

  start() {
    if (this._timer) return;
    this._start = performance.now();
    this._phaseStart = this._start;
    this.phase = 'hold';
    const tick = () => {
      const now = performance.now();
      this._emitFrame(now);
      this._timer = setTimeout(tick, 1000 / this.fps);
    };
    tick();
  }

  _emitFrame(now) {
    const elapsed = now - this._phaseStart;
    const gesture = this.sequence[this._idx % this.sequence.length];

    if (this.phase === 'hold' && elapsed > this.holdMs) {
      this.phase = 'pause';
      this._phaseStart = now;
    } else if (this.phase === 'pause' && elapsed > this.pauseMs) {
      this.phase = 'hold';
      this._phaseStart = now;
      this._idx++;
    }

    const current = this.phase === 'hold' ? gesture : null;
    const t = (now - this._start) / 1000;
    const hands = current === 'heart'
      ? buildSyntheticHeartPair({
          scale: 0.26,
          center: { x: 0.5 + Math.sin(t * 0.7) * 0.04, y: 0.46 },
          aspect: this.aspect,
          noise: 0.0015,
        })
      : current
        ? [
            {
              handedness: 'Right',
              score: 0.96,
              landmarks: buildSyntheticHand(current, {
                scale: 0.36,
                center: { x: 0.5 + Math.sin(t * 0.7) * 0.06, y: 0.8 + Math.cos(t * 0.5) * 0.02 },
                rotationDeg: Math.sin(t * 0.4) * 6,
                aspect: this.aspect,
                noise: 0.0015,
              }),
            },
          ]
        : [];

    this.stats.frames++;
    this.bus?.emit('camera:frame', {
      timestamp: now,
      source: 'mock',
      aspect: this.aspect,
      mirrored: this.mirrored,
      hands,
      inferenceMs: 4,
      stats: this.stats,
    });
  }

  stop() {
    if (this._timer) clearTimeout(this._timer);
    this._timer = null;
  }
}
