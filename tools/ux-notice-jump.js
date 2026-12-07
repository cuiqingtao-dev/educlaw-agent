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
  await sleep(1500);
  try { localStorage.setItem('educlaw.notices', '[]'); } catch (e) {}

  window.__ecFeature.open('lesson');
  await sleep(800);
  const form = q('.fx-form');
  form.querySelector('[name="topic"]').value = '济南的冬天';
  form.querySelector('[name="subject"]').value = '语文';
  form.querySelector('[name="grade"]').value = '初一';
  form.querySelector('[data-fx="run"]').click();
  let md = '';
  for (let i = 0; i < 400; i++) {
    await sleep(500);
    md = ((q('.fx-md') || {}).innerText || '').trim();
    const b = q('.fx-form [data-fx="run"]');
    if (b && !b.disabled && md.length > 150) break;
  }
  out.chars = md.length;
  if (q('.fx.on')) q('.fx.on [data-fx="close"]').click();
  await sleep(1200);

  out.notice = JSON.parse(localStorage.getItem('educlaw.notices') || '[]')[0] || null;
  window.__openDrawer('notices');
  await sleep(700);
  out.noticeRows = qa('#drawerBody .pn-row').map((r) => r.innerText.replace(/\s+/g, ' ').trim());
  const viewRow = qa('#drawerBody .pn-row').find((r) => /查看/.test(r.innerText));
  out.viewRowFound = !!viewRow;
  if (viewRow) {
    viewRow.click();
    for (let i = 0; i < 60; i++) { await sleep(300); if (qa('#chatScroll .msg').length >= 2) break; }
    await sleep(500);
  }
  out.jumped = {
    chatting: document.querySelector('.stage .col').classList.contains('chatting'),
    msgs: qa('#chatScroll .msg').length,
    title: (q('#chatTitle') || {}).textContent.slice(0, 26)
  };
  out.ok = !!(md.length > 150 && out.notice && out.notice.t === '教案已生成' && out.notice.a && out.notice.a.convId && out.jumped.msgs >= 2);
  return out;
})()
