'use strict';
/**
 * CDP 驱动：用真实 Chrome（真实网络、真实时间）打开页面、执行一段自动化脚本、截图。
 * 用途：验证流式问答在真实浏览器里的表现（headless 的 --virtual-time-budget 会掐断流）。
 *
 * 用法：node cdp-check.js <url> <输出png> <自动化脚本js文件> [等待截图毫秒]
 * 自动化脚本需是一个「返回 Promise 的表达式」，结果会打印出来。
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CHROME = process.env.EC_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const TARGET_URL = process.argv[2];
const OUT_PNG = process.argv[3];
const SCRIPT_FILE = process.argv[4];

if (!TARGET_URL || !OUT_PNG || !SCRIPT_FILE) {
  console.log('用法：node cdp-check.js <url> <out.png> <automation.js>');
  process.exit(1);
}

const PORT = 9333 + Math.floor(Math.random() * 200);
/* EC_PROFILE_DIR：用固定 profile 跑，可跨两次运行保留 localStorage（验证「重进页面恢复上次任务」） */
const KEEP_PROFILE = !!process.env.EC_PROFILE_DIR;
const PROFILE = KEEP_PROFILE
  ? path.resolve(process.env.EC_PROFILE_DIR)
  : path.join(os.tmpdir(), 'ec-cdp-' + Date.now());
const expression = fs.readFileSync(SCRIPT_FILE, 'utf8');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForDevtools() {
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/json/version`);
      if (r.ok) return await r.json();
    } catch (e) { /* 还没起来 */ }
    await sleep(200);
  }
  throw new Error('Chrome 调试端口没有响应');
}

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
      }
    });
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(payload));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error('CDP 超时：' + method));
        }
      }, 300000);
    });
  }
}

(async () => {
if (!KEEP_PROFILE) fs.rmSync(PROFILE, { recursive: true, force: true });
  const chrome = spawn(CHROME, [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--no-first-run',
    '--no-default-browser-check',
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${PROFILE}`,
    '--window-size=1180,900',
    'about:blank'
  ], { stdio: 'ignore' });

  try {
    const version = await waitForDevtools();
    const ws = new WebSocket(version.webSocketDebuggerUrl);
    await new Promise((res, rej) => {
      ws.addEventListener('open', res);
      ws.addEventListener('error', () => rej(new Error('WebSocket 连接失败')));
    });
    const cdp = new CDP(ws);

    /* 先开空白页：可以「先写 cookie，再导航」，绕过 ngrok 免费版的一次性提示页 */
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });

    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Network.enable', {}, sessionId);

    const setCookie = (process.env.EC_SET_COOKIE || '').trim();
    if (setCookie) {
      for (const item of setCookie.split('||')) {
        const [pair, domain] = item.split('@');
        const i = pair.indexOf('=');
        const name = pair.slice(0, i).trim();
        const value = pair.slice(i + 1).trim();
        const host = (domain || '').trim() || new URL(TARGET_URL).hostname;
        try {
          await cdp.send('Network.setCookie', { name, value, domain: host, path: '/', secure: true, sameSite: 'None' }, sessionId);
          console.log(`已注入 cookie：${name} @ ${host}`);
        } catch (e) {
          console.log('注入 cookie 失败：' + e.message);
        }
      }
    }

    await cdp.send('Page.navigate', { url: TARGET_URL }, sessionId);
    await sleep(600);

    /* 等页面真正就绪：Node 侧重试轮询，避免 about:blank → 目标页跳转时"执行上下文被销毁" */
    const deadline = Date.now() + 90000;
    let ready = false;
    while (Date.now() < deadline) {
      try {
        const r = await cdp.send('Runtime.evaluate', {
          expression: `(document.readyState === 'complete') && !!(document.getElementById('loginForm') || document.getElementById('chatView') || document.querySelector('.tab'))`,
          returnByValue: true,
          timeout: 8000
        }, sessionId);
        if (r && r.result && r.result.value === true) { ready = true; break; }
      } catch (e) { /* 上下文还在切换，重试 */ }
      await sleep(500);
    }
    console.log(ready ? '页面已就绪' : '⚠ 页面 90 秒内未就绪，仍继续尝试');
    await sleep(400);

    const result = await cdp.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      timeout: 240000
    }, sessionId);

    if (result.exceptionDetails) {
      console.log('页面脚本报错：' + JSON.stringify(result.exceptionDetails).slice(0, 500));
    } else {
      console.log('页面返回：' + JSON.stringify(result.result.value, null, 2));
    }

    await sleep(300);
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
    fs.writeFileSync(OUT_PNG, Buffer.from(shot.data, 'base64'));
    console.log('截图已保存：' + OUT_PNG);

    ws.close();
  } catch (e) {
    console.error('CDP 失败：' + e.message);
    process.exitCode = 1;
  } finally {
    try { chrome.kill(); } catch (e) {}
    await sleep(300);
    if (!KEEP_PROFILE) { try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch (e) {} }
    process.exit(process.exitCode || 0);   /* 别让残留句柄把进程吊住 */
  }
})();
