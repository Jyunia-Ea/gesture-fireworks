/**
 * ui.js — HUD / 控制栏 / 调试面板 / 提示与错误
 *
 * 只做"展示 + 转发动作"：不判断手势、不碰粒子系统，
 * 所有无法在 UI 内完成的动作都通过 actions 回调交给 main.js 编排。
 */

import { CONFIG } from './config.js';
import { EVENTS } from './core/event-bus.js';
import { describeGesture } from './gesture-detector.js';
import { clamp } from './core/math.js';

const MODE_LABEL = {
  IDLE: 'IDLE',
  CONFIRMING: 'CONFIRMING',
  COOLDOWN: 'COOLDOWN',
  STOPPED: 'STOPPED',
  AUTO_FIRE: 'AUTO_FIRE',
  ERROR: 'ERROR',
};

const MODE_TEXT = {
  IDLE: '待机',
  CONFIRMING: '确认中',
  COOLDOWN: '冷却中',
  STOPPED: '已停止',
  AUTO_FIRE: '自动烟花',
  ERROR: '异常',
};

/** 调试面板配置：路径 → 控件 */
const DEBUG_SCHEMA = [
  {
    title: '手势判定',
    items: [
      { path: 'gestures.minDetectionScore', label: '检测置信度下限', min: 0.3, max: 0.9, step: 0.01 },
      { path: 'gestures.lowConfidenceFloor', label: '手势置信度下限', min: 0.3, max: 0.9, step: 0.01 },
      { path: 'gestures.open_palm.minSpread', label: '张开 指尖张开度', min: 0.3, max: 1.2, step: 0.01 },
      { path: 'gestures.open_palm.perFingerMin', label: '张开 单指伸展下限', min: 0.2, max: 0.8, step: 0.01 },
      { path: 'gestures.open_palm.pinchGuardMin', label: '张开 捏合豁免阈值', min: 0.1, max: 0.8, step: 0.01 },
      { path: 'gestures.numbers.countLow', label: '数字 收指门限', min: 0.2, max: 0.6, step: 0.01 },
      { path: 'gestures.numbers.countHigh', label: '数字 伸指门限', min: 0.5, max: 0.9, step: 0.01 },
      { path: 'gestures.heart.gapMax', label: '比心 双手间距上限', min: 1.2, max: 6, step: 0.1 },
      { path: 'gestures.heart.tipMax', label: '比心 指尖贴合距离', min: 0.2, max: 1.5, step: 0.02 },
      { path: 'gestures.heart.indexFlexMin', label: '比心 食指拱起下限', min: 0, max: 40, step: 1 },
      { path: 'gestures.fist.maxExtension', label: '握拳 伸展上限', min: 0.1, max: 0.6, step: 0.01 },
    ],
  },
  {
    title: '确认与冷却',
    items: [
      { path: 'stateMachine.confirm.windowMs', label: '确认窗口 (ms)', min: 80, max: 800, step: 10 },
      { path: 'stateMachine.confirm.minFrames', label: '最少帧数', min: 2, max: 20, step: 1 },
      { path: 'stateMachine.confirm.voteRatio', label: '投票占比', min: 0.4, max: 1, step: 0.01 },
      { path: 'stateMachine.cooldown.heart', label: '双手比心冷却 (ms)', min: 300, max: 6000, step: 100 },
      { path: 'stateMachine.cooldown.num_6', label: '数字 6 冷却 (ms)', min: 300, max: 6000, step: 100 },
      { path: 'stateMachine.cooldown.open_palm', label: '张开冷却 (ms)', min: 500, max: 8000, step: 100 },
      { path: 'stateMachine.stop.recoverFrames', label: '停止恢复帧数', min: 4, max: 40, step: 1 },
      { path: 'stateMachine.autoFire.idleMs', label: '自动烟花触发 (ms)', min: 1500, max: 20000, step: 500 },
    ],
  },
  {
    title: '平滑与位置',
    items: [
      { path: 'smoothing.palm.minCutoff', label: '手掌平滑 截止频率', min: 0.3, max: 6, step: 0.1 },
      { path: 'smoothing.palm.beta', label: '手掌平滑 beta', min: 0, max: 0.2, step: 0.002 },
      { path: 'smoothing.landmark.minCutoff', label: '关键点 截止频率', min: 0.5, max: 10, step: 0.1 },
    ],
  },
  {
    title: '烟花物理',
    items: [
      { path: 'fireworks.gravity', label: '重力', min: 0, max: 8, step: 0.1 },
      { path: 'fireworks.drag', label: '空气阻力', min: 0, max: 2.5, step: 0.05 },
      { path: 'fireworks.heart.radius', label: '心形半径', min: 0.6, max: 4, step: 0.05 },
      { path: 'fireworks.ring.speed', label: '环形初速', min: 1, max: 10, step: 0.1 },
      { path: 'fireworks.burst.speed', label: '爆炸初速', min: 2, max: 12, step: 0.1 },
    ],
  },
  {
    title: '画质',
    items: [
      {
        path: 'quality.mode', label: '画质档位', type: 'select',
        options: [
          { value: 'high', label: '高（辉光 + 拖尾）' },
          { value: 'low', label: '低（省电）' },
        ],
      },
    ],
    toggles: [
      { path: 'ui.showLandmarks', label: '绘制手部关键点', onChange: (v) => window.__fw?.actions?.onToggleLandmarks?.(v) },
      { path: 'ui.haptic', label: '移动端震动反馈' },
      { path: 'fireworks.flash.enabled', label: '爆炸中心爆闪' },
      { path: 'fireworks.trails.enabled', label: '粒子拖尾' },
      { path: 'debug.logEvents', label: '事件总线日志' },
    ],
  },
];

