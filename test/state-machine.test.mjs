/**
 * state-machine.test.mjs — 状态机行为回归测试（假时钟，无浏览器）
 * 运行：node tests/state-machine.test.mjs
 */
import { CONFIG } from '../js/config.js';
import { EventBus } from '../js/core/event-bus.js';
import { GestureStateMachine, MODES } from '../js/gesture-state-machine.js';

let clock = 0;
const now = () => clock;

function makeFrame(gesture, confidence = 0.9, center = { x: 0.5, y: 0.5 }) {
  return gesture
    ? { gesture, confidence, hand: { palmCenter: center, palmSize: 0.3 }, scores: {}, degraded: false }
    : { gesture: 'unknown', confidence: 0, hand: null, degraded: true };
}

function createHarness() {
  const bus = new EventBus();
  const sm = new GestureStateMachine({ bus, config: CONFIG.stateMachine, now });
  const events = { triggers: [], confirmed: [], modes: [] };
  bus.on('firework:triggered', (e) => events.triggers.push(e));
  bus.on('gesture:confirmed', (e) => events.confirmed.push(e));
  bus.on('mode:changed', (e) => events.modes.push(e));
  return { bus, sm, events };
}

function feed(sm, gesture, frames, { step = 33, confidence = 0.9 } = {}) {
  for (let i = 0; i < frames; i++) {
    clock += step;
    sm.update(makeFrame(gesture, confidence), clock);
  }
}

let pass = 0;
let fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name} ${extra}`); }
}

/* -------------------- 1. 确认需要连续帧，单帧抖动不触发 -------------------- */
{
  console.log('\n[1] 单帧抖动 / 连续确认');
  clock = 1000;
  const { sm, events } = createHarness();
  clock += 33; sm.update(makeFrame('heart'), clock);
  clock += 33; sm.update(makeFrame('unknown', 0.2), clock);
  clock += 33; sm.update(makeFrame('heart'), clock);
  check('两次孤立帧不触发', events.triggers.length === 0);

  feed(sm, 'heart', 10);
  check('连续 10 帧确认并触发一次', events.triggers.length === 1, `got ${events.triggers.length}`);
  check('触发手势为 heart', events.triggers[0]?.gesture === 'heart');

  feed(sm, 'heart', 30);
  check('保持同一手势不重复触发', events.triggers.length === 1, `got ${events.triggers.length}`);
}

/* -------------------- 2. 冷却与上升沿 -------------------- */
{
  console.log('\n[2] 冷却 + 上升沿');
  clock = 10000;
  const { sm, events } = createHarness();
  feed(sm, 'heart', 8);
  check('首次触发', events.triggers.length === 1);
  // 松开（出现 unknown）→ 重新武装，但冷却未结束
  feed(sm, null, 3, { step: 33 });
  feed(sm, 'heart', 8);
  check('冷却期内重复手势不触发', events.triggers.length === 1, `got ${events.triggers.length}`);
  clock += CONFIG.stateMachine.cooldown.heart + 100;
  feed(sm, 'heart', 10);
  check('冷却结束后可再次触发', events.triggers.length === 2, `got ${events.triggers.length}`);
}

/* -------------------- 3. 握拳 STOPPED → 手势恢复 -------------------- */
{
  console.log('\n[3] 握拳停止 + 手势恢复');
  clock = 20000;
  const { sm, events } = createHarness();
  feed(sm, 'fist', 8);
  check('进入 STOPPED', sm.mode === MODES.STOPPED, sm.mode);
  check('握拳本身不产生烟花', events.triggers.length === 0);

  feed(sm, 'open_palm', 6);
  check('未达到恢复帧数仍为 STOPPED', sm.mode === MODES.STOPPED, sm.mode);

  feed(sm, 'open_palm', 10);
  check('连续保持后恢复', sm.mode !== MODES.STOPPED, sm.mode);
  check('恢复后放了一次烟花', events.triggers.length === 1, `got ${events.triggers.length}`);
}

/* -------------------- 4. STOPPED → 离手超时恢复 -------------------- */
{
  console.log('\n[4] 握拳停止 + 离手超时恢复');
  clock = 30000;
  const { sm } = createHarness();
  feed(sm, 'fist', 8);
  check('进入 STOPPED', sm.mode === MODES.STOPPED);
  feed(sm, null, 40, { step: 100 }); // 4 秒无手
  check('离手 2.5s 后自动解除', sm.mode === MODES.IDLE, sm.mode);
}

/* -------------------- 5. 自动烟花 -------------------- */
{
  console.log('\n[5] 长时间无手 → 自动烟花');
  clock = 40000;
  const { sm, events } = createHarness();
  feed(sm, null, 60, { step: 100 }); // 6 秒无手
  check('进入 AUTO_FIRE', sm.mode === MODES.AUTO_FIRE, sm.mode);
  feed(sm, null, 60, { step: 100 });
  check('自动模式产生烟花', events.triggers.length >= 2, `got ${events.triggers.length}`);
  check('自动烟花来源标记正确', events.triggers.every((t) => t.source === 'auto'));

  feed(sm, 'heart', 10, { step: 33 });
  check('手势出现后立即退出自动模式', sm.mode !== MODES.AUTO_FIRE, sm.mode);
  check('用户手势产生烟花', events.triggers.some((t) => t.source === 'gesture'));
}

/* -------------------- 6. 暂停 -------------------- */
{
  console.log('\n[6] 暂停');
  clock = 60000;
  const { sm, events } = createHarness();
  sm.setPaused(true);
  feed(sm, 'heart', 20);
  check('暂停期间不触发', events.triggers.length === 0);
  sm.setPaused(false);
  feed(sm, 'heart', 10);
  check('恢复后可触发', events.triggers.length === 1);
}

/* -------------------- 7. 低帧率设备（CPU delegate / 老机器） -------------------- */
{
  console.log('\n[7] 低帧率下仍能确认（帧率自适应）');
  clock = 0;
  const { sm, events } = createHarness();

  // 8fps：每帧 125ms。旧实现要求窗口内 6 帧（260ms 窗口最多 3 帧）→ 永不触发
  feed(sm, 'heart', 12, { step: 125 });
  check('8fps 连续比心仍能触发', events.triggers.length === 1, `got ${events.triggers.length}`);

  // 5fps：每帧 200ms，窗口内只有 2~3 帧
  clock = 0;
  const h2 = createHarness();
  feed(h2.sm, 'open_palm', 8, { step: 200 });
  check('5fps 连续张手仍能触发', h2.events.triggers.length === 1, `got ${h2.events.triggers.length}`);

  // 高帧率下不应因此变得过于灵敏：单帧抖动依旧不触发
  clock = 0;
  const h3 = createHarness();
  clock += 16; h3.sm.update(makeFrame('fist'), clock);
  clock += 16; h3.sm.update(makeFrame('unknown', 0.1), clock);
  clock += 16; h3.sm.update(makeFrame('fist'), clock);
  check('60fps 下孤立帧仍不触发', h3.events.triggers.length === 0, `got ${h3.events.triggers.length}`);

  const snap = h3.sm.snapshot(clock);
  check('快照包含阻塞原因字段', 'blocked' in snap && 'inferFps' in snap);
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exitCode = fail ? 1 : 0;
