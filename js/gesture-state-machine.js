/**
 * gesture-state-machine.js — 带时间窗口、加权投票、冷却与模式切换的状态机
 *
 * 状态：IDLE / CONFIRMING / COOLDOWN / STOPPED / AUTO_FIRE / ERROR
 * 设计原则：
 *  - 只吃「手势结果」，只吐「事件」，绝不直接操作 Three.js 或 DOM；
 *  - 触发采用「上升沿 + 冷却」双保险：保持同一个手势不会每帧重复放烟花；
 *  - 时间全部来自注入的 now()，因此可以在 Node 中用假时钟做单元测试。
 */

import { EVENTS } from './core/event-bus.js';
import { rand } from './core/math.js';

export const MODES = {
  IDLE: 'IDLE',
  CONFIRMING: 'CONFIRMING',
  COOLDOWN: 'COOLDOWN',
  STOPPED: 'STOPPED',
  AUTO_FIRE: 'AUTO_FIRE',
  ERROR: 'ERROR',
};

export class GestureStateMachine {
  /**
   * @param {{bus:object, config:object, now?:()=>number}} deps
   */
  constructor({ bus, config, now = () => performance.now() }) {
    this.bus = bus;
    this.config = config;
    this.now = now;

    this.mode = MODES.IDLE;
    this.modeSince = now();
    this.window = [];              // [{t, gesture, confidence}]
    this.armed = {};               // 手势上升沿标记
    this.cooldownUntil = {};       // 手势冷却结束时间
    this.lastTrigger = null;

    this.lastHandAt = now();
    this.hasEverSeenHand = false;
    this.paused = false;
    this.error = null;

    this.stopConsecutive = 0;      // STOPPED 恢复计数
    this.stopRecoverAt = 0;
    this.autoNextAt = 0;
    this.consecutiveLow = 0;
    this.missedFrames = 0;
    this.stats = { frames: 0, confirmations: 0, triggers: 0, rejected: 0 };

    // 推理帧率估计：用于把"连续 N 帧"换算成与帧率无关的时间门槛。
    // 低帧率设备（CPU delegate / 老机器）若仍按 6 帧判定，260ms 窗口内根本凑不满，
    // 会表现为"手识别出来了但永远不放烟花"。
    this._lastUpdateAt = 0;
    this._frameDt = 1000 / 30;
    this._blocked = null;          // 未触发的原因，供 HUD 显示

    // 允许外部读取的最近一次手势结果
    this.latest = null;
  }

  /* ------------------------------- 公共接口 ------------------------------- */

  setPaused(paused) {
    this.paused = !!paused;
    if (this.paused) {
      this.window.length = 0;
      this._setMode(MODES.IDLE, 'paused');
    } else {
      this.lastHandAt = this.now();
      this.autoNextAt = 0;
    }
  }

  /**
   * 外部注入错误状态。注意：这里只切换模式，不再重复 emit error 事件，
   * 否则 main 的 ERROR_OCCURRED 监听会与 setError 形成回环。
   */
  setError(error) {
    this.error = error;
    if (error) {
      this._setMode(MODES.ERROR, error.code || 'error');
    } else {
      this._setMode(MODES.IDLE, 'error-cleared');
      this.bus?.emit(EVENTS.ERROR_CLEARED, null);
    }
  }

  reset() {
    this.window.length = 0;
    this.armed = {};
    this.cooldownUntil = {};
    this.stopConsecutive = 0;
    this.consecutiveLow = 0;
    this.lastTrigger = null;
    this._setMode(MODES.IDLE, 'reset');
  }

