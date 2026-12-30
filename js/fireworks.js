/* ==========================================================================
 *  fireworks.js  —  GPU 粒子烟花系统
 *
 *  实现要点：
 *  1) 固定容量对象池：一次分配 typed array，环形游标复用槽位，运行期零 GC。
 *  2) 运动完全在顶点着色器里解析求解（带线性阻力的抛物线），
 *     CPU 每帧只更新一个 uniform 时间，因此几千粒子也能稳 60fps。
 *  3) 圆形柔化 / 发光核心 / 透明度随生命周期衰减，全部在片元着色器完成。
 *  4) 只有「产生了新粒子」的帧才上传 buffer，握拳静默时几乎零开销。
 *
 *  每个粒子的 GPU 数据（共 13 个 float）：
 *    position(3)  出生位置
 *    aVelocity(3) 初速度
 *    aColor(3)    线性空间颜色
 *    aBirth(1)    出生时间（秒）
 *    aLife(1)     寿命（秒）
 *    aSize(1)     世界尺寸
 *    aSeed(1)     随机种子（闪烁相位）
 * ========================================================================== */

import * as THREE from 'three';
import { CFG, PALETTE } from './config.js';
import { jitterColor, pick, rand, nowSec, clamp } from './utils.js';

/* ------------------------------ 着色器 ------------------------------ */

const VERT = /* glsl */ `
  uniform float uTime;
  uniform float uDrag;
  uniform float uGravity;
  uniform float uPointScale;   // 世界尺寸 → 像素 的换算系数（随视口变化）
  uniform float uMaxPixel;
  uniform float uSizeShrink;
  uniform float uTwinkle;
  uniform float uAlphaGamma;
  uniform float uSizeMul;      // 辉光层用：把光斑放大
  uniform float uAlphaMul;     // 辉光层用：把亮度压暗

  attribute vec3  aVelocity;
  attribute vec3  aColor;
  attribute float aBirth;
  attribute float aLife;
  attribute float aSize;
  attribute float aSeed;

  varying vec3  vColor;
  varying float vAlpha;

  void main() {
    float t = uTime - aBirth;
    float f = t / max(aLife, 0.001);          // 生命进度 0~1

    // 未出生或已死亡：丢到裁剪空间外并把点尺寸置 0（等价于不绘制）
    if (t < 0.0 || f > 1.0) {
      gl_Position  = vec4(0.0, 0.0, 2.0, 1.0);
      gl_PointSize = 0.0;
      vAlpha = 0.0;
      vColor = vec3(0.0);
      return;
    }

    // 线性阻力 + 重力的解析解，避免 CPU 逐帧积分
    //   v(t) = (v0 - g/k) * e^(-kt) + g/k
    //   p(t) = p0 + (v0 - g/k) * (1 - e^(-kt)) / k + (g/k) * t
    float k = max(uDrag, 0.001);
    float dampT = (1.0 - exp(-k * t)) / k;
    vec3  gOverK = vec3(0.0, uGravity / k, 0.0);
    vec3  pos = position + (aVelocity - gOverK) * dampT + gOverK * t;

    vec4 mv = modelViewMatrix * vec4(pos, 1.0);
    gl_Position = projectionMatrix * mv;

    // 快速淡入 + 缓慢淡出 + 轻微闪烁
    float fadeIn  = smoothstep(0.0, 0.05, f);
    float fadeOut = pow(1.0 - f, uAlphaGamma);
    float twinkle = 0.72 + 0.28 * sin(t * uTwinkle + aSeed * 6.2831);
    vAlpha = fadeIn * fadeOut * twinkle * 1.25 * uAlphaMul;

    // 尺寸随生命收缩，并按透视做大小衰减
    float shrink = mix(1.0, uSizeShrink, f);
    float px = aSize * shrink * uSizeMul * uPointScale / max(-mv.z, 0.05);
    gl_PointSize = clamp(px, 1.0, uMaxPixel);

    // 刚炸开时偏白热，随后过渡到本色（模拟燃烧温度）
    vColor = mix(vec3(1.0, 0.96, 0.90) * 1.15, aColor, smoothstep(0.0, 0.22, f));
  }
`;

