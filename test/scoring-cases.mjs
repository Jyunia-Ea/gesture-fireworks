/**
 * scoring-cases.mjs — 手势评分边界用例（不依赖关键点几何，直接喂指标）
 *
 * 覆盖的真实问题：
 * 1. 比心被识别成「张开五指」（open_palm 早期只看四指平均伸展度）；
 * 2. 数字 6 被识别成 1 / 5（拇指 + 小指的手型与数量判定冲突）。
 *
 * 运行：node tests/scoring-cases.mjs
 */
import { CONFIG } from '../js/config.js';
import { scoreGestures, scoreTwoHandHeart, computeHandMetrics } from '../js/gesture-detector.js';
import { buildSyntheticHeartPair, buildSyntheticHand } from '../js/mock-hand.js';

const G = CONFIG.gestures;
let pass = 0;
let fail = 0;

function metrics({ index, middle, ring, pinky, thumb = 0.8, pinch, pinchMid, pinchHole, spread, indexFlex = 40 }) {
  return {
    extension: { thumb, index, middle, ring, pinky },
    fingers: {
      thumb: { flexionDeg: 20 },
      index: { flexionDeg: indexFlex },
      middle: { flexionDeg: 20 },
      ring: { flexionDeg: 20 },
      pinky: { flexionDeg: 20 },
    },
    pinch,
    pinchMid: pinchMid ?? pinch * 1.15,
    pinchHole,
    spread,
  };
}

function check(name, cond, detail) {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    console.log(`  ✗ ${name}  ${detail ?? ''}`);
  }
}

/* ---------- 1. 比 2 的手指：张开手不许抢走数字 ---------- */
{
  console.log('\n[1] 比数字 2（无名指小指收起）不应被判成张开手');
  const m = metrics({ index: 0.95, middle: 0.9, ring: 0.12, pinky: 0.1, thumb: 0.8, pinch: 1.3, pinchHole: 1.5, spread: 0.55, indexFlex: 8 });
  const s = scoreGestures(m, G);
  check('num_2 高于 open_palm', s.num_2 > s.open_palm,
    `num_2=${s.num_2.toFixed(2)} open=${s.open_palm.toFixed(2)}`);
  check('open_palm 被显著压制（< 0.45）', s.open_palm < 0.45, `open=${s.open_palm.toFixed(2)}`);
}

/* ---------- 2. 比心改成双手：单手永远不给 heart 分 ---------- */
{
  console.log('\n[2] 单手比心不再单独成立');
  const m = metrics({ index: 0.35, middle: 0.3, ring: 0.3, pinky: 0.3, pinch: 0.3, pinchMid: 0.09, pinchHole: 0.45, spread: 0.4, indexFlex: 55 });
  const s = scoreGestures(m, G);
  check('单手 heart 分为 0（改为帧级判定）', s.heart === 0, `heart=${s.heart}`);

  const aspect = 16 / 9;
  const pair = buildSyntheticHeartPair({ scale: 0.26, center: { x: 0.5, y: 0.4 }, aspect });
  const a = computeHandMetrics(pair[0].landmarks, aspect, G);
  const b = computeHandMetrics(pair[1].landmarks, aspect, G);
  const two = scoreTwoHandHeart(a, b, G);
  check('双手比心达到触发线', two >= G.heart.threshold, `pair=${two.toFixed(2)}`);

  // 双手离得远（各占画面一侧）→ 不算比心
  const far = buildSyntheticHeartPair({ scale: 0.24, center: { x: 0.5, y: 0.4 }, gapX: 0.16, aspect });
  const fa = computeHandMetrics(far[0].landmarks, aspect, G);
  const fb = computeHandMetrics(far[1].landmarks, aspect, G);
  check('两手离得远 → 不算比心', scoreTwoHandHeart(fa, fb, G) < G.heart.threshold * 0.5,
    `pair=${scoreTwoHandHeart(fa, fb, G).toFixed(2)}`);

  // 两只手各比一根手指（并排）→ 不算比心
  const oneA = buildSyntheticHand('num_1', { scale: 0.3, center: { x: 0.445, y: 0.7 }, aspect });
  const oneB = buildSyntheticHand('num_1', { scale: 0.3, center: { x: 0.555, y: 0.7 }, aspect });
  const na = computeHandMetrics(oneA, aspect, G);
  const nb = computeHandMetrics(oneB, aspect, G);
  check('双手各比 1 → 不算比心', scoreTwoHandHeart(na, nb, G) < G.heart.threshold,
    `pair=${scoreTwoHandHeart(na, nb, G).toFixed(2)}`);
}