  /** 每帧驱动；result 来自 detector.detectHandFrame */
  update(result, timeMs = this.now()) {
    if (this.paused) return this.snapshot(timeMs);

    const frame = result ?? { gesture: 'unknown', confidence: 0, hand: null };
    this.latest = frame;
    this.stats.frames++;

    if (this._lastUpdateAt > 0) {
      const dt = timeMs - this._lastUpdateAt;
      if (dt > 0 && dt < 2000) this._frameDt = this._frameDt * 0.8 + dt * 0.2;
    }
    this._lastUpdateAt = timeMs;

    const hasHand = !!frame.hand;
    if (hasHand) {
      this.hasEverSeenHand = true;
      this.lastHandAt = timeMs;
      this.missedFrames = 0;
    } else {
      this.missedFrames++;
    }

    // ---------- 1. 采样入窗 ----------
    this._pushSample(frame, timeMs, hasHand);

    // ---------- 2. 广播原始检测（HUD 用） ----------
    this.bus?.emit(EVENTS.GESTURE_DETECTED, {
      gesture: frame.gesture,
      confidence: frame.confidence,
      scores: frame.scores ?? {},
      hand: frame.hand,
      metrics: frame.metrics,
      multiHand: frame.multiHand,
      degraded: frame.degraded,
      reason: frame.reason,
      timestamp: timeMs,
    });

    // ---------- 3. 手离开画面 ----------
    if (!hasHand) {
      this._handleHandLost(timeMs);
      return this.snapshot(timeMs);
    }

    // ---------- 4. 有手：退出自动模式 ----------
    if (this.mode === MODES.AUTO_FIRE) {
      this._setMode(MODES.IDLE, 'hand-returned');
      this.autoNextAt = 0;
    }

    // ---------- 5. STOPPED 的恢复判定 ----------
    if (this.mode === MODES.STOPPED) {
      this._handleStopRecovery(frame, timeMs);
      return this.snapshot(timeMs);
    }

    // ---------- 6. 确认 / 触发 ----------
    this._handleConfirmation(frame, timeMs);
    return this.snapshot(timeMs);
  }

  /** 供 UI/HUD 读取的不可变快照 */
  snapshot(timeMs = this.now()) {
    const cooldowns = {};
    let nextReadyIn = 0;
    for (const [g, until] of Object.entries(this.cooldownUntil)) {
      const remain = Math.max(0, until - timeMs);
      cooldowns[g] = remain;
      if (remain > 0) nextReadyIn = Math.max(nextReadyIn, remain);
    }
    return {
      mode: this.mode,
      modeSince: this.modeSince,
      candidate: this._peekCandidate(),
      windowFrames: this.window.length,
      cooldown: cooldowns,
      nextReadyIn,
      lastTrigger: this.lastTrigger,
      blocked: this._blocked,
      inferFps: Math.round(this.inferFps),
      confirmBudget: this._confirmBudget(),
      stopRecoverFrames: this.stopConsecutive,
      stopRecoverRequired: this.config.stop.recoverFrames,
      autoNextIn: this.mode === MODES.AUTO_FIRE ? Math.max(0, this.autoNextAt - timeMs) : 0,
      hasHand: timeMs - this.lastHandAt < 120,
      paused: this.paused,
      error: this.error,
      stats: { ...this.stats },
    };
  }

  /* ------------------------------- 内部实现 ------------------------------- */

  /** 当前推理帧率（EMA 估计） */
  get inferFps() {
    return this._frameDt > 0 ? Math.min(120, Math.max(1, 1000 / this._frameDt)) : 30;
  }

  /**
   * 与帧率无关的确认门槛。
   * 高帧率时保持「minFrames 帧」，低帧率时退化为「最短按住时长 minHoldMs」，
   * 否则 5fps 的设备永远凑不满 6 帧，手势识别得到但永远不触发。
   */
  _confirmBudget() {
    const cfg = this.config.confirm;
    const holdMs = cfg.minHoldMs ?? 200;
    const fps = this.inferFps;
    const framesByTime = Math.round((fps * holdMs) / 1000);
    const framesNeeded = Math.min(cfg.minFrames, Math.max(2, framesByTime));
    const windowMs = Math.max(cfg.windowMs, holdMs * 1.5);
    return { framesNeeded, windowMs, holdMs };
  }

  _pushSample(frame, timeMs, hasHand) {
    const cfg = this.config.confirm;
    const budget = this._confirmBudget();
    this.window.push({
      t: timeMs,
      gesture: hasHand ? frame.gesture : 'unknown',
      confidence: hasHand ? frame.confidence : 0,
    });
    // 淘汰过期 / 断档
    const cutoff = timeMs - budget.windowMs;
    while (this.window.length && this.window[0].t < cutoff) this.window.shift();
    if (this.window.length > 60) this.window.splice(0, this.window.length - 60);

    // 连续低置信度：清窗，避免"半举着的拳头"被慢慢凑够票数
    if (hasHand && frame.confidence < cfg.enterMinConfidence) {
      this.consecutiveLow++;
      if (this.consecutiveLow >= this.config.degrade.lowConfidenceFrames) this.window.length = 0;
    } else {
      this.consecutiveLow = 0;
    }

    // 上升沿：手离开画面即重新武装所有手势
    if (!hasHand) {
      for (const g of Object.keys(this.armed)) this.armed[g] = true;
    } else {
      for (const g of Object.keys(this.armed)) {
        if (g !== frame.gesture) this.armed[g] = true;
      }
    }
  }

