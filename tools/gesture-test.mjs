/**
 * 手势判定的离线单元测试（不需要摄像头）
 * ---------------------------------------------------------------
 * 用 4 组人工构造的 21 点骨架，检查 GestureRecognizer 是否把它们
 * 分别识别成 比心 / 比 O / 张开手 / 握拳，并附带"缩小 70% + 抖动 2%"
 * 的鲁棒性用例（模拟手离摄像头更远、关键点抖动）。
 *
 * 运行：node tools/gesture-test.mjs
 * 退出码 0 表示全部通过，方便接进 CI。
 */
// Node 22 的 navigator 是只读 getter，用 defineProperty 覆盖
Object.defineProperty(globalThis, 'navigator', {
  value: { userAgent: 'node' },
  configurable: true,
});

const MODULE_URL = new URL('../js/gestures.js', import.meta.url);
const { GestureRecognizer } = await import(MODULE_URL.href);

const ASPECT = 4 / 3;
// [x(方形空间), y] → 归一化坐标（x 除以 aspect）
const toNorm = (pts) =>
  pts.map(([x, y, z = 0]) => ({ x: x / ASPECT, y, z }));

/* ---------------- 骨架模板（方形空间） ---------------- */
// 0 腕；1-4 拇指；5-8 食指；9-12 中指；13-16 无名；17-20 小指
const OPEN = [
  [0.50, 0.85],
  [0.40, 0.78], [0.33, 0.72], [0.27, 0.66], [0.21, 0.60],
  [0.43, 0.60], [0.42, 0.48], [0.42, 0.42], [0.42, 0.36],
  [0.50, 0.58], [0.50, 0.45], [0.50, 0.38], [0.50, 0.31],
  [0.57, 0.60], [0.58, 0.48], [0.58, 0.42], [0.58, 0.36],
  [0.63, 0.64], [0.65, 0.55], [0.65, 0.50], [0.65, 0.45],
];

// 握拳：四指折回、拇指横压在食指根上
const FIST = [
  [0.50, 0.85],
  [0.40, 0.78], [0.36, 0.73], [0.40, 0.68], [0.44, 0.65],
  [0.43, 0.60], [0.435, 0.545], [0.448, 0.575], [0.45, 0.605],
  [0.50, 0.58], [0.50, 0.525], [0.512, 0.555], [0.515, 0.585],
  [0.57, 0.60], [0.572, 0.545], [0.585, 0.575], [0.588, 0.605],
  [0.63, 0.64], [0.638, 0.585], [0.65, 0.613], [0.652, 0.64],
];

// 比 O：拇指与食指捏合成环，其余三指半弯
const OK = [
  [0.50, 0.85],
  [0.40, 0.78], [0.34, 0.72], [0.33, 0.65], [0.345, 0.585],
  [0.43, 0.60], [0.40, 0.50], [0.36, 0.53], [0.345, 0.585],
  [0.50, 0.58], [0.50, 0.47], [0.525, 0.47], [0.545, 0.475],
  [0.57, 0.60], [0.575, 0.50], [0.60, 0.50], [0.615, 0.51],
  [0.63, 0.64], [0.645, 0.56], [0.665, 0.565], [0.675, 0.575],
];

// 比心：食指基本伸直、拇指尖与食指尖相抵，其余三指收拢
const HEART = [
  [0.50, 0.85],
  [0.40, 0.78], [0.36, 0.71], [0.375, 0.62], [0.415, 0.405],
  [0.43, 0.60], [0.43, 0.50], [0.425, 0.455], [0.42, 0.41],
  [0.50, 0.58], [0.50, 0.525], [0.512, 0.555], [0.515, 0.585],
  [0.57, 0.60], [0.572, 0.545], [0.585, 0.575], [0.588, 0.605],
  [0.63, 0.64], [0.638, 0.585], [0.65, 0.613], [0.652, 0.64],
];

/* ---------------- 跑分类 ---------------- */
const cases = [
  ['open', OPEN],
  ['fist', FIST],
  ['ok', OK],
  ['heart', HEART],
];

let pass = 0;
for (const [want, tmpl] of cases) {
  const rec = new GestureRecognizer();
  let got = 'none';
  let scores = null;
  // 连续 6 帧（模拟真实输入，让平滑收敛）
  for (let i = 0; i < 6; i++) {
    const r = rec.analyze(toNorm(tmpl), ASPECT, 0.98);
    got = r.gesture;
    scores = r.scores;
  }
  const okFlag = got === want;
  if (okFlag) pass++;
  console.log(
    `${okFlag ? 'PASS' : 'FAIL'}  want=${want.padEnd(5)} got=${got.padEnd(5)} ` +
      `scores: heart=${scores.heart} ok=${scores.ok} open=${scores.open} fist=${scores.fist}`
  );
}

// 轻微抖动/缩放鲁棒性：整体缩小 30% 并随机抖动 2%
const jitter = (tmpl) =>
  tmpl.map(([x, y]) => {
    const s = 0.7;
    return [0.5 + (x - 0.5) * s + (Math.random() - 0.5) * 0.006,
            0.85 + (y - 0.85) * s + (Math.random() - 0.5) * 0.006];
  });

console.log('\n--- 缩放 70% + 抖动 2% ---');
let pass2 = 0;
for (const [want, tmpl] of cases) {
  const rec = new GestureRecognizer();
  let got = 'none';
  for (let i = 0; i < 8; i++) got = rec.analyze(toNorm(jitter(tmpl)), ASPECT, 0.98).gesture;
  if (got === want) pass2++;
  console.log(`${got === want ? 'PASS' : 'FAIL'}  want=${want.padEnd(5)} got=${got}`);
}

console.log(`\n结果：基准 ${pass}/${cases.length}，鲁棒 ${pass2}/${cases.length}`);
process.exit(pass === cases.length && pass2 === cases.length ? 0 : 1);
