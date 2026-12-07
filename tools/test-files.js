const BASE = 'http://127.0.0.1:8787';
const tools = require('..\\tools');
const { DatabaseSync } = require('node:sqlite');
async function j(method, p, body, token) {
  const h = { 'Content-Type': 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + p, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json().catch(() => ({})) };
}
(async () => {
  const login = await j('POST', '/api/login/password', { phone: '13800138001', password: 'edu123456' });
  const token = login.data.token;
  const db = new DatabaseSync('D:\\Users\\崔庆涛\\Desktop\\EduClaw\\data\\educlaw.db');
  const ctx = { db, userPhone: '13800138001', role: '老师' };

  const r1 = await tools.run('list_courseware', {}, ctx);
  console.log('⑤ list_courseware → ' + r1.count + ' 份：' + r1.files.map((f) => f.name + '(' + f.chars + '字)').join('、'));

  const docx = r1.files.find((f) => /docx/.test(f.name));
  const r2 = await tools.run('read_courseware', { fileId: docx && docx.id }, ctx);
  console.log('   read_courseware → 《' + r2.name + '》' + r2.returned + '/' + r2.totalChars + ' 字');
  console.log('   正文片段：' + r2.text.replace(/\n/g, ' | ').slice(0, 70));

  const r3 = await tools.run('read_courseware', { fileId: docx && docx.id, offset: 10, maxChars: 20 }, ctx);
  console.log('   分片读取 → offset=10 返回 ' + r3.returned + ' 字，hasMore=' + r3.hasMore);

  const r4 = await tools.run('read_courseware', { fileId: 'f_not_exist' }, ctx);
  console.log('   错误处理 → ' + JSON.stringify(r4).slice(0, 60));

  /* 清理所有测试课件 */
  const list = await j('GET', '/api/files', null, token);
  for (const it of (list.data.items || [])) await j('DELETE', '/api/files?id=' + it.id, null, token);
  const after = await j('GET', '/api/files', null, token);
  console.log('⑥ 清理后剩余：' + (after.data.items || []).length + ' 份');
  db.close();
})();