  /** 加权投票：权重 = 置信度²，抑制低置信度帧的影响 */
  _vote() {
    const weights = new Map();
    let total = 0;
    for (const s of this.window) {
      if (!s.gesture || s.gesture === 'unknown') continue;
      const w = s.confidence * s.confidence;
      weights.set(s.gesture, (weights.get(s.gesture) ?? 0) + w);
      total += w;
    }
    if (!total) return { gesture: 'unknown', ratio: 0, total };
    let best = 'unknown';
    let bestW = 0;
    for (const [g, w] of weights) {
      if (w > bestW) { bestW = w; best = g; }
    }
    return { gesture: best, ratio: bestW / total, total };
  }

  _peekCandidate() {
    const v = this._vote();
    return v.total > 0 ? { gesture: v.gesture, ratio: v.ratio } : null;
  }

  _handleConfirmation(frame, timeMs) {
    const cfg = this.config.confirm;
    const budget = this._confirmBudget();
    const vote = this._vote();
    const same = this.window.filter((s) => s.gesture === vote.gesture && s.gesture !== 'unknown');
    const frames = same.length;
    // 该手势在窗口内已持续的时长（首末样本间隔）
    const span = frames >= 2 ? same[frames - 1].t - same[0].t : 0;

    const enoughFrames = frames >= budget.framesNeeded;
    const enoughHold = span >= budget.holdMs * 0.7;
    const enoughVote = vote.ratio >= cfg.voteRatio;
    const rawOk = frame.confidence >= cfg.enterMinConfidence && frame.gesture !== 'unknown';

    // 记录阻塞原因，HUD 据此提示用户（否则只看到"识别到了但没反应"）
    if (!rawOk) this._blocked = frame.gesture === 'unknown' ? 'unknown' : 'low-confidence';
    else if (!enoughFrames) this._blocked = 'few-frames';
    else if (!enoughHold) this._blocked = 'short-hold';
    else if (!enoughVote) this._blocked = 'mixed';
    else this._blocked = null;

    // 冷却期间保持 CONFIRMING 之外的提示，但不触发
    if (!(enoughFrames && enoughHold && enoughVote && rawOk)) {
      if (this.mode === MODES.CONFIRMING) this._setMode(MODES.IDLE, 'candidate-lost');
      else if (this.mode === MODES.COOLDOWN && this._anyCooldownActive(timeMs) === 0) {
        this._setMode(MODES.IDLE, 'cooldown-end');
      }
      if (this.mode === MODES.IDLE && this._anyCooldownActive(timeMs) > 0) {
        this._setMode(MODES.COOLDOWN, 'cooldown');
      }
      return;
    }

    const gesture = vote.gesture;

    if (this.armed[gesture] === false) {
      // 仍在使用同一个手势：只提示确认中，不重复触发
      if (this.mode !== MODES.CONFIRMING) this._setMode(MODES.CONFIRMING, `hold:${gesture}`);
      this.stats.rejected++;
      return;
    }

    const remaining = Math.max(0, (this.cooldownUntil[gesture] ?? 0) - timeMs);
    if (remaining > 0) {
      this._setMode(MODES.COOLDOWN, `cooldown:${gesture}`);
      this.stats.rejected++;
      return;
    }

    this._confirm(gesture, frame, timeMs);
  }

  _confirm(gesture, frame, timeMs) {
    const cd = this.config.cooldown[gesture] ?? 800;
    this.armed[gesture] = false;
    this.cooldownUntil[gesture] = timeMs + cd;
    this.window.length = 0;
    this.stats.confirmations++;

    this.bus?.emit(EVENTS.GESTURE_CONFIRMED, {
      gesture,
      confidence: frame.confidence,
      hand: frame.hand,
      timestamp: timeMs,
    });

    if (gesture === 'fist') {
      this._enterStop(timeMs);
      return;
    }

    this.lastTrigger = { gesture, timestamp: timeMs, source: 'gesture' };
    this.stats.triggers++;
    this.bus?.emit(EVENTS.FIREWORK_TRIGGERED, {
      gesture,
      source: 'gesture',
      position: frame.hand?.palmCenter ?? { x: 0.5, y: 0.5 },
      hand: frame.hand,
      scale: 1,
      timestamp: timeMs,
    });
    this._setMode(MODES.COOLDOWN, `trigger:${gesture}`);
  }

  _enterStop(timeMs) {
    this.armed.fist = false;
    this.stopConsecutive = 0;
    this.stopRecoverAt = 0;
    this._setMode(MODES.STOPPED, 'fist-confirmed');
    this.lastTrigger = { gesture: 'fist', timestamp: timeMs, source: 'gesture' };
  }