const FRAG = /* glsl */ `
  varying vec3  vColor;
  varying float vAlpha;

  void main() {
    // gl_PointCoord 是点精灵内部坐标 (0..1)，转成以中心为原点
    vec2 uv = gl_PointCoord - 0.5;
    float d = length(uv);
    if (d > 0.5) discard;             // 圆形裁切

    float glow = smoothstep(0.5, 0.0, d);    // 外圈柔化（0 边缘 → 1 中心）
    float core = smoothstep(0.26, 0.0, d);   // 中心白热核

    // 两层叠加：柔和的弥散光 + 硬一点的高光核，模拟"发光火花"
    vec3 col = vColor * (pow(glow, 1.25) * 1.35 + core * 2.20)
             + vec3(0.22, 0.21, 0.20) * core * core;

    // pow 的指数接近 1：让光斑"饱满"而不是只有针尖大的一点亮，
    // 大量粒子叠加时自然形成辉光（无需后期 bloom）
    float alpha = vAlpha * pow(glow, 0.95);

    // 手动 gamma 编码：本材质不走 three 的 colorspace 链路，避免二次转换
    col = pow(max(col, vec3(0.0)), vec3(0.4545));

    gl_FragColor = vec4(col, alpha);
  }
`;

/* --------------------------- 烟花系统 --------------------------- */

export class Fireworks {
  /** @param {THREE.Scene} scene */
  constructor(scene) {
    this.scene = scene;
    this.capacity = CFG.particle.maxCount;
    this.quality = 1;        // 粒子数系数（性能守卫会自动下调）
    this.time = nowSec();
    this._cursor = 0;        // 环形游标
    this._used = 0;          // 已使用过的最大槽位 + 1（用于收紧 drawRange）
    this._dirty = false;

    this._allocBuffers();
    this._buildMaterial();

    this.points = new THREE.Points(this.geometry, this.material);
    this.points.frustumCulled = false; // 位置由着色器计算，包围盒没有意义
    this.points.renderOrder = 2;
    scene.add(this.points);

    // 辉光层：移动端默认关闭，省一半填充率
    if (CFG.particle.glowLayer) {
      this.glowPoints = new THREE.Points(this.geometry, this.glowMaterial);
      this.glowPoints.frustumCulled = false;
      this.glowPoints.renderOrder = 1; // 先画辉光，再画亮点
      scene.add(this.glowPoints);
    } else {
      this.glowPoints = null;
    }
  }

  /* ---------------- 初始化 ---------------- */

  _allocBuffers() {
    const n = this.capacity;
    this.aPos = new Float32Array(n * 3);
    this.aVel = new Float32Array(n * 3);
    this.aCol = new Float32Array(n * 3);
    this.aBirth = new Float32Array(n);
    this.aLife = new Float32Array(n);
    this.aSize = new Float32Array(n);
    this.aSeed = new Float32Array(n);

    // 初始全部视为"早已死亡"
    this.aBirth.fill(-1e6);

    const dyn = (array, itemSize) => {
      const attr = new THREE.BufferAttribute(array, itemSize);
      attr.setUsage(THREE.DynamicDrawUsage);
      return attr;
    };

    const g = new THREE.BufferGeometry();
    g.setAttribute('position', dyn(this.aPos, 3)); // 直接复用内置 position 作为出生原点
    g.setAttribute('aVelocity', dyn(this.aVel, 3));
    g.setAttribute('aColor', dyn(this.aCol, 3));
    g.setAttribute('aBirth', dyn(this.aBirth, 1));
    g.setAttribute('aLife', dyn(this.aLife, 1));
    g.setAttribute('aSize', dyn(this.aSize, 1));
    g.setAttribute('aSeed', dyn(this.aSeed, 1));
    g.setDrawRange(0, 0); // 一开始一个都不画

    this.geometry = g;
  }

