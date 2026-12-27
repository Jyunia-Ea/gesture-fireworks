/**
 * smoke.mjs — 用 CDP 驱动 headless Chromium 做端到端冒烟测试
 * 用法：node tests/smoke.mjs [url]
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const URL_ = process.argv[2] ?? 'http://localhost:8765/index.html?mock=1';
const PORT = 9333;

const chrome = spawn('/usr/local/bin/chromium', [
  '--headless=new',
  `--remote-debugging-port=${PORT}`,
  '--no-sandbox',
  '--disable-dev-shm-usage',
  '--enable-unsafe-swiftshader',
  '--use-angle=swiftshader',
  '--window-size=1440,900',
  '--hide-scrollbars',
  'about:blank',
], { stdio: ['ignore', 'pipe', 'pipe'] });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitDevtools() {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/version`);
      if (res.ok) return await res.json();
    } catch { /* 未就绪 */ }
    await sleep(250);
  }
  throw new Error('devtools not ready');
}

async function main() {
  await waitDevtools();
  const target = await (await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(URL_)}`, { method: 'PUT' })).json();
  const ws = new WebSocket(target.webSocketDebuggerUrl);

  let id = 0;
  const pending = new Map();
  const consoleLogs = [];
  const exceptions = [];
  const failedRequests = [];

  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const msgId = ++id;
    pending.set(msgId, { resolve, reject });
    ws.send(JSON.stringify({ id: msgId, method, params }));
  });

  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolve(msg.result);
      return;
    }
    if (msg.method === 'Runtime.consoleAPICalled') {
      const text = msg.params.args.map((a) => a.value ?? a.description ?? a.type).join(' ');
      consoleLogs.push({ type: msg.params.type, text });
    }
    if (msg.method === 'Runtime.exceptionThrown') {
      exceptions.push(msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text);
    }
    if (msg.method === 'Network.loadingFailed') {
      failedRequests.push(msg.params.errorText);
    }
  });

  await new Promise((r) => ws.addEventListener('open', r));
  await send('Runtime.enable');
  await send('Network.enable');
  await send('Page.enable');
  await sleep(1200);

  await send('Page.navigate', { url: URL_ });

  // 等待模块图（CDN 依赖）加载完成
  let ready = false;
  for (let i = 0; i < 40; i++) {
    await sleep(1000);
    const probe = await send('Runtime.evaluate', { expression: '!!window.__fw', returnByValue: true });
    if (probe.result.value) { ready = true; break; }
  }
  console.log('module graph ready:', ready, 'after ~' + (ready ? 'n' : '40') + 's');
  if (!ready) {
    const diag = await send('Runtime.evaluate', {
      expression: `({err: document.getElementById('error-message').textContent, res: performance.getEntriesByType('resource').length})`,
      returnByValue: true,
    });
    console.log('diag:', JSON.stringify(diag.result.value));
    throw new Error('app not booted');
  }

  const state1 = await send('Runtime.evaluate', {
    expression: `(() => {
      const app = window.__fw;
      app.start(true);
      return { ready: true, bootVisible: !document.getElementById('boot').classList.contains('hidden') };
    })()`,
    returnByValue: true,
  });
  console.log('boot:', JSON.stringify(state1.result.value));

  await sleep(7000);

  const stats = await send('Runtime.evaluate', {
    expression: `(() => {
      const app = window.__fw;
      const p = app.fireworks.getStats();
      return {
        alive: p.alive, capacity: p.capacity, bursts: p.bursts, spawned: p.spawned,
        mode: app.stateMachine.mode,
        renderFps: Math.round(app.renderFps),
        drawRange: app.fireworks.geometry.drawRange.count,
        pixelRatio: app.renderer.getPixelRatio(),
        canvas: [app.renderer.domElement.width, app.renderer.domElement.height],
        hudGesture: document.getElementById('gesture-name').textContent,
        hudParticles: document.getElementById('stat-particles').textContent,
        bootHidden: document.getElementById('boot').classList.contains('hidden'),
      };
    })()`,
    returnByValue: true,
  });
  console.log('runtime:', JSON.stringify(stats.result.value));

  await sleep(4000);
  const stats2 = await send('Runtime.evaluate', {
    expression: `(() => {
      const p = window.__fw.fireworks.getStats();
      return { alive: p.alive, bursts: p.bursts, mode: window.__fw.stateMachine.mode };
    })()`,
    returnByValue: true,
  });
  console.log('after 4s:', JSON.stringify(stats2.result.value));

  const shot = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync('/tmp/fireworks.png', Buffer.from(shot.data, 'base64'));

  // 采样画布中心亮度，确认有内容渲染
  const lum = await send('Runtime.evaluate', {
    expression: `(() => {
      const c = document.getElementById('scene');
      const gl = c.getContext('webgl2') || c.getContext('webgl');
      const w = 200, h = 120;
      const px = new Uint8Array(w*h*4);
      gl.readPixels((c.width-w)/2|0, (c.height-h)/2|0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
      let sum = 0, max = 0;
      for (let i = 0; i < px.length; i += 4) { const v = px[i]+px[i+1]+px[i+2]; sum += v; if (v > max) max = v; }
      return { avg: +(sum / (px.length/4) / 3).toFixed(2), max };
    })()`,
    returnByValue: true,
  });
  console.log('pixels:', JSON.stringify(lum.result.value));

  console.log('exceptions:', exceptions.length ? exceptions : 'none');
  const errors = consoleLogs.filter((l) => l.type === 'error');
  console.log('console errors:', errors.length ? errors.slice(0, 8) : 'none');
  const warnings = consoleLogs.filter((l) => l.type === 'warning').slice(0, 5);
  console.log('warnings:', warnings.length ? warnings : 'none');
  console.log('failed requests:', failedRequests.length ? failedRequests.slice(0, 5) : 'none');
  console.log('screenshot: /tmp/fireworks.png');

  ws.close();
  chrome.kill('SIGKILL');
}

main().catch((e) => {
  console.error('SMOKE FAILED', e);
  chrome.kill('SIGKILL');
  process.exit(1);
});
