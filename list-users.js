'use strict';
/**
 * 打印数据库里已注册的账号（双击「查看账号.cmd」运行）
 * 只读：不会修改任何数据
 */
const path = require('node:path');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');

const dbFile = path.join(__dirname, 'data', 'educlaw.db');
if (!fs.existsSync(dbFile)) {
  console.log('还没有数据库文件（' + dbFile + '）。');
  console.log('先双击「启动EduClaw.cmd」，再到页面上注册一个账号。');
  process.exit(0);
}

const db = new DatabaseSync(dbFile);
const rows = db.prepare(
  `SELECT id, role, name, phone, school, subject, grade, class_name, student_no,
          status, created_at, last_login_at
   FROM users ORDER BY id`
).all();

console.log('=============== EduClaw 已注册账号 ===============');
if (!rows.length) {
  console.log('（数据库是空的，先去页面上注册一个账号）');
} else {
  for (const r of rows) {
    const extra = [];
    if (r.subject) extra.push('任教学科:' + r.subject);
    if (r.grade) extra.push((r.role === '老师' ? '任教年级:' : '年级:') + r.grade);
    if (r.class_name) extra.push('班级:' + r.class_name);
    if (r.student_no) extra.push('学号:' + r.student_no);
    console.log(
      `#${r.id}  [${r.role}]  ${r.name}  ${r.phone}  ${r.school}` +
      (extra.length ? '  ' + extra.join('  ') : '') +
      `  状态:${r.status === 'active' ? '正常' : r.status}` +
      `  注册于 ${r.created_at}` +
      (r.last_login_at ? `  最近登录 ${r.last_login_at}` : '  从未登录')
    );
  }
  const t = rows.filter((r) => r.role === '老师').length;
  console.log(`--------------- 共 ${rows.length} 个账号：老师 ${t} 位 · 学生 ${rows.length - t} 位`);
}
console.log('数据库文件：' + dbFile);
console.log('密码以 scrypt 加盐哈希存储，不保存明文。');
