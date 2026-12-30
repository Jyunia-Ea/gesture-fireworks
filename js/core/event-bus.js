/**
 * event-bus.js — 极简发布/订阅总线
 *
 * 模块之间只通过事件通信：camera → stateMachine → fireworkSystem，
 * 任何模块都不持有另一个模块的内部对象，便于单元测试与替换。
 */
export class EventBus {
  constructor(options = {}) {
    this._map = new Map();       // type -> Set<listener>
    this._debug = options.debug ?? false;
    this._onError = options.onError ?? null;
  }

  on(type, handler) {
    if (typeof handler !== 'function') throw new TypeError('handler must be a function');
    let set = this._map.get(type);
    if (!set) {
      set = new Set();
      this._map.set(type, set);
    }
    set.add(handler);
    return () => this.off(type, handler);
  }

  once(type, handler) {
    const off = this.on(type, (payload) => {
      off();
      handler(payload);
    });
    return off;
  }

  off(type, handler) {
    const set = this._map.get(type);
    if (!set) return;
    set.delete(handler);
    if (set.size === 0) this._map.delete(type);
  }

  emit(type, payload) {
    if (this._debug) {
      // eslint-disable-next-line no-console
      console.debug('[bus]', type, payload);
    }
    const set = this._map.get(type);
    if (!set) return;
    // 复制一份，避免 handler 内部 off 导致遍历异常
    for (const handler of [...set]) {
      try {
        handler(payload);
      } catch (err) {
        // 单个订阅者异常不应中断其它订阅者
        if (this._onError) this._onError(err, type);
        // eslint-disable-next-line no-console
        console.error(`[bus] handler error on "${type}"`, err);
      }
    }
  }

  clear() {
    this._map.clear();
  }
}

/** 全系统事件名常量，避免字符串拼写错误 */
export const EVENTS = {
  CAMERA_READY: 'camera:ready',
  CAMERA_STATE: 'camera:state',
  HAND_FRAME: 'camera:frame',
  GESTURE_DETECTED: 'gesture:detected',
  GESTURE_CONFIRMED: 'gesture:confirmed',
  FIREWORK_TRIGGERED: 'firework:triggered',
  MODE_CHANGED: 'mode:changed',
  ERROR_OCCURRED: 'error:occurred',
  ERROR_CLEARED: 'error:cleared',
  STATS: 'stats:update',
};
