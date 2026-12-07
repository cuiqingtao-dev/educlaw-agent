(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const q = (s, root) => (root || document).querySelector(s);
  const qa = (s, root) => [...(root || document).querySelectorAll(s)];
  const out = {};

  document.querySelector('.tab[data-mode="pwd"]').click();
  await sleep(260);
  document.getElementById('acct').value = '13800138001';
  document.getElementById('pwd').value = 'edu123456';
  document.getElementById('loginForm').dispatchEvent(new Event('submit', { cancelable: true }));
  let u = null;
  for (let i = 0; i < 40; i++) { await sleep(400); u = (window.__ecUser && window.__ecUser()) || null; if (u) break; }
  out.user = u ? u.name : null;
  await sleep(1500);

  /* ① 首页胶囊只剩三个（老师视角） */
  out.chips = qa('.chips .chip').filter((c) => !c.hidden).map((c) => c.textContent.trim());

  /* ② 点「生成 PPT」→ 工作台 */
  q('#chipPpt').click();
  await sleep(800);
  out.workbar = (q('.fx [data-fx="title"]') || {}).textContent || '';
  const form = q('.fx-form');
  form.querySelector('[name="topic"]').value = '光合作用';
  form.querySelector('[name="subject"]').value = '生物';
  form.querySelector('[name="pages"]').value = '4 页';
  form.querySelector('[name="theme"]').value = 'green';
  const t0 = Date.now();
  form.querySelector('[data-fx="run"]').click();
  let card = '', md = '';
  for (let i = 0; i < 300; i++) {
    await sleep(500);
    md = ((q('.fx-md') || {}).innerText || '').trim();
    card = ((q('.fx-dl') || {}).innerText || '').trim();
    const btn = q('.fx-form [data-fx="run"]');
    if (btn && !btn.disabled && q('.fx-dl-btn')) break;
    if (card && /失败/.test(card)) break;
  }
  out.ms = Date.now() - t0;
  out.mdChars = md.length;
  out.card = card.replace(/\s+/g, ' ');
  const link = q('.fx-dl-btn');
  out.downloadHref = link ? link.getAttribute('href') : '';
  out.downloadName = link ? link.getAttribute('download') : '';
  out.hasSlidesMarkup = /##|第\d页/.test(md);

  /* ③ 下载链接能不能真的取到文件 */
  if (out.downloadHref) {
    try {
      const r = await fetch(out.downloadHref);
      out.download = { status: r.status, type: r.headers.get('content-type'), bytes: (await r.blob()).size };
    } catch (e) { out.download = { error: String(e && e.message) }; }
  }
  if (q('.fx.on')) q('.fx.on [data-fx="close"]').click();
  await sleep(400);

  /* ④ Agent 自己调 make_ppt 工具 */
  document.getElementById('modelLabel').textContent = '通用';
  const task = document.getElementById('task');
  task.value = '帮我做一个关于「牛顿第一定律」的 PPT，4 页就够';
  task.dispatchEvent(new Event('input', { bubbles: true }));
  document.getElementById('composer').dispatchEvent(new Event('submit', { cancelable: true }));
  let tools = [], ans = '';
  for (let i = 0; i < 300; i++) {
    await sleep(500);
    tools = qa('#chatScroll .tool-step .ts-name').map((x) => x.textContent.trim());
    const bots = qa('#chatScroll .msg.bot .md');
    ans = bots.length ? bots[bots.length - 1].innerText.trim() : '';
    const streaming = document.getElementById('composer').classList.contains('streaming');
    if (!streaming && tools.length && ans.length > 30) break;
  }
  out.agentTools = [...new Set(tools)];
  out.agentLink = (q('#chatScroll .msg.bot .md a') || {}) ? q('#chatScroll .msg.bot .md a').getAttribute('href') : '';
  out.agentAnsHead = ans.slice(0, 80).replace(/\n+/g, ' | ');
  out.agentToolOk = qa('#chatScroll .tool-step.ok').length;

  out.ok = !!(out.user && out.chips.length === 3 && out.chips.indexOf('生成 PPT') >= 0 &&
    out.card.indexOf('PPTX 已生成') >= 0 && out.download && out.download.status === 200 &&
    out.agentTools.indexOf('make_ppt') >= 0);
  return out;
})()