function getByPath(obj, path) {
  return path.split('.').reduce((acc, k) => (acc == null ? acc : acc[k]), obj);
}

function setByPath(obj, path, value) {
  const keys = path.split('.');
  let cur = obj;
  for (let i = 0; i < keys.length - 1; i++) {
    cur = cur[keys[i]];
    if (!cur) return;
  }
  cur[keys[keys.length - 1]] = value;
}

export class UI {
  constructor({ config = CONFIG, bus, actions }) {
    this.config = config;
    this.bus = bus;
    this.actions = actions;

    this.el = {};
    this.hudTimer = 0;
    this.lastDetection = null;
    this.snapshot = null;
    this.perf = { renderFps: 0, frameMs: 0 };
    this.particles = null;
    this.cameraStats = null;
    this.previewReady = false;
    this.toastTimers = new Map();
    this._lastText = new Map();
  }

  mount() {
    this.hudHidden = false;
    const $ = (id) => document.getElementById(id);
    this.el = {
      gestureCard: $('gesture-card'),
      gestureIcon: $('gesture-icon'),
      gestureName: $('gesture-name'),
      gestureConf: $('gesture-conf'),
      gestureBar: $('gesture-bar-fill'),
      gestureHint: $('gesture-hint'),
      modePill: $('mode-pill'),
      statRender: $('stat-render'),
      statInfer: $('stat-infer'),
      statMs: $('stat-ms'),
      statParticles: $('stat-particles'),
      statCapacity: $('stat-capacity'),
      statDropped: $('stat-dropped'),
      statCooldown: $('stat-cooldown'),
      statLast: $('stat-last'),
      statStatus: $('stat-status'),
      previewBadge: $('preview-badge'),
      btnPause: $('btn-pause'),
      btnClear: $('btn-clear'),
      btnQuality: $('btn-quality'),
      btnLandmarks: $('btn-landmarks'),
      btnCamera: $('btn-camera'),
      btnDemo: $('btn-demo'),
      btnDebug: $('btn-debug'),
      btnDebugClose: $('btn-debug-close'),
      btnFullscreen: $('btn-fullscreen'),
      debugPanel: $('debug-panel'),
      debugBody: $('debug-body'),
      toasts: $('toasts'),
      errorCard: $('error-card'),
      errorTitle: $('error-title'),
      errorMessage: $('error-message'),
      errorHint: $('error-hint'),
      btnRetry: $('btn-retry'),
      btnMouseMode: $('btn-mouse-mode'),
      btnCpuRetry: $('btn-cpu-retry'),
      boot: $('boot'),
      bootStatus: $('boot-status'),
      btnStart: $('btn-start'),
      btnStartMouse: $('btn-start-mouse'),
      btnDemoHeart: $('btn-demo-heart'),
      btnDemoRing: $('btn-demo-ring'),
      btnDemoMulti: $('btn-demo-multi'),
      btnCopyConfig: $('btn-copy-config'),
    };

    this._bindControls();
    this._buildDebugPanel();
    this._bindBus();
    this._syncToggles();
  }

