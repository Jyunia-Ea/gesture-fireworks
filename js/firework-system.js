/**
 * firework-system.js — 粒子池、爆炸形态、物理模拟与渲染
 *
 * 关键设计：
 * 1. 预分配：所有粒子数据存在一组长 Float32Array 里，运行期零对象创建；
 * 2. 交换删除：粒子死亡时与末尾元素交换，活跃粒子始终占据 [0, alive) 连续区间，
 *    配合 geometry.setDrawRange 只渲染活跃段，避免全缓冲扫描；
 * 3. 淘汰策略：池满时在被回收概率最高的一段里找"剩余寿命最低"的粒子替换，
 *    保证视觉上先消失的是快要熄灭的火花；
 * 4. 时间驱动：所有积分基于 delta time，帧率波动不会改变爆炸观感。
 */

import * as THREE from 'three';
import { CONFIG, qualityProfile } from './config.js';
import { PARTICLE_VERTEX, PARTICLE_FRAGMENT } from './shaders.js';
import { rand, clamp, pick } from './core/math.js';

const hexToRgb = (hex) => {
  const v = parseInt(hex.replace('#', ''), 16);
  return [((v >> 16) & 255) / 255, ((v >> 8) & 255) / 255, (v & 255) / 255];
};

export class FireworkSystem {
  /**
   * @param {{scene:THREE.Scene, config?:object, bus?:object, quality?:'high'|'low'}} opts
   */
  constructor({ scene, config = CONFIG, bus = null, quality = 'high' }) {
    this.scene = scene;
    this.config = config;
    this.bus = bus;
    this.quality = quality === 'low' ? 'low' : 'high';

    this.capacity = Math.min(
      config.fireworks.hardCap,
      Math.max(config.fireworks.poolSize.high, config.fireworks.poolSize.low)
    );
    this.activeLimit = config.fireworks.poolSize[this.quality];

    // ---- 粒子数据（SoA 布局）----
    const n = this.capacity;
    this.px = new Float32Array(n); this.py = new Float32Array(n); this.pz = new Float32Array(n);
    this.vx = new Float32Array(n); this.vy = new Float32Array(n); this.vz = new Float32Array(n);
    this.age = new Float32Array(n); this.ttl = new Float32Array(n);
    this.baseSize = new Float32Array(n); this.sizeArr = new Float32Array(n);
    this.seed = new Float32Array(n);
    this.gScale = new Float32Array(n); this.dScale = new Float32Array(n);
    this.colR = new Float32Array(n); this.colG = new Float32Array(n); this.colB = new Float32Array(n);

    // ---- GPU 缓冲 ----
    this.posAttr = new Float32Array(n * 3);
    this.colorAttr = new Float32Array(n * 3);
    this.lifeAttr = new Float32Array(n);
    this.sizeAttr = new Float32Array(n);
    this.seedAttr = new Float32Array(n);

    this.alive = 0;
    this.cursor = 0;             // 淘汰搜索起点
    this.time = 0;
    this.paused = false;
    this.pending = [];           // 错时绽放队列
    this.trailAcc = 0;

    this.stats = { spawned: 0, evicted: 0, dropped: 0, bursts: 0 };

    this._buildMesh();
    this._buildStars();
    this.setQuality(this.quality);
  }

  /* ------------------------------ 场景对象 ------------------------------ */

