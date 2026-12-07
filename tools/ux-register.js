(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const q = (s, root) => (root || document).querySelector(s);
  const qa = (s, root) => [...(root || document).querySelectorAll(s)];
  const out = {};
  const phone = '139' + String(Date.now()).slice(-8);

  /* ① 进注册页，检查老师字段是否已删除 */
  document.getElementById('toRegister').click();
  await sleep(700);
  document.querySelector('#regRoleGroup .role[data-role="老师"]').click();
  await sleep(400);
  const regView = document.getElementById('registerView');
  out.teacherFieldsGone = !q('#tSubject') && !q('#tGrade');
  out.visibleLabels = qa('#registerView label.f-label').filter((l) => l.offsetParent !== null).map((l) => l.textContent.trim());

  /* ② 真实注册一个老师账号（验证码走演示模式） */
  q('#regName').value = '张老师';
  q('#regSchool').value = '示例中学';
  q('#regPhone').value = phone;
  q('#regCodeBtn').click();
  let code = '';
  for (let i = 0; i < 30; i++) {
    await sleep(300);
    const sms = window.__lastSms;
    if (sms && sms.code) { code = String(sms.code); break; }
    const card = q('#smsStack .sms-body, #smsStack .sms-card');
    if (card) { const m = card.innerText.match(/(\d{6})/); if (m) { code = m[1]; break; } }
  }
  out.codeGot = !!code;
  q('#regCode').value = code;
  q('#regPwd').value = 'test123456';
  const pwd2 = q('#regPwd2');
  if (pwd2) { pwd2.value = 'test123456'; pwd2.dispatchEvent(new Event('input', { bubbles: true })); }
  const agree = q('#regAgree') || q('#registerView .agree input');
  if (agree) agree.checked = true;
  q('#registerView form').dispatchEvent(new Event('submit', { cancelable: true }));
  for (let i = 0; i < 40; i++) {
    await sleep(300);
    if (!document.getElementById('loginView').hidden) break;
  }
  out.registered = !document.getElementById('loginView').hidden;
  out.loginPhonePrefilled = (q('#phone') || {}).value || '';

  /* ③ 用新账号登录（走密码登录） */
  document.querySelector('.tab[data-mode="pwd"]').click();
  await sleep(300);
  q('#acct').value = phone;
  q('#pwd').value = 'test123456';
  document.getElementById('loginForm').dispatchEvent(new Event('submit', { cancelable: true }));
  let u = null;
  for (let i = 0; i < 40; i++) { await sleep(400); u = (window.__ecUser && window.__ecUser()) || null; if (u) break; }
  out.user = u ? { name: u.name, role: u.role, subject: u.subject, grade: u.grade } : null;
  await sleep(1500);

  /* ④ 应用中心 hero 不该出现年级/学科 */
  window.__openDrawer('apps');
  await sleep(900);
  out.appsHero = ((q('#drawerBody .pn-hero .ph-tx') || {}).innerText || '').replace(/\s+/g, ' ');
  out.appsHeroHasGrade = /语文|数学|初一|大[一二三四]|年级/.test(out.appsHero);
  window.__closeDrawer();
  await sleep(300);

  /* ⑤ 我的账号面板也不该有「任教/年级」行 */
  window.__openDrawer('account');
  await sleep(700);
  out.accountRows = qa('#drawerBody .kv').map((k) => k.innerText.replace(/\s+/g, ' ').trim());
  out.accountHasGradeRow = out.accountRows.some((r) => /任教|年级|学科/.test(r));

  /* ⑥ 教案工作台的年级标签也不该带「注册：xxx」 */
  window.__closeDrawer();
  await sleep(200);
  window.__ecFeature.open('lesson');
  await sleep(700);
  out.lessonGradeLabel = ((qa('.fx-form label').find((l) => /年级/.test(l.textContent)) || {}).textContent || '').trim();
  out.lessonGradeMarked = /注册/.test(q('.fx-form').innerText);
  if (q('.fx.on')) q('.fx.on [data-fx="close"]').click();

  out.ok = !!(out.teacherFieldsGone && out.registered && out.user && out.user.subject === undefined &&
    !out.appsHeroHasGrade && !out.accountHasGradeRow && out.lessonGradeLabel === '年级');
  out.testPhone = phone;
  return out;
})()
