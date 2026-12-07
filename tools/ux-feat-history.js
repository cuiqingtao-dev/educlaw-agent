(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const q = (s, root) => (root || document).querySelector(s);
  const qa = (s, root) => [...(root || document).querySelectorAll(s)];
  const out = {};
  const LSKEY = 'educlaw.notices';

  document.querySelector('.tab[data-mode="pwd"]').click();
  await sleep(260);
  document.getElementById('acct').value = '13800138001';
  document.getElementById('pwd').value = 'edu123456';
  document.getElementById('loginForm').dispatchEvent(new Event('submit', { cancelable: true }));
  let u = null;
  for (let i = 0; i < 40; i++) { await sleep(400); u = (window.__ecUser && window.__ecUser()) || null; if (u) break; }
  out.user = u ? u.name : null;
  await sleep(1500);
  try { localStorage.setItem(LSKEY, '[]'); } catch (e) {}

  async function gen(kind, vals, maxMs) {
    window.__ecFeature.open(kind);
    await sleep(800);
    const form = q('.fx-form');
    Object.keys(vals).forEach((k) => {
      const el = form.querySelector('[name="' + k + '"]');
      if (el) { el.value = vals[k]; el.dispatchEvent(new Event('input', { bubbles: true })); }
    });
    const t0 = Date.now();
    form.querySelector('[data-fx="run"]').click();
    let md = '', card = '';
    for (let i = 0; i < (maxMs || 300000) / 500; i++) {
      await sleep(500);
      md = ((q('.fx-md') || {}).innerText || '').trim();
      card = ((q('.fx-dl') || {}).innerText || '').trim();
      const btn = q('.fx-form [data-fx="run"]');
      if (btn && !btn.disabled && md.length > 150) break;
      if (card && /失败/.test(card)) break;
    }
    const state = (q('[data-fx="state"]') || {}).textContent || '';
    if (q('.fx.on')) q('.fx.on [data-fx="close"]').click();
    await sleep(500);
    return { ms: Date.now() - t0, chars: md.length, state: state, card: card.replace(/\s+/g, ' ') };
  }

  /* ① 教案 */
  out.lesson = await gen('lesson', { subject: '语文', topic: '春', grade: '初二' }, 240000);
  await sleep(1200);
  /* ② 导图 */
  out.mindmap = await gen('mindmap', { topic: '二叉树', subject: '信息技术', grade: '初二' }, 240000);
  await sleep(1200);
  /* ③ PPT */
  out.ppt = await gen('ppt', { topic: '牛顿第一定律', subject: '物理', grade: '初二', pages: '4 页' }, 300000);
  await sleep(1500);

  /* ④ 历史面板：三段生成会话应都出现，并带类型标签 */
  document.querySelector('.rail-btn[data-panel="newchat"]').click();
  for (let i = 0; i < 40; i++) { await sleep(300); if (q('.task-panel .tp-item')) break; }
  await sleep(800);
  out.history = qa('.task-panel .tp-item').map((x) => x.innerText.replace(/\s+/g, ' ').trim());
  out.kinds = qa('.task-panel .tp-kind').map((k) => k.textContent.trim());
  q('.task-panel [data-tp="close"]').click();
  await sleep(300);

  /* ⑤ 通知面板：应有 3 条，且带「查看 / 下载」标签 */
  out.notices = JSON.parse(localStorage.getItem(LSKEY) || '[]').map((n) => ({
    t: n.t, s: n.s, hasConv: !!(n.a && n.a.convId), hasUrl: !!(n.a && n.a.url), feature: n.a && n.a.feature
  }));
  window.__openDrawer('notices');
  await sleep(800);
  out.noticeTags = qa('#drawerBody .pn-row .tag').map((t) => t.textContent.trim());

  /* ⑥ 点第一条带「查看」的通知 → 应跳回那次对话 */
  const rows = qa('#drawerBody .pn-row');
  const jumpRow = rows.find((r) => /查看/.test(r.innerText));
  out.jumpFound = !!jumpRow;
  if (jumpRow) {
    jumpRow.click();
    for (let i = 0; i < 60; i++) { await sleep(300); if (qa('#chatScroll .msg').length >= 2) break; }
    await sleep(600);
    out.jumped = {
      chatting: document.querySelector('.stage .col').classList.contains('chatting'),
      msgs: qa('#chatScroll .msg').length,
      title: (q('#chatTitle') || {}).textContent.slice(0, 24),
      hasContent: ((q('#chatScroll .msg.bot .md') || {}).innerText || '').length > 50
    };
  }

  const kindsSet = out.kinds.join(',');
  out.ok = !!(out.user && out.lesson.chars > 150 && out.mindmap.chars > 100 && out.ppt.card.indexOf('PPTX 已生成') >= 0 &&
    kindsSet.indexOf('教案') >= 0 && kindsSet.indexOf('导图') >= 0 && kindsSet.indexOf('PPT') >= 0 &&
    out.notices.length >= 3 && out.notices.some((n) => n.hasUrl) && out.jumped && out.jumped.msgs >= 2);
  return out;
})()
