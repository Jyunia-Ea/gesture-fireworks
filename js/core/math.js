/**
 * math.js — 纯函数数学与滤波工具（无 DOM / 无 Three 依赖，可直接在 Node 中测试）
 */

export const clamp = (v, min, max) => (v < min ? min : v > max ? max : v);
export const lerp = (a, b, t) => a + (b - a) * t;

export function smoothstep(edge0, edge1, x) {
  if (edge0 === edge1) return x < edge0 ? 0 : 1;
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

/** 反向 smoothstep：x 越小平局越大，用于"越小越可信"类阈值 */
export function invSmoothstep(edge0, edge1, x) {
  return 1 - smoothstep(edge0, edge1, x);
}

export const dist2 = (ax, ay, bx, by) => Math.hypot(ax - bx, ay - by);
export const dist3 = (ax, ay, az, bx, by, bz) => Math.hypot(ax - bx, ay - by, az - bz);

/** 两个向量的夹角（度），0~180 */
export function angleBetween(v1, v2) {
  const n1 = Math.hypot(v1[0], v1[1], v1[2]);
  const n2 = Math.hypot(v2[0], v2[1], v2[2]);
  if (n1 < 1e-9 || n2 < 1e-9) return 0;
  const cos = (v1[0] * v2[0] + v1[1] * v2[1] + v1[2] * v2[2]) / (n1 * n2);
  return (Math.acos(clamp(cos, -1, 1)) * 180) / Math.PI;
}

/** 三点夹角（度），b 为顶点 */
export function angleAt(ax, ay, az, bx, by, bz, cx, cy, cz) {
  const v1x = ax - bx, v1y = ay - by, v1z = az - bz;
  const v2x = cx - bx, v2y = cy - by, v2z = cz - bz;
  const n1 = Math.hypot(v1x, v1y, v1z);
  const n2 = Math.hypot(v2x, v2y, v2z);
  if (n1 < 1e-6 || n2 < 1e-6) return 180;
  const cos = (v1x * v2x + v1y * v2y + v1z * v2z) / (n1 * n2);
  return (Math.acos(clamp(cos, -1, 1)) * 180) / Math.PI;
}

/** 均匀随机 */
export const rand = (min = 0, max = 1) => min + Math.random() * (max - min);
export const randInt = (min, max) => Math.floor(rand(min, max + 1));
export const pick = (arr) => arr[(Math.random() * arr.length) | 0];

/** 单位球面上的均匀方向（避免极点聚集） */
export function randomDirection(out = { x: 0, y: 0, z: 0 }) {
  const u = Math.random() * 2 - 1;
  const theta = Math.random() * Math.PI * 2;
  const r = Math.sqrt(1 - u * u);
  out.x = r * Math.cos(theta);
  out.y = u;
  out.z = r * Math.sin(theta);
  return out;
}

/**
 * 一阶低通：y = y_prev + alpha * (x - y_prev)
 * 用于 One Euro Filter 内部
 */
class LowPass {
  constructor() { this.y = null; }
  filter(x, alpha) {
    this.y = this.y === null ? x : this.y + alpha * (x - this.y);
    return this.y;
  }
  reset() { this.y = null; }
}

const alphaFor = (cutoff, dt) => {
  const tau = 1 / (2 * Math.PI * cutoff);
  return 1 / (1 + tau / dt);
};

/**
 * One Euro Filter（Casiez 2012）
 * 静止时强平滑、快速移动时低延迟 —— 比固定 EMA 更适合手部关键点。
 */
export class OneEuroFilter {
  constructor({ minCutoff = 1.0, beta = 0.007, dCutoff = 1.0 } = {}) {
    this.minCutoff = minCutoff;
    this.beta = beta;
    this.dCutoff = dCutoff;
    this._x = new LowPass();
    this._dx = new LowPass();
    this._prevRaw = null;
  }

  reset() {
    this._x.reset();
    this._dx.reset();
    this._prevRaw = null;
  }

  filter(value, dt) {
    if (!Number.isFinite(value)) return this._x.y ?? 0;
    const d = Math.max(dt, 1 / 240);
    let dx = 0;
    if (this._prevRaw !== null) dx = (value - this._prevRaw) / d;
    this._prevRaw = value;

    const edx = this._dx.filter(dx, alphaFor(this.dCutoff, d));
    const cutoff = this.minCutoff + this.beta * Math.abs(edx);
    return this._x.filter(value, alphaFor(cutoff, d));
  }

  get value() { return this._x.y; }
}

/** 多通道 One Euro（用于 3D 点 / 21 关键点） */
export class OneEuroVec {
  constructor(size, opts) {
    this.filters = Array.from({ length: size }, () => new OneEuroFilter(opts));
    this.out = new Float64Array(size);
  }

  reset() { this.filters.forEach((f) => f.reset()); return this; }

  /**
   * @param {ArrayLike<number>} values 输入向量
   * @param {number} dt 秒
   * @param {Float64Array|Float32Array|null} out 可选输出缓冲
   */
  filter(values, dt, out = this.out) {
    for (let i = 0; i < this.filters.length; i++) {
      out[i] = this.filters[i].filter(values[i], dt);
    }
    return out;
  }
}

/** 固定长度的环形历史，用于 FPS / 帧耗时统计 */
export class RingStat {
  constructor(size = 60) {
    this.buf = new Float32Array(size);
    this.size = size;
    this.idx = 0;
    this.count = 0;
    this.sum = 0;
  }

  push(v) {
    const old = this.buf[this.idx];
    this.buf[this.idx] = v;
    this.sum += v - old;
    this.idx = (this.idx + 1) % this.size;
    if (this.count < this.size) this.count++;
  }

  get mean() { return this.count ? this.sum / this.count : 0; }

  percentile(p = 0.95) {
    if (!this.count) return 0;
    const arr = Array.from(this.buf.slice(0, this.count)).sort((a, b) => a - b);
    return arr[Math.min(arr.length - 1, Math.floor(arr.length * p))];
  }
}
