/**
 * calibrate.mjs — 手势判定校准脚本（Node 直接运行）
 *
 * 输出每种合成手势在多种旋转 / 缩放下的几何指标与评分，
 * 用于回归验证阈值是否仍然合理。运行：node tests/calibrate.mjs
 */
import { CONFIG } from '../js/config.js';
import { detectHand } from '../js/gesture-detector.js';
import { buildSyntheticHand } from '../js/mock-hand.js';

const cases = ['num_1', 'num_2', 'num_3', 'num_4', 'num_5', 'num_6', 'heart', 'open_palm', 'fist'];
const variants = [
  { rotationDeg: 0, scale: 0.36 },
  { rotationDeg: 18, scale: 0.3 },
  { rotationDeg: -22, scale: 0.42 },
];

const f = (v) => (typeof v === 'number' ? v.toFixed(2) : String(v));

let fails = 0;
for (const g of cases) {
  console.log(`\n=== ${g} ===`);
  for (const v of variants) {
    const landmarks = buildSyntheticHand(g, {
      ...v,
      center: { x: 0.5, y: 0.72 },
      aspect: 16 / 9,
    });
    const r = detectHand(landmarks, { aspect: 16 / 9, detectionScore: 0.96, config: CONFIG.gestures });
    // 「张开五指」与「数字 5」是同一手型，两者任意一个都算通过
    const aliasOk = g === 'open_palm' && r.gesture === 'num_5';
    const ok = r.gesture === g || aliasOk;
    if (!ok) fails++;
    const m = r.metrics;
    console.log(
      `${ok ? 'PASS' : 'FAIL'} rot=${v.rotationDeg} scale=${v.scale} -> ${r.gesture} conf=${f(r.confidence)}` +
      ` | palm=${f(m.palmSize)} pinch=${f(m.pinch)} hole=${f(m.pinchHole)} spread=${f(m.spread)}` +
      ` flex=[${f(m.fingers.index.flexionDeg)} ${f(m.fingers.middle.flexionDeg)}]` +
      ` ext=[${f(m.extension.thumb)} ${f(m.extension.index)} ${f(m.extension.middle)}]` +
      ` scores=${Object.entries(r.scores).map(([k, s]) => `${k}:${f(s)}`).join(' ')}`
    );
  }
}
console.log(`\nfails=${fails}`);
process.exit(fails ? 1 : 0);