  _buildMesh() {
    const geometry = new THREE.BufferGeometry();
    this.posAttrGpu = new THREE.BufferAttribute(this.posAttr, 3).setUsage(THREE.DynamicDrawUsage);
    this.colorAttrGpu = new THREE.BufferAttribute(this.colorAttr, 3).setUsage(THREE.DynamicDrawUsage);
    this.lifeAttrGpu = new THREE.BufferAttribute(this.lifeAttr, 1).setUsage(THREE.DynamicDrawUsage);
    this.sizeAttrGpu = new THREE.BufferAttribute(this.sizeAttr, 1).setUsage(THREE.DynamicDrawUsage);
    this.seedAttrGpu = new THREE.BufferAttribute(this.seedAttr, 1).setUsage(THREE.DynamicDrawUsage);

    geometry.setAttribute('position', this.posAttrGpu);
    geometry.setAttribute('aColor', this.colorAttrGpu);
    geometry.setAttribute('aLife', this.lifeAttrGpu);
    geometry.setAttribute('aSize', this.sizeAttrGpu);
    geometry.setAttribute('aSeed', this.seedAttrGpu);
    geometry.setDrawRange(0, 0);

    this.material = new THREE.ShaderMaterial({
      vertexShader: PARTICLE_VERTEX,
      fragmentShader: PARTICLE_FRAGMENT,
      uniforms: {
        uPixelRatio: { value: Math.min(window.devicePixelRatio || 1, 2) },
        uSizeScale: { value: this.config.render.pointSizeScale },
        uMaxSize: { value: this.config.render.maxPointSize },
        uSizeBoost: { value: 1 },
        uTime: { value: 0 },
        uFlicker: { value: this.config.fireworks.flicker },
        uOpacity: { value: this.config.fireworks.opacity },
      },
      transparent: true,
      depthWrite: false,
      depthTest: false,
      blending: THREE.AdditiveBlending,
    });

    this.geometry = geometry;
    this.points = new THREE.Points(geometry, this.material);
    this.points.frustumCulled = false;
    this.points.renderOrder = 2;
    this.scene.add(this.points);
  }

  _buildStars() {
    const count = this.config.render.starCount;
    const pos = new Float32Array(count * 3);
    const size = new Float32Array(count);
    const seed = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      pos[i * 3] = rand(-14, 14);
      pos[i * 3 + 1] = rand(-8, 8);
      pos[i * 3 + 2] = rand(-18, -6);
      size[i] = rand(1, 2.6);
      seed[i] = Math.random();
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('aSize', new THREE.BufferAttribute(size, 1));
    geo.setAttribute('aSeed', new THREE.BufferAttribute(seed, 1));

    this.starMaterial = new THREE.ShaderMaterial({
      vertexShader: `attribute float aSize; attribute float aSeed; uniform float uPixelRatio; uniform float uTime; varying float vAlpha;
        void main(){ vec4 mv = modelViewMatrix * vec4(position,1.0); gl_PointSize = aSize * uPixelRatio;
        vAlpha = 0.18 + 0.18 * sin(uTime*0.8 + aSeed*12.0); gl_Position = projectionMatrix * mv; }`,
      fragmentShader: `precision mediump float; varying float vAlpha;
        void main(){ vec2 uv = gl_PointCoord - vec2(0.5); float d = length(uv)*2.0; if(d>1.0) discard;
        float a = smoothstep(1.0,0.2,d) * vAlpha; gl_FragColor = vec4(vec3(0.75,0.82,1.0), a); }`,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      uniforms: {
        uPixelRatio: { value: Math.min(window.devicePixelRatio || 1, 2) },
        uTime: { value: 0 },
      },
    });

    this.stars = new THREE.Points(geo, this.starMaterial);
    this.stars.frustumCulled = false;
    this.stars.renderOrder = 0;
    this.scene.add(this.stars);
  }

  /* ------------------------------ 画质 / 生命周期 ------------------------------ */

  setQuality(mode) {
    this.quality = mode === 'low' ? 'low' : 'high';
    const profile = qualityProfile();
    this.activeLimit = Math.min(this.capacity, this.config.fireworks.poolSize[this.quality]);
    if (this.material) {
      this.material.uniforms.uSizeBoost.value = profile.pointScale ?? 1;
      this.material.uniforms.uPixelRatio.value = Math.min(
        window.devicePixelRatio || 1,
        profile.pixelRatioCap ?? 1.5
      );
    }
  }

  setPixelRatio(pr) {
    if (!this.material) return;
    this.material.uniforms.uPixelRatio.value = pr;
    if (this.starMaterial) this.starMaterial.uniforms.uPixelRatio.value = pr;
  }

  setPaused(paused) {
    this.paused = !!paused;
  }

  clear() {
    this.alive = 0;
    this.pending.length = 0;
    this.geometry.setDrawRange(0, 0);
  }

  dispose() {
    this.scene.remove(this.points);
    this.scene.remove(this.stars);
    this.geometry.dispose();
    this.material.dispose();
    this.stars.geometry.dispose();
    this.starMaterial.dispose();
  }

  /* ------------------------------ 生成入口 ------------------------------ */