/* ---------- 3. 真正的张开手仍然要能触发 ---------- */
{
  console.log('\n[3] 真正张开五指仍应触发');
  const m = metrics({ index: 1, middle: 1, ring: 1, pinky: 1, thumb: 0.95, pinch: 1.5, pinchHole: 2.2, spread: 0.95 });
  const s = scoreGestures(m, G);
  check('open_palm 最高', s.open_palm > s.fist,
    `open=${s.open_palm.toFixed(2)} fist=${s.fist.toFixed(2)}`);
  check('open_palm 达到触发线', s.open_palm >= G.open_palm.threshold, `open=${s.open_palm.toFixed(2)}`);
}

/* ---------- 4. 略微放松的张开手（手指微弯）不应被误杀 ---------- */
{
  console.log('\n[4] 手指微弯的张开手（放松状态）');
  const m = metrics({ index: 0.62, middle: 0.7, ring: 0.68, pinky: 0.6, thumb: 0.6, pinch: 1.05, pinchHole: 1.6, spread: 0.72 });
  const s = scoreGestures(m, G);
  check('open_palm 仍高于其它手势', s.open_palm > s.fist,
    `open=${s.open_palm.toFixed(2)}`);
  check('open_palm 达到触发线', s.open_palm >= G.open_palm.threshold * 0.9, `open=${s.open_palm.toFixed(2)}`);
}

/* ---------- 5. 真握拳不会被 pinchGuard 影响 ---------- */
{
  console.log('\n[5] 握拳判定不受影响');
  const m = metrics({ index: 0.1, middle: 0.1, ring: 0.1, pinky: 0.1, thumb: 0.2, pinch: 0.35, pinchHole: 0.6, spread: 0.3, indexFlex: 110 });
  const s = scoreGestures(m, G);
  check('fist 最高', s.fist > s.open_palm, `fist=${s.fist.toFixed(2)}`);
  check('fist 达到触发线', s.fist >= G.fist.threshold, `fist=${s.fist.toFixed(2)}`);
}

/* ---------- 6. 数字手势：按根数选中对应分数 ---------- */
{
  console.log('\n[6] 数字手势按下根数打分');
  const cases = [
    { n: 1, ext: { index: 1, middle: 0, ring: 0, pinky: 0 }, thumb: 0.85, flex: 8 },
    { n: 2, ext: { index: 1, middle: 1, ring: 0, pinky: 0 }, thumb: 0.85, flex: 8 },
    { n: 3, ext: { index: 1, middle: 1, ring: 1, pinky: 0 }, thumb: 0.85, flex: 8 },
    { n: 4, ext: { index: 1, middle: 1, ring: 1, pinky: 1 }, thumb: 0.15, flex: 8 },
    { n: 5, ext: { index: 1, middle: 1, ring: 1, pinky: 1 }, thumb: 0.9, flex: 8 },
    { n: 6, ext: { index: 0, middle: 0, ring: 0, pinky: 1 }, thumb: 0.85, flex: 108 },
  ];
  for (const c of cases) {
    const m = metrics({ ...c.ext, thumb: c.thumb, pinch: 1.4, pinchHole: 1.6, spread: 1.0, indexFlex: c.flex });
    const s = scoreGestures(m, G);
    const others = [1, 2, 3, 4, 5, 6].filter((k) => k !== c.n).map((k) => s[`num_${k}`]);
    check(`${c.n === 6 ? '六' : `比 ${c.n} 根手指`} → num_${c.n} 最高`, s[`num_${c.n}`] > Math.max(...others) - 0.001,
      `num=${[1, 2, 3, 4, 5, 6].map((k) => s[`num_${k}`].toFixed(2)).join('/')}`);
    check(`${c.n === 6 ? '六' : `比 ${c.n} 根手指`}达到触发线`, s[`num_${c.n}`] >= G.numbers.threshold, `score=${s[`num_${c.n}`].toFixed(2)}`);
  }
}