  _handleStopRecovery(frame, timeMs) {
    // 恢复条件一：手离开画面超过 handLostMs
    const cfg = this.config.stop;
    if (timeMs - this.lastHandAt > cfg.handLostMs) {
      this._setMode(MODES.IDLE, 'stop-timeout');
      this.stopConsecutive = 0;
      return;
    }

    const g = frame.gesture;
    if (g && g !== 'unknown' && g !== 'fist' && frame.confidence >= this.config.confirm.enterMinConfidence) {
      if (this.stopConsecutive === 0) this.stopRecoverAt = timeMs;
      this.stopConsecutive++;
      const heldLongEnough = timeMs - this.stopRecoverAt >= cfg.recoverWindowMs;
      if (this.stopConsecutive >= cfg.recoverFrames || heldLongEnough) {
        // 解除停止，并把当前手势当作恢复动作直接确认一次
        this.stopConsecutive = 0;
        this.armed[g] = true;
        this._setMode(MODES.IDLE, `recover:${g}`);
        this.bus?.emit(EVENTS.GESTURE_CONFIRMED, {
          gesture: g, confidence: frame.confidence, hand: frame.hand, timestamp: timeMs, recovered: true,
        });
        this.cooldownUntil[g] = timeMs + (this.config.cooldown[g] ?? 800);
        this.armed[g] = false;
        this.lastTrigger = { gesture: g, timestamp: timeMs, source: 'recover' };
        this.stats.triggers++;
        this.bus?.emit(EVENTS.FIREWORK_TRIGGERED, {
          gesture: g, source: 'recover', position: frame.hand?.palmCenter ?? { x: 0.5, y: 0.5 },
          hand: frame.hand, scale: 1, timestamp: timeMs,
        });
      }
    } else {
      this.stopConsecutive = 0;
    }

    // STOPPED 下仍然维护冷却提示
    if (this.mode === MODES.STOPPED && this._anyCooldownActive(timeMs) === 0 && this.stopConsecutive === 0) {
      // 保持 STOPPED，不改模式
    }
  }

  _handleHandLost(timeMs) {
    // STOPPED：超时自动恢复
    if (this.mode === MODES.STOPPED) {
      if (timeMs - this.lastHandAt > this.config.stop.handLostMs) {
        this._setMode(MODES.IDLE, 'hand-lost');
      }
      return;
    }

    if (this.mode === MODES.ERROR) return;

    const idle = timeMs - this.lastHandAt;
    if (idle >= this.config.autoFire.idleMs) {
      if (this.mode !== MODES.AUTO_FIRE) {
        this._setMode(MODES.AUTO_FIRE, 'idle');
        this._scheduleNextAuto(timeMs, true);
      }
      if (timeMs >= this.autoNextAt && this.autoNextAt > 0) {
        this._emitAutoFire(timeMs);
        this._scheduleNextAuto(timeMs, false);
      }
    } else if (this.mode === MODES.COOLDOWN && this._anyCooldownActive(timeMs) === 0) {
      this._setMode(MODES.IDLE, 'cooldown-end');
    } else if (this.mode === MODES.CONFIRMING) {
      this._setMode(MODES.IDLE, 'hand-lost');
    }
  }

  _scheduleNextAuto(timeMs, immediate) {
    const cfg = this.config.autoFire;
    const [a, b] = cfg.intervalMs;
    const gap = immediate ? Math.min(600, a) : rand(a, b);
    this.autoNextAt = timeMs + gap;
  }

  _emitAutoFire(timeMs) {
    const cfg = this.config.autoFire;
    const jitter = cfg.positionJitter;
    const payload = {
      gesture: 'auto',
      source: 'auto',
      position: {
        x: 0.5 + rand(-jitter, jitter),
        y: 0.42 + rand(-0.18, 0.12),
      },
      scale: rand(cfg.radiusScale[0], cfg.radiusScale[1]),
      timestamp: timeMs,
    };
    this.lastTrigger = { gesture: 'auto', timestamp: timeMs, source: 'auto' };
    this.stats.triggers++;
    this.bus?.emit(EVENTS.FIREWORK_TRIGGERED, payload);
  }

  _anyCooldownActive(timeMs) {
    let remain = 0;
    for (const until of Object.values(this.cooldownUntil)) {
      remain = Math.max(remain, until - timeMs);
    }
    return remain;
  }

  _setMode(next, reason) {
    if (this.mode === next) return;
    const from = this.mode;
    this.mode = next;
    this.modeSince = this.now();
    this.bus?.emit(EVENTS.MODE_CHANGED, { from, to: next, reason, timestamp: this.modeSince });
  }
}