  /**
   * 由事件驱动生成烟花，不依赖任何手势模块内部状态。
   * @param {{gesture:string, position:{x:number,y:number,z?:number}, scale?:number, source?:string}} payload
   */
  spawn(payload) {
    if (!payload) return;
    const { gesture = 'burst', position = { x: 0, y: 0, z: 0 }, scale = 1 } = payload;
    const px = position.x ?? 0;
    const py = position.y ?? 0;
    const pz = position.z ?? 0;

    switch (gesture) {
      case 'heart':
        this._heart(px, py, pz, scale);
        break;
      case 'open_palm':
        this._multi(px, py, pz, scale);
        break;
      case 'fist':
        // 停止手势不产生粒子
        break;
      // ---------- 数字手势：比几根手指放几种 ----------
      case 'num_1': // 1 · 单发
        this._burst(px, py, pz, scale);
        break;
      case 'num_2': { // 2 · 双响（左右各一朵，错时 180ms）
        const d = 1.15 * scale;
        this._burst(px - d, py + 0.16 * scale, pz, scale * 0.72);
        this.pending.push({
          at: this.time + 180,
          fn: () => this._burst(px + d, py - 0.14 * scale, pz, scale * 0.72),
        });
        break;
      }
      case 'num_3': // 3 · 三连
        this._multi(px, py, pz, scale, { clusters: 3, spreadScale: 0.7 });
        break;
      case 'num_4': // 4 · 环爆（大环 + 小环）
        this._ring(px, py, pz, scale * 1.15);
        this.pending.push({ at: this.time + 220, fn: () => this._ring(px, py, pz, scale * 0.7) });
        break;
      case 'num_5': // 5 · 满天花：环形当底，多簇错时压上
        this._ring(px, py, pz, scale * 1.2);
        this._multi(px, py, pz, scale, { spreadScale: 1 });
        break;
      case 'num_6': { // 6 · 六六大顺：六簇排成扁六边形，顺时针依次绽放
        const n = this.quality === 'low' ? 4 : 6;
        const R = 3.1 * scale;
        for (let i = 0; i < n; i++) {
          const ang = -Math.PI / 2 + (i / n) * Math.PI * 2;
          const ox = Math.cos(ang) * R;
          const oy = Math.sin(ang) * R * 0.58;
          const isRing = i % 2 === 0;
          this.pending.push({
            at: this.time + i * 120,
            fn: () => (isRing
              ? this._ring(px + ox, py + oy, pz, scale * 0.5)
              : this._burst(px + ox, py + oy, pz, scale * 0.58)),
          });
        }
        break;
      }
      case 'auto': {
        const kind = pick(['heart', 'ring', 'burst', 'ring']);
        if (kind === 'heart') this._heart(px, py, pz, scale * 0.9);
        else if (kind === 'ring') this._ring(px, py, pz, scale);
        else this._burst(px, py, pz, scale);
        break;
      }
      default:
        this._burst(px, py, pz, scale);
    }
  }

