(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /* 登录（账号密码） */
  document.querySelector('.tab[data-mode="pwd"]').click();
  await sleep(250);
  document.getElementById('acct').value = '13800138001';
  document.getElementById('pwd').value = 'edu123456';
  document.getElementById('loginForm').dispatchEvent(new Event('submit', { cancelable: true }));
  await sleep(1800);

  /* 切到「通用」模式（glm-4-flash，响应快），然后提问 */
  document.querySelector('#modelPick .model-menu button[data-model="通用"]').click();
  const t = document.getElementById('task');
  t.value = '给我一个初中语文《春》的课堂导入设计，三句话以内';
  t.dispatchEvent(new Event('input', { bubbles: true }));
  document.getElementById('composer').dispatchEvent(new Event('submit', { cancelable: true }));

  /* 等流式结束（真实时间，最多 90 秒） */
  const t0 = Date.now();
  let txt = '';
  while (Date.now() - t0 < 90000) {
    await sleep(300);
    const streaming = document.getElementById('composer').classList.contains('streaming');
    const bots = document.querySelectorAll('#chatScroll .msg.bot .md');
    txt = bots.length ? bots[bots.length - 1].innerText : '';
    if (!streaming && txt.length > 20) break;
  }

  const bots = document.querySelectorAll('#chatScroll .msg.bot .md');
  const last = bots.length ? bots[bots.length - 1] : null;
  return {
    elapsedMs: Date.now() - t0,
    streaming: document.getElementById('composer').classList.contains('streaming'),
    bubbles: document.querySelectorAll('#chatScroll .msg').length,
    answerChars: last ? last.innerText.length : 0,
    badge: document.getElementById('chatStatus').textContent,
    title: document.getElementById('chatTitle').textContent,
    mode: document.getElementById('modelLabel').textContent,
    answer: (last ? last.innerText : '').slice(0, 300)
  };
})()