  /**
   * 生成粒子材质。
   * 同一个几何体被渲染两遍：
   *   - 核心层（sizeMul=1, alphaMul=1）：清晰的亮点；
   *   - 辉光层（sizeMul≈2.8, alphaMul≈0.15）：又大又淡的光晕，
   *     两层叠加就有"bloom"的观感，且比后期处理便宜得多。
   */
  _makeMaterial(sizeMul, alphaMul) {
    return new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uDrag: { value: CFG.particle.drag },
        uGravity: { value: CFG.particle.gravity },
        uPointScale: { value: 800 },
        uMaxPixel: { value: CFG.particle.pixelClamp[1] * sizeMul },
        uSizeShrink: { value: CFG.particle.sizeShrink },
        uTwinkle: { value: CFG.particle.twinkle },
        uAlphaGamma: { value: CFG.particle.alphaGamma },
        uSizeMul: { value: sizeMul },
        uAlphaMul: { value: alphaMul },
      },
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthTest: false,   // 烟花始终盖在星空之上
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
  }

  _buildMaterial() {
    this.material = this._makeMaterial(1, 1); // 核心层
    this.glowMaterial = this._makeMaterial(CFG.particle.glowSize, CFG.particle.glowAlpha); // 辉光层
  }

  /* ---------------- 视口变化 ---------------- */

  /** @param {number} drawingBufferHeight canvas 实际像素高度（含 dpr） */
  onResize(drawingBufferHeight) {
    const halfFov = THREE.MathUtils.degToRad(CFG.render.fov * 0.5);
    const scale = (drawingBufferHeight * 0.5) / Math.tan(halfFov);
    this.material.uniforms.uPointScale.value = scale;
    if (this.glowPoints) this.glowMaterial.uniforms.uPointScale.value = scale;
  }

  /* ---------------- 写粒子 ---------------- */

  /** 取下一个槽位（环形覆盖最旧的粒子），返回索引 */
  _nextSlot() {
    const i = this._cursor;
    this._cursor = (this._cursor + 1) % this.capacity;
    if (this._used < this.capacity) this._used = Math.max(this._used, i + 1);
    return i;
  }

  /**
   * 写入一个粒子
   * @param {number} i 槽位
   */
  _write(i, ox, oy, oz, vx, vy, vz, color, birth, life, size) {
    const i3 = i * 3;
    this.aPos[i3] = ox;
    this.aPos[i3 + 1] = oy;
    this.aPos[i3 + 2] = oz;

    this.aVel[i3] = vx;
    this.aVel[i3 + 1] = vy;
    this.aVel[i3 + 2] = vz;

    this.aCol[i3] = color[0];
    this.aCol[i3 + 1] = color[1];
    this.aCol[i3 + 2] = color[2];

    this.aBirth[i] = birth;
    this.aLife[i] = life;
    this.aSize[i] = size;
    this.aSeed[i] = Math.random() * 6.2831;

    this._dirty = true;
  }

  /* ---------------- 发射：四种形态 ---------------- */

  /**
   * 发射一簇烟花
   * @param {'heart'|'ok'|'open'} kind
   * @param {THREE.Vector3} origin 世界坐标发射点
   * @param {number} depthScale 深度引起的轻微缩放（1 = 标准）
   * @returns {number} 实际生成的粒子数
   */
  spawnBurst(kind, origin, depthScale = 1) {
    const def = CFG.emit[kind];
    if (!def) return 0;

    const count = Math.max(8, Math.round(def.count * this.quality * CFG.particle.countScale));
    const [sMin, sMax] = CFG.particle.sizeRange;
    const [lMin, lMax] = CFG.particle.life;
    const speed = def.speed * depthScale;
    const baseColor = pick(PALETTE[kind]);
    const birth = nowSec();
    const ox = origin.x;
    const oy = origin.y;
    const oz = origin.z;

    // 圆环的随机倾角（每次发射都不一样，形成 3D 感）
    const tilt = new THREE.Quaternion().setFromEuler(
      new THREE.Euler(rand(-0.55, 0.55), rand(-0.65, 0.65), rand(-0.25, 0.25))
    );
    const v = new THREE.Vector3();

    for (let n = 0; n < count; n++) {
      // 尺寸分布偏向小粒子 + 少量大粒子，层次更像真实火花
      let size = sMin + (sMax - sMin) * Math.pow(Math.random(), 1.6);

      if (kind === 'heart') {
        /* 爱心参数方程：
         *   x = 16 sin³t
         *   y = 13 cos t − 5 cos2t − 2 cos3t − cos4t
         * 归一化到 ±1 后乘以初速度，得到一圈心形轮廓的初速度方向。 */
        const t = Math.random() * Math.PI * 2;
        const st = Math.sin(t);
        const hx = 16 * st * st * st;
        const hy =
          13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t);
        const nx = hx / 16;
        const ny = (hy + 2.5) / 16;
        const rr = 1 + rand(-0.05, 0.04); // 轻微厚度，让轮廓更"实"
        v.set(
          nx * rr * speed,
          ny * rr * speed,
          rand(-1, 1) * def.zSpread * speed * 0.3
        );
      } else if (kind === 'ok') {
        /* O 形：一个（带轻微厚度的）圆环，随机倾斜到 3D 空间 */
        const a = Math.random() * Math.PI * 2;
        const rr = 1 + rand(-0.07, 0.07);
        v.set(Math.cos(a) * rr, Math.sin(a) * rr, rand(-0.06, 0.06));
        v.applyQuaternion(tilt);
        v.multiplyScalar(speed);
        size *= 0.95;
      } else {
        /* 张开手：球面均匀采样（含体积填充），范围明显大于其他形态 */
        const u = rand(-1, 1);
        const th = rand(0, Math.PI * 2);
        const r = Math.sqrt(Math.max(0, 1 - u * u));
        // 75% 落在球壳上（真正的球形烟花是壳不是实心球），
        // 25% 撒在内部制造层次和纵深感
        const rr = Math.random() < 0.75 ? rand(0.86, 1.0) : rand(0.25, 0.8);
        v.set(
          r * Math.cos(th) * rr * speed,
          u * rr * speed * 1.02 + speed * 0.05,
          r * Math.sin(th) * rr * speed * 0.9
        );
        size *= 1.1;
      }

      // 每个粒子在基础色上做极轻微抖动，整簇看起来才是"同一族"而不是死板纯色
      const color = jitterColor(baseColor, 0.02, 0.12);

      this._write(
        this._nextSlot(),
        ox,
        oy,
        oz,
        v.x,
        v.y,
        v.z,
        color,
        birth,
        rand(lMin, lMax),
        size
      );
    }

    this._spawnFlash(ox, oy, oz, baseColor, birth, depthScale);
    return count;
  }

  /** 爆点闪光：几颗大而软的粒子，让"炸开"这一瞬间有冲击力 */
  _spawnFlash(ox, oy, oz, hex, birth, depthScale) {
    const n = 10;
    for (let i = 0; i < n; i++) {
      const dir = rand(0, Math.PI * 2);
      const sp = rand(0.1, 0.7) * depthScale;
      this._write(
        this._nextSlot(),
        ox,
        oy,
        oz,
        Math.cos(dir) * sp,
        Math.sin(dir) * sp,
        0,
        jitterColor(hex, 0.01, 0.05),
        birth,
        rand(0.22, 0.4),
        rand(0.22, 0.34)
      );
    }
  }

  /**
   * 指尖拖尾：少量低速、短命的粒子，跟随指尖移动方向拖在身后
   * @param {THREE.Vector3} origin
   * @param {THREE.Vector3} moveDir 归一化移动方向（可为零向量）
   */
  spawnTrail(origin, moveDir) {
    const def = CFG.emit.trail;
    const count = Math.max(1, Math.round(def.count * this.quality));
    const hex = pick(PALETTE.trail);
    const now = nowSec();

    for (let i = 0; i < count; i++) {
      // 用"提前出生"制造拖尾：粒子一出现就已经在生命中期
      const back = rand(0.02, 0.12);
      this._write(
        this._nextSlot(),
        origin.x + rand(-0.09, 0.09),
        origin.y + rand(-0.09, 0.09),
        origin.z + rand(-0.12, 0.12),
        -moveDir.x * def.speed * rand(0.4, 1.2) + rand(-0.35, 0.35),
        -moveDir.y * def.speed * rand(0.4, 1.2) + rand(-0.35, 0.35),
        rand(-0.3, 0.3),
        jitterColor(hex, 0.02, 0.1),
        now - back,
        def.life * rand(0.7, 1.2),
        rand(0.04, 0.075)
      );
    }
  }

  /* ---------------- 每帧更新 ---------------- */

  update(time = nowSec()) {
    this.time = time;
    this.material.uniforms.uTime.value = time;
    if (this.glowPoints) this.glowMaterial.uniforms.uTime.value = time;

    if (this._dirty) {
      // 仅在"有新粒子"的帧上传；握拳静默期间完全不上传
      const attrs = this.geometry.attributes;
      attrs.position.needsUpdate = true;
      attrs.aVelocity.needsUpdate = true;
      attrs.aColor.needsUpdate = true;
      attrs.aBirth.needsUpdate = true;
      attrs.aLife.needsUpdate = true;
      attrs.aSize.needsUpdate = true;
      attrs.aSeed.needsUpdate = true;
      this._dirty = false;
    }

    this.geometry.setDrawRange(0, this._used);
  }

  /** 存活粒子数（仅用于 HUD 显示，200ms 调一次即可） */
  activeCount() {
    const t = this.time;
    const n = this._used;
    let alive = 0;
    for (let i = 0; i < n; i++) {
      const age = t - this.aBirth[i];
      if (age >= 0 && age <= this.aLife[i]) alive++;
    }
    return alive;
  }

  /** 性能守操调用：0.35 ~ 1.0（只改变每次发射的粒子数，池容量不变） */
  setQuality(q) {
    this.quality = clamp(q, 0.2, 1);
  }

  dispose() {
    this.scene.remove(this.points);
    if (this.glowPoints) this.scene.remove(this.glowPoints);
    this.geometry.dispose();
    this.material.dispose();
    this.glowMaterial.dispose();
  }
}
