const BASE = 'http://127.0.0.1:8787';
async function j(m, p, b) {
  const r = await fetch(BASE + p, { method: m, headers: { 'Content-Type': 'application/json' }, body: b ? JSON.stringify(b) : undefined });
  return { status: r.status, data: await r.json().catch(() => ({})) };
}
(async () => {
  const phone = '139' + String(Date.now()).slice(-8);
  const s1 = await j('POST', '/api/sms/send', { phone, purpose: 'register' });
  const code = (s1.data.devCode || s1.data.code || (s1.data.smsText || '').match(/(\d{6})/)?.[0]) + '';
  console.log('  验证码:', code || '(未拿到)', JSON.stringify(s1.data).slice(0, 100));
  const reg = await j('POST', '/api/register', { role: '老师', name: '新老师', school: '测试中学', phone, code, password: 'test123456' });
  console.log('  注册（无学科/年级）→ HTTP ' + reg.status + ' ' + JSON.stringify(reg.data).slice(0, 160));
  if (reg.data.user) {
    console.log('  user.subject=' + JSON.stringify(reg.data.user.subject) + '  user.grade=' + JSON.stringify(reg.data.user.grade));
    const login = await j('POST', '/api/login/password', { phone, password: 'test123456' });
    const me = await j('GET', '/api/me', null, login.data.token);
    console.log('  登录后 /api/me → ' + JSON.stringify((me.data.user || {}).subject) + ' / ' + JSON.stringify((me.data.user || {}).grade));
  }
})();