  _bindControls() {
    const a = this.actions;
    const on = (el, fn) => el?.addEventListener('click', (e) => { e.preventDefault(); fn(e); });

    on(this.el.btnPause, () => a.onTogglePause?.());
    on(this.el.btnClear, () => a.onClear?.());
    on(this.el.btnQuality, () => a.onToggleQuality?.());
    on(this.el.btnLandmarks, () => a.onToggleLandmarks?.());
    on(this.el.btnCamera, () => a.onRetakeCamera?.());
    on(this.el.btnDemo, () => a.onDemo?.(['num_1', 'num_3', 'num_4', 'num_5', 'num_6', 'heart'][Math.floor(Math.random() * 6)]));
    on(this.el.btnDebug, () => this.toggleDebug());
    on(this.el.btnDebugClose, () => this.toggleDebug(false));
    on(this.el.btnFullscreen, () => a.onToggleFullscreen?.());
    on(this.el.btnRetry, () => { this.hideError(); a.onRetakeCamera?.(true); });
    on(this.el.btnMouseMode, () => { this.hideError(); a.onMouseMode?.(); });
    // 无 GPU 加速 / 老驱动时的最快自救路径
    on(this.el.btnCpuRetry, () => {
      const url = new URL(location.href);
      url.searchParams.set('delegate', 'CPU');
      url.searchParams.set('autostart', '1');
      location.href = url.toString();
    });
    on(this.el.btnStart, () => a.onStart?.(true));
    on(this.el.btnStartMouse, () => a.onStart?.(false));
    on(this.el.btnDemoHeart, () => a.onDemo?.('heart'));
    on(this.el.btnDemoRing, () => a.onDemo?.('num_6'));
    on(this.el.btnDemoMulti, () => a.onDemo?.('open_palm'));

    on(this.el.btnCopyConfig, async () => {
      try {
        await navigator.clipboard.writeText(JSON.stringify(this.config, null, 2));
        this.toast('当前配置已复制到剪贴板', 'success');
      } catch {
        this.toast('复制失败：浏览器未授予剪贴板权限', 'warn');
      }
    });

    window.addEventListener('keydown', (e) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
      const k = e.key.toLowerCase();
      if (k === 'd') this.toggleDebug();
      else if (k === ' ') { e.preventDefault(); this.actions.onTogglePause?.(); }
      else if (k === 'c') this.actions.onClear?.();
      else if (k === 'l') this.actions.onToggleLandmarks?.();
      else if (k === 'q') this.actions.onToggleQuality?.();
      else if (k === 'h') this.toggleHud();
      else if (k === 'o') this.actions.onRetakeCamera?.();
      else if (k === 'p') this.actions.onRetakeCamera?.(true);
      else if (k === 'f') this.actions.onToggleFullscreen?.();
      else if (k >= '1' && k <= '6') this.actions.onDemo?.(`num_${k}`);
    });

