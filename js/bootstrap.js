/**
 * bootstrap.js — 依赖加载引导（classic script，必须在任何 module 之前执行）
 *
 * 做三件事：
 *  1. 探测可用的 CDN（fastly.jsdelivr → unpkg → cdn.jsdelivr），注入 importmap。
 *     国内网络下 fastly.jsdelivr.net 常被拦，unpkg 往往可用；也可用 ?cdn=unpkg 手动指定。
 *  2. 动态加载 ./js/main.js（这样 importmap 一定先就位）。
 *  3. 看门狗：10s 内 window.__fw 未出现，就在页面上显示可执行的排障提示，
 *     而不是让用户对着白屏猜。
 */
(function () {
  'use strict';

  var THREE_VER = 'three@0.160.1';
  var MP_VER = '@mediapipe/tasks-vision@0.10.14';

  // 探测顺序：优先 fastly（全球 CDN），再 unpkg（国内可达性更好），最后 cdn.jsdelivr
  var BASES = [
    { key: 'fastly', url: 'https://fastly.jsdelivr.net/npm/' },
    { key: 'unpkg', url: 'https://unpkg.com/' },
    { key: 'jsdelivr', url: 'https://cdn.jsdelivr.net/npm/' },
  ];

  var params = new URLSearchParams(location.search);
  var forced = params.get('cdn'); // ?cdn=unpkg / fastly / jsdelivr，或完整 base URL

  function resolveForced() {
    if (!forced) return null;
    var hit = BASES.filter(function (b) { return b.key === forced; })[0];
    if (hit) return hit.url;
    if (/^https?:\/\//.test(forced)) return forced.replace(/\/?$/, '/');
    return null;
  }

  function probe(url, ms) {
    if (typeof fetch !== 'function' || typeof AbortController !== 'function') {
      return Promise.resolve(false);
    }
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, ms);
    return fetch(url + THREE_VER + '/package.json', {
      method: 'GET',
      signal: ctrl.signal,
      cache: 'force-cache',
      credentials: 'omit',
    })
      .then(function (res) { return res.ok; })
      .catch(function () { return false; })
      .then(function (ok) { clearTimeout(timer); return ok; });
  }

  function pickBase() {
    var f = resolveForced();
    if (f) return Promise.resolve(f);
    var i = 0;
    function next() {
      if (i >= BASES.length) return Promise.resolve(BASES[0].url);
      var base = BASES[i++].url;
      return probe(base, 2600).then(function (ok) { return ok ? base : next(); });
    }
    return next();
  }

  function setBootStatus(text) {
    var el = document.getElementById('boot-status');
    if (el) el.textContent = text;
  }

  function injectImportMap(base) {
    var map = {
      imports: {
        three: base + THREE_VER + '/build/three.module.js',
        'three/addons/': base + THREE_VER + '/examples/jsm/',
        '@mediapipe/tasks-vision': base + MP_VER + '/vision_bundle.mjs',
      },
    };
    var s = document.createElement('script');
    s.type = 'importmap';
    s.textContent = JSON.stringify(map);
    document.head.appendChild(s);
    // 供 config.js / camera.js 拼 wasmRoot 与远程模型地址
    window.__CDN_BASE__ = base;
  }

  function whenBodyReady(fn) {
    if (document.body) return fn();
    document.addEventListener('DOMContentLoaded', fn, { once: true });
  }

  function loadApp() {
    var s = document.createElement('script');
    s.type = 'module';
    s.src = './js/main.js';
    s.onerror = function () {
      showFatal(
        '主模块加载失败',
        '无法执行 ./js/main.js',
        '请确认文件完整（js/ 目录未被删改），并通过 http 服务器访问，而不是 file://。'
      );
    };
    s.async = true;
    (document.body || document.documentElement).appendChild(s);
  }

  function showFatal(title, message, hint) {
    var card = document.getElementById('error-card');
    var boot = document.getElementById('boot');
    if (boot) boot.classList.add('hidden');
    if (!card) {
      // 连 DOM 都没就绪时的兜底
      document.addEventListener('DOMContentLoaded', function () { showFatal(title, message, hint); });
      return;
    }
    var t = document.getElementById('error-title');
    var m = document.getElementById('error-message');
    var h = document.getElementById('error-hint');
    if (t) t.textContent = title;
    if (m) m.textContent = message;
    if (h) h.textContent = hint;
    card.hidden = false;
  }

  function watchdog() {
    var t0 = Date.now();
    var shownFatal = false;
    var timer = setInterval(function () {
      if (window.__fw) {
        clearInterval(timer);
        // 迟到但成功：把超时卡片收起来，别让用户以为坏了
        if (shownFatal) {
          var card = document.getElementById('error-card');
          if (card) card.hidden = true;
        }
        return;
      }
      var waited = Date.now() - t0;
      // 12s：只是慢（CDN / 弱网），给个软提示，不吓人
      if (waited > 12000 && !shownFatal) {
        setBootStatus('依赖加载较慢（可能是网络原因），仍在等待…');
      }
      // 25s：才算真的失败
      if (waited > 25000 && !shownFatal) {
        shownFatal = true;
        showFatal(
          '初始化超时（25 秒）',
          '依赖脚本未能完成加载，页面没有启动。',
          '依次检查：① 打开 http://localhost:8000/ ，不要用 file:// 双击；' +
          '② Network 面板看 jsDelivr / unpkg 是否被拦截（公司网 / 代理常见）；' +
          '③ 试试 http://localhost:8000/?cdn=unpkg ；' +
          '④ 控制台第一条红色报错通常就是原因。'
        );
      }
    }, 500);
  }

  whenBodyReady(function () { setBootStatus('正在检查依赖 CDN…'); });

  pickBase().then(function (base) {
    var host = base.replace('https://', '').split('/')[0];
    whenBodyReady(function () { setBootStatus('依赖源：' + host + '，正在加载…'); });
    injectImportMap(base);
    whenBodyReady(function () {
      loadApp();
      watchdog();
    });
  });
})();