/* ---------- 7. 食指弯着的手势不许算成「比 1」 ---------- */
{
  console.log('\n[7] 食指弯着的手势不算数字 1');
  const m = metrics({ index: 0.05, middle: 0, ring: 0, pinky: 0, thumb: 0.5, pinch: 0.12, pinchMid: 0.1, pinchHole: 0.45, spread: 0.5, indexFlex: 84 });
  const s = scoreGestures(m, G);
  check('食指蜷曲时 num_1 被压低', s.num_1 < G.numbers.threshold * 0.5, `num_1=${s.num_1.toFixed(2)}`);
}

/* ---------- 8. 四指与五指靠拇指区分 ---------- */
{
  console.log('\n[8] 4 与 5 只差拇指');
  const base = { index: 1, middle: 1, ring: 1, pinky: 1, pinch: 1.4, pinchHole: 1.6, spread: 1.0, indexFlex: 8 };
  const tucked = scoreGestures(metrics({ ...base, thumb: 0.12 }), G);
  const spread = scoreGestures(metrics({ ...base, thumb: 0.92 }), G);
  check('拇指收起 → num_4', tucked.num_4 > tucked.num_5, `4=${tucked.num_4.toFixed(2)} 5=${tucked.num_5.toFixed(2)}`);
  check('拇指伸开 → num_5', spread.num_5 > spread.num_4, `4=${spread.num_4.toFixed(2)} 5=${spread.num_5.toFixed(2)}`);
  const mid = scoreGestures(metrics({ ...base, thumb: 0.46 }), G);
  check('拇指中间地带 4/5 不会同时高分（不会两个都触发）', mid.num_4 + mid.num_5 < 1.15 && Math.min(mid.num_4, mid.num_5) < 0.3,
    `4=${mid.num_4.toFixed(2)} 5=${mid.num_5.toFixed(2)}`);
}

/* ---------- 9. 「六」不许被认成 1 或张开手 ---------- */
{
  console.log('\n[9] 拇指 + 小指（中式六）不会被算成 1 或 5');
  const m = metrics({ index: 0, middle: 0, ring: 0, pinky: 1, thumb: 0.8, pinch: 1.1, pinchHole: 0.8, spread: 0.7, indexFlex: 108 });
  const s = scoreGestures(m, G);
  check('num_6 远高于 num_1', s.num_6 > s.num_1 + 0.4, `6=${s.num_6.toFixed(2)} 1=${s.num_1.toFixed(2)}`);
  check('num_6 远高于 num_5', s.num_6 > s.num_5 + 0.4, `6=${s.num_6.toFixed(2)} 5=${s.num_5.toFixed(2)}`);
  check('num_6 达到触发线', s.num_6 >= G.numbers.threshold, `6=${s.num_6.toFixed(2)}`);
  // 拇指没伸出来（收在掌心的六 = 小指孤零零）分数要掉下去，避免和「随便翘个小指」混淆
  const tucked = scoreGestures(metrics({ index: 0, middle: 0, ring: 0, pinky: 1, thumb: 0.15, pinch: 1.6, pinchHole: 1.2, spread: 0.6, indexFlex: 108 }), G);
  check('拇指收起时 num_6 掉到触发线以下', tucked.num_6 < G.numbers.threshold, `6=${tucked.num_6.toFixed(2)}`);
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exitCode = fail ? 1 : 0;