    document.addEventListener('fullscreenchange', () => {
      if (this.el.btnFullscreen) {
        this.el.btnFullscreen.textContent = document.fullscreenElement ? '⤡' : '⛶';
      }
    });
  }

  _bindBus() {
    this.bus.on(EVENTS.GESTURE_DETECTED, (d) => { this.lastDetection = d; });
    this.bus.on(EVENTS.GESTURE_CONFIRMED, (d) => {
      this.flash(d.gesture);
      this.toast(`${describeGesture(d.gesture, this.config.ui).name} 已触发`, 'success', 1200);
    });
    this.bus.on(EVENTS.MODE_CHANGED, (d) => {
      if (d.to === 'AUTO_FIRE') this.toast('长时间无手，进入自动烟花模式', 'warn', 2000);
      if (d.to === 'STOPPED') this.toast('握拳已停止生成，张开手恢复', 'warn', 2400);
      if (d.from === 'STOPPED' && d.to === 'IDLE') this.toast('已解除停止模式', 'success', 1600);
    });
    this.bus.on(EVENTS.CAMERA_STATE, (s) => this._onCameraState(s));
  }

  _onCameraState({ state, resolution, elapsedMs, delegate }) {
    const badge = this.el.previewBadge;
    if (!badge) return;
    const map = {
      'requesting-permission': 'CAM · 申请权限',
      'camera-ready': 'CAM · 已连接',
      'loading-model': 'CAM · 加载模型',
      ready: 'CAM · 就绪',
      running: 'CAM · LIVE',
      paused: 'CAM · 已暂停',
      stopped: 'CAM · 已停止',
      error: 'CAM · 异常',
    };
    let label = map[state] ?? state;
    if (state === 'loading-model' && elapsedMs > 0) {
      label += ` ${Math.round(elapsedMs / 1000)}s${delegate ? ` · ${delegate}` : ''}`;
    }
    badge.textContent = label;
    badge.classList.toggle('live', state === 'running');

    // 启动页阶段的进度反馈
    const bootVisible = this.el.boot && !this.el.boot.classList.contains('hidden');
    if (bootVisible) {
      if (state === 'requesting-permission') this.setBootStatus('正在申请摄像头权限…');
      else if (state === 'camera-ready') this.setBootStatus('摄像头已连接，正在加载手势模型…');
      else if (state === 'loading-model') {
        const sec = Math.round((elapsedMs || 0) / 1000);
        let tail = '首次加载约 2~8 秒';
        if (sec >= 15 && delegate === 'CPU') tail = `已用 ${sec}s（CPU 模式，无显卡加速时属正常，请再等等）`;
        else if (sec >= 15) tail = '这台机器较慢，请再等等（也可点错误卡里的「改用 CPU 重试」）';
        else if (sec > 0) tail = `已用 ${sec}s…`;
        this.setBootStatus(`正在初始化手势模型（${delegate || 'GPU'}）… ${tail}`);
      }
      else if (state === 'ready') this.setBootStatus('模型就绪，正在启动推理…');
      else if (state === 'running') this.setBootStatus('');
    }
    if (state === 'running' && resolution) {
      badge.textContent = `CAM · LIVE ${resolution.width}×${resolution.height}`;
    }
  }

  /* ------------------------------ 启动与错误 ------------------------------ */

  setBootStatus(text) {
    if (this.el.bootStatus) this.el.bootStatus.textContent = text;
  }

  hideBoot() {
    this.el.boot?.classList.add('hidden');
  }

  showBoot() {
    this.el.boot?.classList.remove('hidden');
  }

  showError(err) {
    if (!err) return;
    const card = this.el.errorCard;
    if (!card) return;
    this.el.errorTitle.textContent = err.message || '发生错误';
    this.el.errorMessage.textContent = err.detail || `错误码：${err.code || 'UNKNOWN'}`;
    this.el.errorHint.textContent = err.hint || '';
    card.hidden = false;
  }

  hideError() {
    if (this.el.errorCard) this.el.errorCard.hidden = true;
  }

  toast(message, kind = 'info', duration = this.config.ui.toastMs) {
    const box = this.el.toasts;
    if (!box) return;
    const node = document.createElement('div');
    node.className = `toast ${kind}`;
    node.textContent = message;
    box.appendChild(node);
    // 最多保留 3 条
    while (box.children.length > 3) box.removeChild(box.firstChild);
    const timer = setTimeout(() => {
      node.style.opacity = '0';
      node.style.transform = 'translateY(6px)';
      node.style.transition = 'opacity .25s ease, transform .25s ease';
      setTimeout(() => node.remove(), 260);
    }, duration);
    this.toastTimers.set(node, timer);
  }

  /* ------------------------------ HUD ------------------------------ */

  setPaused(paused) {
    if (!this.el.btnPause) return;
    this.el.btnPause.classList.toggle('active', paused);
    this.el.btnPause.innerHTML = paused ? '<i>▶</i><span>继续</span>' : '<i>⏸</i><span>暂停</span>';
  }

  setQualityLabel(mode) {
    if (!this.el.btnQuality) return;
    this.el.btnQuality.innerHTML = `<i>◐</i><span>画质 ${mode === 'high' ? '高' : '低'}</span>`;
    this.el.btnQuality.classList.toggle('active', mode === 'high');
  }

  setLandmarksLabel(on) {
    if (!this.el.btnLandmarks) return;
    this.el.btnLandmarks.innerHTML = `<i>✋</i><span>关键点 ${on ? '开' : '关'}</span>`;
    this.el.btnLandmarks.classList.toggle('active', on);
  }

  _syncToggles() {
    this.setQualityLabel(this.config.quality.mode === 'low' ? 'low' : 'high');
    this.setLandmarksLabel(this.config.ui.showLandmarks);
  }

  /** 触发视觉反馈 */
  flash(gesture) {
    const card = this.el.gestureCard;
    if (card) {
      card.classList.remove('pulse', 'pulse-heart', 'pulse-open_palm', 'pulse-fist');
      // 强制重排以重启动画
      void card.offsetWidth;
      card.classList.add('pulse', `pulse-${gesture}`);
      setTimeout(() => card.classList.remove('pulse', `pulse-${gesture}`), 620);
    }
    if (this.config.ui.haptic && navigator.vibrate) {
      navigator.vibrate(gesture === 'fist' ? 40 : 18);
    }
  }

  updateHud({ snapshot, perf, particles, camera }) {
    if (snapshot) this.snapshot = snapshot;
    if (perf) this.perf = perf;
    if (particles) this.particles = particles;
    if (camera) this.cameraStats = camera;

    const d = this.lastDetection;
    const conf = d?.confidence ?? 0;
    const gesture = d?.gesture ?? 'unknown';
    const label = describeGesture(gesture, this.config.ui);

    this._setText(this.el.gestureName, label.name);
    this._setText(this.el.gestureIcon, label.icon);
    // 未触发时给出具体原因，避免"明明识别到了却没反应"的困惑
    const blocked = this.snapshot?.blocked;
    const BLOCK_HINT = {
      'low-confidence': '置信度偏低：把手再靠近一点、光线亮一点',
      'few-frames': '保持住，正在确认…',
      'short-hold': '保持住，正在确认…',
      mixed: '手势不太稳定：再定型一点',
      unknown: label.hint,
    };
    this._setText(this.el.gestureHint, BLOCK_HINT[blocked] ?? label.hint);
    this._setText(this.el.gestureConf, `${Math.round(clamp(conf, 0, 1) * 100)}%`);
    if (this.el.gestureBar) {
      this.el.gestureBar.style.width = `${clamp(conf, 0, 1) * 100}%`;
    }

    const snap = this.snapshot;
    if (snap) {
      const mode = snap.mode ?? 'IDLE';
      if (this.el.modePill) {
        this.el.modePill.dataset.mode = mode;
        const remain = snap.mode === 'COOLDOWN' && snap.nextReadyIn > 0
          ? ` ${(snap.nextReadyIn / 1000).toFixed(1)}s` : '';
        this.el.modePill.textContent = `${MODE_LABEL[mode] ?? mode}${remain}`;
      }
      this._setText(this.el.statStatus, `${MODE_TEXT[mode] ?? mode}${snap.paused ? '（已暂停）' : ''}`);
      this._setText(this.el.statCooldown, snap.nextReadyIn > 0 ? `${(snap.nextReadyIn / 1000).toFixed(1)} s` : '就绪');
      const last = snap.lastTrigger;
      const lastName = last
        ? `${describeGesture(last.gesture, this.config.ui).name}${last.source === 'auto' ? '(自动)' : ''}`
        : '--';
      this._setText(this.el.statLast, lastName);
    }

    this._setText(this.el.statRender, `${Math.round(this.perf.renderFps)}`);
    if (this.cameraStats?.simulated) {
      this._setText(this.el.statInfer, '模拟');
      this._setText(this.el.statMs, '--');
    } else {
      this._setText(this.el.statInfer, `${this.cameraStats?.fps ?? 0}`);
      this._setText(this.el.statMs, `${(this.cameraStats?.inferenceMs ?? 0).toFixed(1)} ms`);
    }

    if (this.particles) {
      this._setText(this.el.statParticles, `${this.particles.alive}`);
      this._setText(this.el.statCapacity, `${this.particles.activeLimit}`);
      this._setText(
        this.el.statDropped,
        `${this.particles.evicted} / ${this.particles.dropped}`
      );
    }
  }

  _setText(node, text) {
    if (!node) return;
    if (this._lastText.get(node) === text) return;
    this._lastText.set(node, text);
    node.textContent = text;
  }

  /* ------------------------------ 调试面板 ------------------------------ */

  /** 隐藏 / 显示右侧统计面板与手势卡（演示时想留干净画面） */
  toggleHud(force) {
    const on = typeof force === 'boolean' ? force : this.hudHidden === true;
    this.hudHidden = !on;
    const stats = document.getElementById('stats');
    const card = this.el?.gestureCard;
    if (stats) stats.style.visibility = on ? 'visible' : 'hidden';
    if (card) card.style.visibility = on ? 'visible' : 'hidden';
    return on;
  }

  toggleDebug(force) {
    const panel = this.el.debugPanel;
    if (!panel) return;
    const open = force ?? !panel.classList.contains('open');
    panel.classList.toggle('open', open);
    panel.setAttribute('aria-hidden', String(!open));
  }

  _buildDebugPanel() {
    const root = this.el.debugBody;
    if (!root) return;
    root.innerHTML = '';

    for (const group of DEBUG_SCHEMA) {
      const wrap = document.createElement('div');
      wrap.className = 'debug-group';
      const h3 = document.createElement('h3');
      h3.textContent = group.title;
      wrap.appendChild(h3);

      for (const item of group.items ?? []) {
        wrap.appendChild(this._buildControl(item));
      }
      for (const t of group.toggles ?? []) {
        wrap.appendChild(this._buildToggle(t));
      }
      root.appendChild(wrap);
    }
  }

  _buildControl(item) {
    const row = document.createElement('div');
    row.className = 'debug-row';
    const label = document.createElement('label');
    const name = document.createElement('span');
    name.textContent = item.label;
    const value = document.createElement('b');
    label.append(name, value);
    row.appendChild(label);

    const current = getByPath(this.config, item.path);

    if (item.type === 'select') {
      const select = document.createElement('select');
      for (const opt of item.options) {
        const o = document.createElement('option');
        o.value = opt.value;
        o.textContent = opt.label;
        select.appendChild(o);
      }
      select.value = String(current);
      select.addEventListener('change', () => {
        setByPath(this.config, item.path, select.value);
        this.actions.onQualityChange?.(select.value);
      });
      row.appendChild(select);
      row.style.gridTemplateColumns = '1fr';
      return row;
    }

    const input = document.createElement('input');
    input.type = 'range';
    input.min = String(item.min);
    input.max = String(item.max);
    input.step = String(item.step ?? 0.01);
    input.value = String(current ?? item.min);
    value.textContent = this._formatValue(current, item.step);

    input.addEventListener('input', () => {
      const v = parseFloat(input.value);
      setByPath(this.config, item.path, v);
      value.textContent = this._formatValue(v, item.step);
    });

    row.appendChild(input);
    return row;
  }

  _formatValue(v, step) {
    if (typeof v !== 'number') return String(v);
    const digits = step >= 1 ? 0 : step >= 0.1 ? 1 : step >= 0.01 ? 2 : 3;
    return v.toFixed(digits);
  }

  _buildToggle(item) {
    const wrap = document.createElement('label');
    wrap.className = 'debug-toggle';
    const span = document.createElement('span');
    span.textContent = item.label;
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = !!getByPath(this.config, item.path);
    input.addEventListener('change', () => {
      setByPath(this.config, item.path, input.checked);
      item.onChange?.(input.checked);
    });
    wrap.append(span, input);
    return wrap;
  }
}