  _heart(cx, cy, cz, scale) {
    const cfg = this.config.fireworks.heart;
    const count = Math.round(Math.min(this.config.fireworks.maxParticlesPerBurst[this.quality], cfg.count[this.quality]) * clamp(scale, 0.6, 1.6));
    const radius = cfg.radius * scale;
    const colors = this._palette(cfg.theme);

    if (this.config.fireworks.flash.enabled) this._flash(cx, cy + radius * 0.15, cz);

    for (let i = 0; i < count; i++) {
      const t = (i / count) * Math.PI * 2 + rand(-0.02, 0.02);
      let hx = 16 * Math.pow(Math.sin(t), 3);
      let hy = 13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t);
      hx /= 17; hy /= 17;
      hy += 0.12; // 视觉居中

      // 一定比例的粒子填充内部，让心形更"实体"
      if (Math.random() < cfg.fillRatio) {
        const k = Math.sqrt(Math.random()) * 0.82;
        hx *= k; hy *= k;
      }

      const jitter = 1 + rand(-cfg.jitter, cfg.jitter);
      const x = hx * radius * jitter;
      const y = hy * radius * jitter;
      const z = rand(-0.08, 0.08) * radius;

      // 从中心沿形状方向匀速展开：外圈速度快，整体轮廓同时成形
      const len = Math.hypot(hx, hy) || 1;
      const speed = (0.55 + 0.65 * len) * cfg.expandSpeed * scale;
      const c = pick(colors);
      const ttl = rand(cfg.life[0], cfg.life[1]);
      this._spawn(
        cx + x * 0.12, cy + y * 0.12, cz + z * 0.12,
        (hx / len) * speed, (hy / len) * speed, (z / radius) * speed * 0.4,
        c[0], c[1], c[2],
        rand(cfg.size[0], cfg.size[1]) * (0.85 + 0.3 * Math.random()),
        ttl, cfg.gravityScale, cfg.dragScale
      );
    }
    this.stats.bursts++;
  }

  _ring(cx, cy, cz, scale) {
    const cfg = this.config.fireworks.ring;
    const count = Math.round(Math.min(this.config.fireworks.maxParticlesPerBurst[this.quality], cfg.count[this.quality]) * clamp(scale, 0.6, 1.6));
    const radius = cfg.radius * scale;
    const colors = this._palette(cfg.theme);
    if (this.config.fireworks.flash.enabled) this._flash(cx, cy, cz);

    const tilt = rand(-0.25, 0.25); // 轻微倾斜，避免永远正对镜头
    for (let i = 0; i < count; i++) {
      const a = (i / count) * Math.PI * 2 + rand(-0.01, 0.01);
      const r = radius * (1 + rand(-cfg.thickness, cfg.thickness));
      const dx = Math.cos(a);
      const dy = Math.sin(a) * Math.cos(tilt);
      const dz = Math.sin(a) * Math.sin(tilt) + rand(-cfg.zSpread, cfg.zSpread);
      const speed = cfg.speed * scale * (0.94 + Math.random() * 0.12);
      const c = pick(colors);
      this._spawn(
        cx + dx * r * 0.18, cy + dy * r * 0.18, cz + dz * r * 0.18,
        dx * speed, dy * speed, dz * speed,
        c[0], c[1], c[2],
        rand(cfg.size[0], cfg.size[1]),
        rand(cfg.life[0], cfg.life[1]), cfg.gravityScale, cfg.dragScale
      );
    }
    this.stats.bursts++;
  }

  _burst(cx, cy, cz, scale, opts = {}) {
    const cfg = this.config.fireworks.burst;
    const count = Math.round(Math.min(this.config.fireworks.maxParticlesPerBurst[this.quality], cfg.count[this.quality]) * clamp(scale, 0.6, 1.6));
    const colors = this._palette(cfg.theme);
    if (this.config.fireworks.flash.enabled) this._flash(cx, cy, cz);

    for (let i = 0; i < count; i++) {
      // 球面均匀采样
      const u = Math.random() * 2 - 1;
      const theta = Math.random() * Math.PI * 2;
      const r = Math.sqrt(1 - u * u);
      const dx = r * Math.cos(theta);
      const dy = u;
      const dz = r * Math.sin(theta);

      const speed = cfg.speed * scale * (1 - cfg.speedJitter + Math.random() * cfg.speedJitter * 1.6);
      const c = pick(colors);
      this._spawn(
        cx + dx * cfg.radius * scale * 0.25,
        cy + dy * cfg.radius * scale * 0.25,
        cz + dz * cfg.radius * scale * 0.25,
        dx * speed, dy * speed, dz * speed,
        c[0], c[1], c[2],
        rand(cfg.size[0], cfg.size[1]) * (opts.sizeScale ?? 1),
        rand(cfg.life[0], cfg.life[1]), cfg.gravityScale, cfg.dragScale
      );
    }
    this.stats.bursts++;
  }

  /** 张开手 / 数字手势：空间内多簇错时绽放 */
  _multi(cx, cy, cz, scale, opts = {}) {
    const cfg = this.config.fireworks.multi;
    const clusters = opts.clusters ?? cfg.clusters[this.quality];
    const spread = cfg.spread * 5 * scale * (opts.spreadScale ?? 1);
    for (let i = 0; i < clusters; i++) {
      const at = this.time + i * cfg.delayStep;
      const ox = rand(-spread, spread);
      const oy = rand(-spread * 0.55, spread * 0.55);
      const kind = i % 2 === 0 ? 'ring' : 'burst';
      const s = scale * cfg.radiusScale * rand(0.85, 1.2);
      this.pending.push({
        at,
        fn: () => {
          if (kind === 'ring') this._ring(cx + ox, cy + oy, cz, s);
          else this._burst(cx + ox, cy + oy, cz, s);
        },
      });
    }
  }

  _flash(x, y, z) {
    const cfg = this.config.fireworks.flash;
    const c = hexToRgb(cfg.color);
    this._spawn(x, y, z, 0, 0, 0, c[0], c[1], c[2], cfg.size, cfg.life, 0, 6);
  }

  _palette(themeName) {
    const theme = this.config.fireworks.themes[themeName] ?? this.config.fireworks.themes.warm;
    if (!this._paletteCache) this._paletteCache = {};
    if (!this._paletteCache[themeName]) {
      this._paletteCache[themeName] = theme.map(hexToRgb);
    }
    return this._paletteCache[themeName];
  }

  /* ------------------------------ 粒子池 ------------------------------ */

  _spawn(x, y, z, vx, vy, vz, r, g, b, size, ttl, gScale, dScale) {
    let i;
    if (this.alive >= this.activeLimit) {
      i = this._evict();
      if (i < 0) { this.stats.dropped++; return; }
    } else {
      i = this.alive++;
    }

    this.px[i] = x; this.py[i] = y; this.pz[i] = z;
    this.vx[i] = vx; this.vy[i] = vy; this.vz[i] = vz;
    this.age[i] = 0; this.ttl[i] = ttl;
    this.baseSize[i] = size;
    this.sizeArr[i] = size;
    this.seed[i] = Math.random();
    this.gScale[i] = gScale;
    this.dScale[i] = dScale;
    this.colR[i] = r; this.colG[i] = g; this.colB[i] = b;

    const i3 = i * 3;
    this.posAttr[i3] = x; this.posAttr[i3 + 1] = y; this.posAttr[i3 + 2] = z;
    this.colorAttr[i3] = r; this.colorAttr[i3 + 1] = g; this.colorAttr[i3 + 2] = b;
    this.lifeAttr[i] = 1;
    this.sizeAttr[i] = size;
    this.seedAttr[i] = this.seed[i];
    this.stats.spawned++;
  }

  /** 用末尾粒子覆盖目标槽位（交换删除） */
  _swapRemove(i) {
    const last = --this.alive;
    if (i === last) return;
    this.px[i] = this.px[last]; this.py[i] = this.py[last]; this.pz[i] = this.pz[last];
    this.vx[i] = this.vx[last]; this.vy[i] = this.vy[last]; this.vz[i] = this.vz[last];
    this.age[i] = this.age[last]; this.ttl[i] = this.ttl[last];
    this.baseSize[i] = this.baseSize[last]; this.sizeArr[i] = this.sizeArr[last];
    this.seed[i] = this.seed[last];
    this.gScale[i] = this.gScale[last]; this.dScale[i] = this.dScale[last];
    this.colR[i] = this.colR[last]; this.colG[i] = this.colG[last]; this.colB[i] = this.colB[last];

    const i3 = i * 3;
    const l3 = last * 3;
    this.posAttr[i3] = this.posAttr[l3];
    this.posAttr[i3 + 1] = this.posAttr[l3 + 1];
    this.posAttr[i3 + 2] = this.posAttr[l3 + 2];
    this.colorAttr[i3] = this.colorAttr[l3];
    this.colorAttr[i3 + 1] = this.colorAttr[l3 + 1];
    this.colorAttr[i3 + 2] = this.colorAttr[l3 + 2];
    this.lifeAttr[i] = this.lifeAttr[last];
    this.sizeAttr[i] = this.sizeAttr[last];
    this.seedAttr[i] = this.seedAttr[last];
  }

  /**
   * 淘汰：在游标附近最多扫描 32 个槽位，取剩余寿命最小者。
   * 时间 O(1)，视觉上优先生命将尽的火花消失。
   */
  _evict() {
    const n = this.alive;
    if (n === 0) return -1;
    let best = -1;
    let bestLife = Infinity;
    const scan = Math.min(32, n);
    for (let k = 0; k < scan; k++) {
      const idx = (this.cursor + k) % n;
      const life = 1 - this.age[idx] / (this.ttl[idx] || 1);
      if (life < bestLife) { bestLife = life; best = idx; }
    }
    this.cursor = (this.cursor + scan) % Math.max(1, n);
    this.stats.evicted++;
    return best;
  }

  /* ------------------------------ 每帧更新 ------------------------------ */

  update(dt) {
    if (this.paused) return;
    // 限制单帧步长，切标签页回来时不会"瞬移炸开"
    const step = Math.min(dt, 0.05);
    this.time += step * 1000;

    // 错时绽放队列
    if (this.pending.length) {
      const due = this.pending.filter((p) => p.at <= this.time);
      if (due.length) {
        this.pending = this.pending.filter((p) => p.at > this.time);
        for (const p of due) p.fn();
      }
    }

    const gravity = this.config.fireworks.gravity;
    const dragBase = this.config.fireworks.drag;
    let trailBudget = this.config.fireworks.trails.enabled &&
      qualityProfile().trails &&
      this.alive < this.activeLimit * 0.72
      ? this.config.fireworks.trails.budgetPerFrame : 0;

    let i = 0;
    const startAlive = this.alive; // 本帧只处理既有粒子，拖尾新增的留到下一帧
    while (i < startAlive && i < this.alive) {
      this.age[i] += step;
      const ttl = this.ttl[i];
      if (this.age[i] >= ttl) {
        this._swapRemove(i);
        continue;
      }

      const damp = Math.exp(-dragBase * this.dScale[i] * step);
      this.vx[i] *= damp;
      this.vy[i] *= damp;
      this.vz[i] *= damp;
      this.vy[i] -= gravity * this.gScale[i] * step;

      this.px[i] += this.vx[i] * step;
      this.py[i] += this.vy[i] * step;
      this.pz[i] += this.vz[i] * step;

      const lifeRatio = 1 - this.age[i] / ttl;
      const i3 = i * 3;
      this.posAttr[i3] = this.px[i];
      this.posAttr[i3 + 1] = this.py[i];
      this.posAttr[i3 + 2] = this.pz[i];
      this.lifeAttr[i] = lifeRatio;
      this.sizeAttr[i] = this.baseSize[i] * (0.55 + 0.45 * lifeRatio);

      // 拖尾：抽样少量粒子留下短命尾迹
      if (trailBudget > 0 && (i & 3) === 0 && lifeRatio > 0.25 && this.alive < this.activeLimit * 0.9) {
        this._spawn(
          this.px[i] + rand(-0.015, 0.015),
          this.py[i] + rand(-0.015, 0.015),
          this.pz[i] + rand(-0.015, 0.015),
          this.vx[i] * 0.15, this.vy[i] * 0.15, this.vz[i] * 0.15,
          this.colR[i], this.colG[i], this.colB[i],
          this.baseSize[i] * this.config.fireworks.trails.sizeScale,
          this.config.fireworks.trails.life * (0.7 + Math.random() * 0.6),
          0.25, 3.2
        );
        trailBudget--;
      }

      i++;
    }

    this._flushAttributes();
  }

  _flushAttributes() {
    const n = this.alive;
    this.geometry.setDrawRange(0, n);

    // 只上传活跃区间，减少带宽
    this.posAttrGpu.clearUpdateRanges?.();
    this.posAttrGpu.addUpdateRange?.(0, n * 3);
    this.colorAttrGpu.clearUpdateRanges?.();
    this.colorAttrGpu.addUpdateRange?.(0, n * 3);
    this.lifeAttrGpu.clearUpdateRanges?.();
    this.lifeAttrGpu.addUpdateRange?.(0, n);
    this.sizeAttrGpu.clearUpdateRanges?.();
    this.sizeAttrGpu.addUpdateRange?.(0, n);
    this.seedAttrGpu.clearUpdateRanges?.();
    this.seedAttrGpu.addUpdateRange?.(0, n);

    this.posAttrGpu.needsUpdate = true;
    this.colorAttrGpu.needsUpdate = true;
    this.lifeAttrGpu.needsUpdate = true;
    this.sizeAttrGpu.needsUpdate = true;
    this.seedAttrGpu.needsUpdate = true;

    this.material.uniforms.uTime.value = this.time / 1000;
    if (this.starMaterial) this.starMaterial.uniforms.uTime.value = this.time / 1000;
  }

  getStats() {
    return {
      alive: this.alive,
      capacity: this.capacity,
      activeLimit: this.activeLimit,
      pending: this.pending.length,
      evicted: this.stats.evicted,
      dropped: this.stats.dropped,
      bursts: this.stats.bursts,
      fill: this.activeLimit ? this.alive / this.activeLimit : 0,
    };
  }
}
