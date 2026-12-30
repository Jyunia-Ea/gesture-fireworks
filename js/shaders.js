/**
 * shaders.js — 粒子着色器（GLSL）
 *
 * 顶点着色器负责：生命周期衰减、透视尺寸衰减、闪烁相位。
 * 片元着色器负责：径向辉光（中心亮 + 边缘软衰减），避免硬边方形粒子。
 *
 * 所有粒子共用一套 uniform，不逐粒子上传额外数据，保证集成显卡上的带宽开销可控。
 */

export const PARTICLE_VERTEX = /* glsl */ `
  attribute vec3 aColor;
  attribute float aLife;    // 剩余寿命 1 → 0
  attribute float aSize;    // 基础尺寸（世界尺度单位）
  attribute float aSeed;    // 随机种子，用于闪烁相位

  uniform float uPixelRatio;
  uniform float uSizeScale; // 尺寸到像素的换算系数
  uniform float uMaxSize;   // 单点最大像素，防止近处糊屏
  uniform float uTime;
  uniform float uFlicker;   // 闪烁强度 0~1
  uniform float uSizeBoost; // 画质档位尺寸系数

  varying vec3 vColor;
  varying float vAlpha;

  void main() {
    vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
    float depth = max(-mvPosition.z, 0.1);

    // 出生 0.15 内快速淡入，末段 55% 逐渐淡出
    float fadeIn = smoothstep(0.0, 0.15, 1.0 - aLife);
    float fadeOut = smoothstep(0.0, 0.55, aLife);
    float lifeShape = 0.6 + 0.4 * aLife;

    // 闪烁：低频随机相位 + 轻微高频抖动，模拟火花
    float twinkle = 1.0 - uFlicker * (0.5 + 0.5 * sin(uTime * 17.0 + aSeed * 41.7));

    float size = aSize * uSizeScale * uSizeBoost * uPixelRatio / depth;
    size *= lifeShape * (0.75 + 0.25 * twinkle);
    gl_PointSize = clamp(size, 1.0, uMaxSize);

    vColor = aColor;
    vAlpha = fadeIn * fadeOut * (0.7 + 0.3 * twinkle);
    gl_Position = projectionMatrix * mvPosition;
  }
`;

export const PARTICLE_FRAGMENT = /* glsl */ `
  precision mediump float;

  uniform float uOpacity;

  varying vec3 vColor;
  varying float vAlpha;

  void main() {
    // 将点精灵坐标映射到 [-1,1]，d=1 为边缘
    vec2 uv = gl_PointCoord - vec2(0.5);
    float d = length(uv) * 2.0;
    if (d > 1.0) discard;

    // 中心核心 + 外圈辉光，两层叠加得到软边光斑
    float core = smoothstep(1.0, 0.0, d);
    float halo = exp(-d * d * 4.5);
    float alpha = (core * core * 0.9 + halo * 0.42) * vAlpha * uOpacity;

    // 中心提亮但不直接变纯白，避免大量叠加后整体发灰
    vec3 color = vColor * (0.62 + 0.75 * core) + vec3(0.08 * core * core);

    gl_FragColor = vec4(color, alpha);
  }
`;

/** 背景星空：尺寸固定、极低亮度，只为画面提供空间感 */
export const STAR_VERTEX = /* glsl */ `
  attribute float aSize;
  attribute float aSeed;
  uniform float uPixelRatio;
  uniform float uTime;
  varying float vAlpha;

  void main() {
    vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
    gl_PointSize = aSize * uPixelRatio;
    vAlpha = 0.25 + 0.2 * sin(uTime * 0.8 + aSeed * 12.0);
    gl_Position = projectionMatrix * mvPosition;
  }
`;

export const STAR_FRAGMENT = /* glsl */ `
  precision mediump float;
  varying float vAlpha;
  void main() {
    vec2 uv = gl_PointCoord - vec2(0.5);
    float d = length(uv) * 2.0;
    if (d > 1.0) discard;
    float a = smoothstep(1.0, 0.2, d) * vAlpha;
    gl_FragColor = vec4(vec3(0.75, 0.82, 1.0), a);
  }
`;
