#!/usr/bin/env node
/**
 * 跨平台模型下载脚本（Windows / macOS / Linux 通用）
 *
 * 用法：
 *   node scripts/download-model.mjs            # 已存在且完整则跳过
 *   node scripts/download-model.mjs --force    # 强制重新下载
 *
 * 之所以不用 `mkdir -p && curl`，是因为 PowerShell 里 mkdir 与 curl 都是别名，
 * 行为与 bash 完全不同（curl 实际是 Invoke-WebRequest，不认 -L / -o）。
 */
import { createWriteStream, existsSync, statSync, mkdirSync, promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import https from 'node:https';
import http from 'node:http';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');

const URL_MODEL =
  'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';
const OUT = join(ROOT, 'models', 'hand_landmarker.task');
const MIN_BYTES = 5 * 1024 * 1024; // 完整模型约 7.5MB，低于 5MB 视为损坏
const force = process.argv.includes('--force');

const fmt = (n) => `${(n / 1048576).toFixed(1)} MB`;

function download(url, dest, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 5) return reject(new Error('重定向次数过多'));
    const mod = url.startsWith('https:') ? https : http;
    const req = mod.get(url, { headers: { 'User-Agent': 'gesture-fireworks/1.0' } }, (res) => {
      const { statusCode, headers } = res;
      if (statusCode >= 300 && statusCode < 400 && headers.location) {
        res.resume();
        return resolve(download(new URL(headers.location, url).toString(), dest, redirects + 1));
      }
      if (statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${statusCode} ${headers['status-message'] ?? ''}`.trim()));
      }
      const total = Number(headers['content-length'] ?? 0);
      let received = 0;
      let lastPrint = 0;
      const file = createWriteStream(dest);
      res.on('data', (chunk) => {
        received += chunk.length;
        const now = Date.now();
        if (now - lastPrint > 300 || received === total) {
          lastPrint = now;
          const pct = total ? ((received / total) * 100).toFixed(0) : '?';
          process.stdout.write(`\r  下载中 ${fmt(received)}${total ? ` / ${fmt(total)} (${pct}%)` : ''}   `);
        }
      });
      res.pipe(file);
      file.on('finish', () => file.close(() => resolve(received)));
      file.on('error', reject);
      res.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(60000, () => {
      req.destroy(new Error('连接超时（60s）'));
    });
  });
}

async function main() {
  console.log('手势烟花 · 模型准备');
  console.log('目标路径：', OUT);

  if (existsSync(OUT) && !force) {
    const size = statSync(OUT).size;
    if (size >= MIN_BYTES) {
      console.log(`✓ 模型已存在（${fmt(size)}），跳过下载。如需重新下载：node scripts/download-model.mjs --force`);
      return;
    }
    console.log(`! 现有文件只有 ${fmt(size)}，疑似下载不完整，重新下载…`);
  }

  mkdirSync(dirname(OUT), { recursive: true });
  console.log('  源地址：', URL_MODEL);

  const tmp = OUT + '.part';
  try {
    const bytes = await download(URL_MODEL, tmp);
    if (bytes < MIN_BYTES) throw new Error(`下载内容过小（${fmt(bytes)}），可能是错误页面`);
    await fs.rename(tmp, OUT);
    console.log(`\n✓ 完成：${OUT}（${fmt(bytes)}）`);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    console.error(`\n✗ 下载失败：${err.message}`);
    console.error('  可手动下载后放到 models/ 目录：');
    console.error('  ' + URL_MODEL);
    process.exitCode = 1;
  }
}

main();
