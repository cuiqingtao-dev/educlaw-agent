'use strict';
/**
 * EduClaw 本地服务
 * ---------------------------------------------------------------
 * 零依赖：只需要 Node.js（>= 22，内置 node:sqlite）
 * 职责：提供注册 / 登录 / 短信验证码 / 会话接口，账号数据存进本地 SQLite
 * 数据库文件：data/educlaw.db
 * 启动：双击「启动EduClaw.cmd」，或命令行 node server.js
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

/* ---------- 先加载 .env（必须在 require llm/sms 之前，它们启动时就读环境变量）----------
   规则：已存在的真实环境变量优先；支持 KEY=VALUE、# 注释、值可选引号 */
(function loadDotEnv() {
  const file = path.join(__dirname, '.env');
  if (!fs.existsSync(file)) return;
  let count = 0;
  try {
    const text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    for (const rawLine of text.split('\n')) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      let value = line.slice(eq + 1).trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      if (process.env[key] === undefined) {
        process.env[key] = value;
        count++;
      }
    }
    if (count) console.log(`[配置] 已从 .env 载入 ${count} 项环境变量`);
  } catch (e) {
    console.error('[配置] .env 读取失败：' + e.message);
  }
})();
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const sms = require('./sms');
const llm = require('./llm');
const tools = require('./tools');
const ppt = require('./ppt');

/* ============================== 配置 ============================== */
/* Render / Railway 等平台注入的是 PORT（不是 EC_PORT），两者都支持 */
const PORT = Number(process.env.EC_PORT || process.env.PORT || 8787);
const HOST = process.env.EC_HOST || '127.0.0.1';           /* 云端/容器里设 0.0.0.0 */
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = process.env.EC_DATA_DIR
  ? path.resolve(process.env.EC_DATA_DIR)
  : path.join(ROOT, 'data');                                /* 容器里挂卷到 /data */
const DB_FILE = path.join(DATA_DIR, 'educlaw.db');
/* 桌面上的单文件界面（双击它也能独立运行，只是没有数据库/真短信）；
   容器/云端可用 EC_DESKTOP_HTML 指定路径；部署包里界面通常与服务同目录 */
const DESKTOP_HTML = process.env.EC_DESKTOP_HTML
  ? path.resolve(process.env.EC_DESKTOP_HTML)
  : path.join(ROOT, '..', 'EduClaw.html');
/* 首页候选路径：优先环境变量/桌面版，其次同目录（部署包布局），最后 public/ */
const INDEX_CANDIDATES = [
  DESKTOP_HTML,
  path.join(ROOT, 'EduClaw.html'),
  path.join(ROOT, 'public', 'index.html')
];
/* 允许跨域的前端来源：留空=只允许同源；* = 任意；也可写多个域名逗号分隔 */
const CORS_ORIGIN = String(process.env.EC_CORS_ORIGIN || '').trim();
const TRUST_PROXY = /^(1|true|yes)$/i.test(String(process.env.EC_TRUST_PROXY || ''));

/* 问答限流：同一 IP 在时间窗内最多 N 次，保护云端 Key 不被刷 */
const CHAT_LIMIT = Number(process.env.EC_CHAT_LIMIT || 30);
const CHAT_WINDOW = Number(process.env.EC_CHAT_WINDOW_MS || 5 * 60 * 1000);
const chatHits = new Map();

const CODE_TTL = 5 * 60;            // 验证码有效期（秒）：5 分钟
const RESEND_COOLDOWN = 60;         // 同一手机号重发冷却（秒）
const MAX_CODE_TRIES = 5;           // 验证码最多试错次数
const MAX_PWD_TRIES = 5;            // 密码最多试错次数
const PWD_WINDOW = 10 * 60 * 1000;  // 密码试错窗口（毫秒）
const SESSION_TTL = 7 * 24 * 3600;  // 会话有效期（秒）：7 天

const PHONE_RE = /^1[3-9]\d{9}$/;
const SUBJECTS = ['语文', '数学', '英语', '物理', '化学', '生物', '历史', '地理', '政治', '信息技术', '体育', '音乐', '美术', '其他'];
const GRADES = [
  '一年级', '二年级', '三年级', '四年级', '五年级', '六年级',
  '初一', '初二', '初三',
  '高一', '高二', '高三',
  '大一', '大二', '大三', '大四'
];

/* ============================== 数据库 ============================== */
fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(DB_FILE);

db.exec(`
  PRAGMA journal_mode = WAL;

  CREATE TABLE IF NOT EXISTS users (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    phone         TEXT    NOT NULL UNIQUE,
    role          TEXT    NOT NULL,
    name          TEXT    NOT NULL,
    school        TEXT    NOT NULL,
    subject       TEXT,
    grade         TEXT,
    class_name    TEXT,
    student_no    TEXT,
    password_hash TEXT    NOT NULL,
    password_salt TEXT    NOT NULL,
    status        TEXT    NOT NULL DEFAULT 'active',
    created_at    TEXT    NOT NULL,
    last_login_at TEXT
  );

  CREATE TABLE IF NOT EXISTS sms_codes (
    phone      TEXT    NOT NULL,
    purpose    TEXT    NOT NULL,
    code       TEXT    NOT NULL,
    sent_at    INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    tries      INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (phone, purpose)
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token      TEXT    PRIMARY KEY,
    user_id    INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS conversations (
    id         TEXT PRIMARY KEY,
    user_phone TEXT,
    title      TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS messages (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    conv_id    TEXT NOT NULL,
    role       TEXT NOT NULL,
    content    TEXT NOT NULL,
    mode       TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages (conv_id);

  /* Agent 工具调用审计：谁、在哪个会话、调了什么工具、成功与否 */
  CREATE TABLE IF NOT EXISTS tool_calls (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    conv_id    TEXT,
    name       TEXT NOT NULL,
    args       TEXT,
    ok         INTEGER NOT NULL DEFAULT 1,
    result     TEXT,
    created_at TEXT NOT NULL
  );

  /* 课件库：上传的文件 + 抽取出来的正文（供 Agent 读取） */
  CREATE TABLE IF NOT EXISTS files (
    id         TEXT PRIMARY KEY,
    user_phone TEXT,
    orig_name  TEXT NOT NULL,
    mime       TEXT,
    size       INTEGER,
    text       TEXT,
    chars      INTEGER DEFAULT 0,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_files_user ON files (user_phone);

  /* 课程资料切块：上传时按 400~600 字自动切分入库，供检索与知识图谱抽取 */
  CREATE TABLE IF NOT EXISTS chunks (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    file_id    TEXT NOT NULL,
    user_phone TEXT,
    idx        INTEGER,
    text       TEXT NOT NULL,
    chars      INTEGER,
    kg_done    INTEGER DEFAULT 0,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_chunks_file ON chunks (file_id);
  CREATE INDEX IF NOT EXISTS idx_chunks_kg ON chunks (kg_done);

  /* 知识图谱：知识点节点 + 关系（包含 / 前置 / 相关） */
  CREATE TABLE IF NOT EXISTS kg_nodes (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_phone TEXT,
    file_id    TEXT,
    name       TEXT NOT NULL,
    kind       TEXT DEFAULT '概念',
    weight     INTEGER DEFAULT 1,
    created_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_kg_node ON kg_nodes (user_phone, name);
  CREATE TABLE IF NOT EXISTS kg_edges (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_phone TEXT,
    file_id    TEXT,
    a          TEXT NOT NULL,
    rel        TEXT NOT NULL,
    b          TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_kg_edge ON kg_edges (user_phone, a, rel, b);

  /* 班级：老师建班生成邀请码，学生凭码加入（学情看板按班级统计） */
  CREATE TABLE IF NOT EXISTS classes (
    id            TEXT PRIMARY KEY,
    teacher_phone TEXT,
    name          TEXT,
    code          TEXT,
    created_at    TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_classes_code ON classes (code);
  CREATE TABLE IF NOT EXISTS class_members (
    class_id      TEXT NOT NULL,
    student_phone TEXT NOT NULL,
    joined_at     TEXT NOT NULL,
    PRIMARY KEY (class_id, student_phone)
  );

  /* 答疑记录：老师只看到「问题 + 回答摘要 + 知识点」，完整对话不进这张表 */
  CREATE TABLE IF NOT EXISTS qa_log (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    msg_id        INTEGER NOT NULL,
    conv_id       TEXT,
    student_phone TEXT,
    question      TEXT NOT NULL,
    answer        TEXT,
    tags          TEXT,
    flag          TEXT,
    asked_at      TEXT NOT NULL,
    created_at    TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_qa_msg ON qa_log (msg_id);
  CREATE INDEX IF NOT EXISTS idx_qa_student ON qa_log (student_phone);
  CREATE INDEX IF NOT EXISTS idx_qa_time ON qa_log (asked_at);

  /* 三段式任务配置：一份资料对应「预习 / 课中 / 课后」三段任务 */
  CREATE TABLE IF NOT EXISTS task_configs (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_phone TEXT NOT NULL,
    file_id    TEXT NOT NULL,
    stages     TEXT NOT NULL,
    source     TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_task_file ON task_configs (user_phone, file_id);

  /* 我的成果：教案 / 课件统一存服务器，换页面、换设备都能看到 */
  CREATE TABLE IF NOT EXISTS works (
    id         TEXT PRIMARY KEY,
    user_phone TEXT NOT NULL,
    kind       TEXT NOT NULL,
    title      TEXT,
    payload    TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_works_user ON works (user_phone);
`);

/* ============================== 工具 ============================== */
const nowISO = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const str = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v));
const maskPhone = (p) => p.replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2');

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}
function newPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  return { salt, hash: hashPassword(password, salt) };
}
function verifyPassword(password, salt, hash) {
  const a = Buffer.from(hashPassword(password, salt), 'hex');
  const b = Buffer.from(hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/* 云端免费实例磁盘是临时的：库被清空时自动补两个演示账号，保证部署完立刻能登录 */
function seedDemoUsers() {
  try {
    const enabled = !/^(0|false|no)$/i.test(String(process.env.EC_SEED_DEMO || '1'));
    if (!enabled) return;
    const count = db.prepare('SELECT COUNT(*) AS c FROM users').get().c;
    if (count > 0) return;
    const demos = [
      { phone: '13800138001', role: '老师', name: '王小明', school: '第一实验中学', subject: '语文', grade: '初二', pass: 'edu123456' },
      { phone: '13800138002', role: '学生', name: '李小雨', school: '第二实验小学', grade: '初一', className: '3 班', pass: 'stu123456' }
    ];
    const ins = db.prepare(
      `INSERT INTO users (phone, role, name, school, subject, grade, class_name, student_no,
                          password_hash, password_salt, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`
    );
    for (const d of demos) {
      const { salt, hash } = newPassword(d.pass);
      ins.run(d.phone, d.role, d.name, d.school, d.subject || null, d.grade || null,
        d.className || null, null, hash, salt, nowISO());
    }
    console.log('[初始化] 库是空的，已写入演示账号：老师 13800138001/edu123456，学生 13800138002/stu123456');
  } catch (e) {
    console.error('[初始化] 演示账号写入失败：' + e.message);
  }
}

function publicUser(row) {
  if (!row) return null;  return {
    id: row.id,
    phone: row.phone,
    role: row.role,
    name: row.name,
    school: row.school,
    subject: row.subject,
    grade: row.grade,
    className: row.class_name,
    studentNo: row.student_no,
    createdAt: row.created_at,
    lastLoginAt: row.last_login_at
  };
}

function sendJSON(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}
function fail(res, status, code, error, field, extra) {
  sendJSON(res, status, Object.assign({ ok: false, code, error, field: field || null }, extra || {}));
}

function readJSON(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 64 * 1024) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      let raw = Buffer.concat(chunks).toString('utf8');
      /* 去掉可能存在的 BOM，避免 JSON.parse 报 invalid json */
      if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
      raw = raw.trim();
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (e) { reject(new Error('invalid json')); }
    });
    req.on('error', reject);
  });
}

/* ============================== 验证码 ============================== */
function sendCode(phone, purpose) {
  const now = Date.now();
  const row = db.prepare('SELECT sent_at FROM sms_codes WHERE phone = ? AND purpose = ?').get(phone, purpose);
  if (row && now - row.sent_at < RESEND_COOLDOWN * 1000) {
    const wait = Math.ceil((RESEND_COOLDOWN * 1000 - (now - row.sent_at)) / 1000);
    return { ok: false, status: 429, code: 'TOO_FREQUENT', error: `发送太频繁，请 ${wait} 秒后再试`, field: 'phone', retryAfter: wait };
  }
  const code = String(crypto.randomInt(100000, 1000000));
  db.prepare(
    `INSERT INTO sms_codes (phone, purpose, code, sent_at, expires_at, tries)
     VALUES (?, ?, ?, ?, ?, 0)
     ON CONFLICT(phone, purpose) DO UPDATE SET
       code = excluded.code, sent_at = excluded.sent_at, expires_at = excluded.expires_at, tries = 0`
  ).run(phone, purpose, code, now, now + CODE_TTL * 1000);

  /* 演示模式才把验证码打印到控制台；真实短信模式不落日志，避免泄露 */
  if (sms.config.mode === 'demo') {
    console.log(`[SMS] ${maskPhone(phone)} ${purpose} 验证码 ${code}（${CODE_TTL / 60} 分钟内有效）`);
  }
  return { ok: true, code };
}

function consumeCode(phone, purpose, input) {
  const row = db.prepare('SELECT * FROM sms_codes WHERE phone = ? AND purpose = ?').get(phone, purpose);
  if (!row) return { ok: false, code: 'CODE_REQUIRED', error: '请先获取验证码', field: 'code' };
  if (Date.now() > row.expires_at) {
    return { ok: false, code: 'CODE_EXPIRED', error: '验证码已过期（有效期 5 分钟），请重新获取', field: 'code' };
  }
  if (row.tries >= MAX_CODE_TRIES) {
    return { ok: false, code: 'CODE_LOCKED', error: '验证码错误次数过多，请重新获取', field: 'code' };
  }
  if (str(input) !== row.code) {
    db.prepare('UPDATE sms_codes SET tries = tries + 1 WHERE phone = ? AND purpose = ?').run(phone, purpose);
    const left = MAX_CODE_TRIES - row.tries - 1;
    return {
      ok: false,
      code: 'CODE_INVALID',
      error: left > 0 ? `验证码不正确，还可尝试 ${left} 次` : '验证码错误次数过多，请重新获取',
      field: 'code'
    };
  }
  db.prepare('DELETE FROM sms_codes WHERE phone = ? AND purpose = ?').run(phone, purpose);
  return { ok: true };
}

/* ============================== 会话 ============================== */
function createSession(userId) {
  const token = crypto.randomBytes(24).toString('hex');
  const now = Date.now();
  db.prepare('INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .run(token, userId, now, now + SESSION_TTL * 1000);
  return token;
}
function sessionOf(req) {
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
  if (!m) return null;
  const row = db.prepare('SELECT * FROM sessions WHERE token = ?').get(m[1].trim());
  if (!row) return null;
  if (Date.now() > row.expires_at) {
    db.prepare('DELETE FROM sessions WHERE token = ?').run(row.token);
    return null;
  }
  return row;
}

/* 密码试错限制（内存计数，重启后清零） */
const pwdAttempts = new Map();
function pwdGuard(phone) {
  const rec = pwdAttempts.get(phone);
  const now = Date.now();
  if (!rec || now - rec.first > PWD_WINDOW) return { locked: false };
  if (rec.count >= MAX_PWD_TRIES) {
    return { locked: true, wait: Math.ceil((PWD_WINDOW - (now - rec.first)) / 60000) };
  }
  return { locked: false, left: MAX_PWD_TRIES - rec.count };
}
function pwdMiss(phone) {
  const now = Date.now();
  const rec = pwdAttempts.get(phone);
  if (!rec || now - rec.first > PWD_WINDOW) pwdAttempts.set(phone, { count: 1, first: now });
  else rec.count++;
}
function pwdClear(phone) { pwdAttempts.delete(phone); }

/* ============================== 接口 ============================== */

/* 短信验证码：登录只发给已注册手机号，注册只发给未注册手机号 */
async function apiSmsSend(req, res) {
  const body = await readJSON(req);
  const phone = str(body.phone).trim();
  const purpose = body.purpose === 'register' ? 'register' : 'login';

  if (!PHONE_RE.test(phone)) return fail(res, 400, 'BAD_PHONE', '请输入正确的 11 位手机号', 'phone');

  const user = db.prepare('SELECT id, status FROM users WHERE phone = ?').get(phone);

  if (purpose === 'login') {
    if (!user) return fail(res, 404, 'NOT_REGISTERED', '该手机号尚未注册，请先注册', 'phone');
    if (user.status !== 'active') return fail(res, 403, 'ACCOUNT_DISABLED', '该账号已被禁用，无法登录', 'phone');
  } else {
    if (user) return fail(res, 409, 'PHONE_TAKEN', '该手机号已注册，请直接登录', 'phone');
  }

  const sent = sendCode(phone, purpose);
  if (!sent.ok) return fail(res, sent.status, sent.code, sent.error, sent.field, { retryAfter: sent.retryAfter });

  /* 真正下发短信：配好服务商就发到手机，没配就回落到演示模式 */
  const delivered = await sms.send(phone, sent.code);
  if (!delivered.ok) {
    /* 发送失败：作废这次验证码，避免用户白等 */
    db.prepare('DELETE FROM sms_codes WHERE phone = ? AND purpose = ?').run(phone, purpose);
    return fail(res, 502, 'SMS_SEND_FAILED', '短信发送失败，请稍后重试（' + (delivered.error || '未知错误') + '）', 'phone');
  }

  const payload = {
    ok: true,
    phone: maskPhone(phone),
    expiresIn: CODE_TTL,
    cooldown: RESEND_COOLDOWN,
    mode: delivered.demo ? 'demo' : 'real',
    provider: delivered.provider,
    providerLabel: (sms.PROVIDERS[delivered.provider] || {}).label || delivered.provider
  };
  /* 演示模式（或真发模式下开了调试预览）才把短信内容与验证码回给页面 */
  if (delivered.demo || sms.config.preview) {
    payload.devCode = sent.code;
    payload.smsText = delivered.smsText || ('【EduClaw】您的验证码是 ' + sent.code + '，5 分钟内有效。请勿泄露给他人。');
    payload.preview = !delivered.demo;
  }

  return sendJSON(res, 200, payload);
}

/* 注册：写入 users 表 */
async function apiRegister(req, res) {
  const body = await readJSON(req);
  const role = str(body.role);
  const name = str(body.name).trim();
  const school = str(body.school).trim();
  const phone = str(body.phone).trim();
  const password = str(body.password);
  const code = str(body.code).trim();

  if (!['老师', '学生'].includes(role)) return fail(res, 400, 'BAD_ROLE', '请选择身份（老师 / 学生）', 'role');
  if (name.length < 2 || name.length > 20) return fail(res, 400, 'BAD_NAME', '请输入 2-20 个字的真实姓名', 'name');
  if (school.length < 2 || school.length > 40) return fail(res, 400, 'BAD_SCHOOL', '请输入学校名称', 'school');
  if (!PHONE_RE.test(phone)) return fail(res, 400, 'BAD_PHONE', '请输入正确的 11 位手机号', 'phone');
  if (password.length < 6 || password.length > 64) return fail(res, 400, 'BAD_PASSWORD', '密码长度至少 6 位', 'password');

  /* 已注册的手机号禁止再次注册 */
  if (db.prepare('SELECT id FROM users WHERE phone = ?').get(phone)) {
    return fail(res, 409, 'PHONE_TAKEN', '该手机号已注册，请直接登录', 'phone');
  }

  const codeCheck = consumeCode(phone, 'register', code);
  if (!codeCheck.ok) return fail(res, 400, codeCheck.code, codeCheck.error, codeCheck.field);

  /* 老师不再填写任教学科 / 任教年级；学生仍需要年级与班级 */
  let subject = null, grade = null, className = null, studentNo = null;
  if (role === '老师') {
    subject = null;
    grade = null;
  } else {
    grade = str(body.grade).trim();
    className = str(body.className).trim();
    studentNo = str(body.studentNo).trim() || null;
    if (!GRADES.includes(grade)) return fail(res, 400, 'BAD_GRADE', '请选择所在年级', 'grade');
    if (!className || className.length > 20) return fail(res, 400, 'BAD_CLASS', '请填写班级，如「3 班」', 'className');
    if (studentNo && studentNo.length > 20) return fail(res, 400, 'BAD_STUDENT_NO', '学号最多 20 个字符', 'studentNo');
  }

  const { salt, hash } = newPassword(password);
  const info = db.prepare(
    `INSERT INTO users (phone, role, name, school, subject, grade, class_name, student_no,
                        password_hash, password_salt, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`
  ).run(phone, role, name, school, subject, grade, className, studentNo, hash, salt, nowISO());

  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid);
  console.log(`[注册] ${role} ${name} ${maskPhone(phone)} → 已写入数据库（id=${row.id}）`);

  return sendJSON(res, 201, { ok: true, user: publicUser(row) });
}

/* 账号密码登录：数据库里没有的账号一律拒绝 */
async function apiLoginPassword(req, res) {
  const body = await readJSON(req);
  const phone = str(body.phone).trim();
  const password = str(body.password);
  const wantRole = str(body.role).trim();

  if (!PHONE_RE.test(phone)) return fail(res, 400, 'BAD_PHONE', '请输入注册时使用的 11 位手机号', 'phone');
  if (password.length < 6) return fail(res, 400, 'BAD_PASSWORD', '密码至少 6 位', 'password');

  const guard = pwdGuard(phone);
  if (guard.locked) {
    return fail(res, 429, 'ACCOUNT_LOCKED', `密码错误次数过多，请 ${guard.wait} 分钟后再试`, 'password');
  }

  const user = db.prepare('SELECT * FROM users WHERE phone = ?').get(phone);
  if (!user) return fail(res, 404, 'NOT_REGISTERED', '该手机号尚未注册，请先注册', 'phone');
  if (user.status !== 'active') return fail(res, 403, 'ACCOUNT_DISABLED', '该账号已被禁用，无法登录', 'phone');

  if (!verifyPassword(password, user.password_salt, user.password_hash)) {
    pwdMiss(phone);
    const g = pwdGuard(phone);
    const left = g.locked ? 0 : (g.left || MAX_PWD_TRIES) - 1;
    return fail(res, 401, 'BAD_PASSWORD',
      left > 0 ? `密码不正确，还可尝试 ${left} 次` : '密码错误次数过多，请稍后再试', 'password');
  }
  if (wantRole && wantRole !== user.role) {
    return fail(res, 409, 'ROLE_MISMATCH', `该手机号注册身份是「${user.role}」，请选择对应身份登录`, 'role');
  }

  pwdClear(phone);
  initHistoryOnLogin(user);
  const stamp = nowISO();
  db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(stamp, user.id);
  user.last_login_at = stamp;

  const token = createSession(user.id);
  console.log(`[登录] ${user.role} ${user.name} ${maskPhone(phone)}（密码登录）`);
  return sendJSON(res, 200, { ok: true, token, user: publicUser(user) });
}

/* 短信验证码登录取：只允许已注册手机号 */
async function apiLoginSms(req, res) {
  const body = await readJSON(req);
  const phone = str(body.phone).trim();
  const code = str(body.code).trim();
  const wantRole = str(body.role).trim();

  if (!PHONE_RE.test(phone)) return fail(res, 400, 'BAD_PHONE', '请输入正确的 11 位手机号', 'phone');

  const user = db.prepare('SELECT * FROM users WHERE phone = ?').get(phone);
  if (!user) return fail(res, 404, 'NOT_REGISTERED', '该手机号尚未注册，请先注册', 'phone');
  if (user.status !== 'active') return fail(res, 403, 'ACCOUNT_DISABLED', '该账号已被禁用，无法登录', 'phone');

  const codeCheck = consumeCode(phone, 'login', code);
  if (!codeCheck.ok) return fail(res, 400, codeCheck.code, codeCheck.error, codeCheck.field);

  if (wantRole && wantRole !== user.role) {
    return fail(res, 409, 'ROLE_MISMATCH', `该手机号注册身份是「${user.role}」，请选择对应身份登录`, 'role');
  }

  initHistoryOnLogin(user);
  const stamp = nowISO();
  db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(stamp, user.id);
  user.last_login_at = stamp;

  const token = createSession(user.id);
  console.log(`[登录] ${user.role} ${user.name} ${maskPhone(phone)}（短信验证码）`);
  return sendJSON(res, 200, { ok: true, token, user: publicUser(user) });
}

/* 账号首次登录：把这个账号名下的历史会话清空，让每个人第一次进来都是干净的 */
function initHistoryOnLogin(user) {
  if (!user || user.last_login_at) return;
  try {
    const convIds = db.prepare('SELECT id FROM conversations WHERE user_phone = ?').all(user.phone).map((r) => r.id);
    if (!convIds.length) { console.log(`[首次登录] ${maskPhone(user.phone)} 没有历史，跳过`); return; }
    const stmtMsg = db.prepare('DELETE FROM messages WHERE conv_id = ?');
    const stmtTool = db.prepare('DELETE FROM tool_calls WHERE conv_id = ?');
    convIds.forEach((id) => { try { stmtMsg.run(id); } catch (e) {} try { stmtTool.run(id); } catch (e) {} });
    db.prepare('DELETE FROM conversations WHERE user_phone = ?').run(user.phone);
    console.log(`[首次登录] 已清空 ${maskPhone(user.phone)} 的 ${convIds.length} 段历史会话`);
  } catch (e) {
    console.error('[首次登录] 清理历史失败：' + e.message);
  }
}

/* 当前登录用户手机号（没登录返回 null） */
function currentPhone(req) {
  const s = sessionOf(req);
  if (!s) return null;
  const row = db.prepare('SELECT phone FROM users WHERE id = ?').get(s.user_id);
  return row ? row.phone : null;
}

async function apiMe(req, res) {
  const s = sessionOf(req);
  if (!s) return fail(res, 401, 'NO_SESSION', '登录状态已失效，请重新登录');
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(s.user_id);
  if (!user) return fail(res, 401, 'NO_SESSION', '账号不存在，请重新登录');
  return sendJSON(res, 200, { ok: true, user: publicUser(user) });
}

async function apiLogout(req, res) {
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
  if (m) db.prepare('DELETE FROM sessions WHERE token = ?').run(m[1].trim());
  return sendJSON(res, 200, { ok: true });
}

/* 只读统计：方便确认数据确实落库 */
async function apiStats(req, res) {
  const total = db.prepare('SELECT COUNT(*) AS c FROM users').get().c;
  const teachers = db.prepare("SELECT COUNT(*) AS c FROM users WHERE role = '老师'").get().c;
  const students = db.prepare("SELECT COUNT(*) AS c FROM users WHERE role = '学生'").get().c;
  return sendJSON(res, 200, { ok: true, total, teachers, students, db: 'sqlite', file: 'data/educlaw.db' });
}

/* 短信通道状态（不含密钥），给设置面板展示 */async function apiSmsStatus(req, res) {
  const c = sms.config;
  return sendJSON(res, 200, {
    ok: true,
    mode: c.mode,                       // real | demo
    provider: c.provider,               // aliyun | twilio | console
    providerLabel: (sms.PROVIDERS[c.provider] || {}).label || c.provider,
    preview: c.preview,
    fallbackReason: c.fallbackReason || '',
    detail: sms.describe(),
    codeTtlSeconds: CODE_TTL,
    resendCooldownSeconds: RESEND_COOLDOWN
  });
}

/* ============================== 问答（Agent） ============================== */

/* 模型通道探活：前端用来显示"模型就绪 / 未连接" */
async function apiChatStatus(req, res) {
  const p = await llm.probe();
  return sendJSON(res, 200, {
    ok: p.ok,
    reachable: p.ok,
    hasModel: p.hasModel !== false,
    provider: llm.config.provider,
    model: llm.config.model,
    modeModels: llm.config.modeModels || {},
    baseUrl: llm.config.baseUrl,
    detail: llm.describe(),
    models: (p.models || []).slice(0, 20),
    error: p.error || '',
    notes: p.ok && p.hasModel === false
      ? '模型 ' + llm.config.model + ' 不可用：请检查该模型是否需要充值/是否有权限'
      : (p.note || '')
  });
}

function ensureConversation(convId, userPhone, firstUserText) {
  const id = (typeof convId === 'string' && convId.length > 0 && convId.length <= 64)
    ? convId
    : 'c_' + crypto.randomBytes(8).toString('hex');
  const row = db.prepare('SELECT id FROM conversations WHERE id = ?').get(id);
  if (!row) {
    db.prepare('INSERT INTO conversations (id, user_phone, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, userPhone || null, niceTitle(firstUserText), nowISO(), nowISO());
  }
  return id;
}

/* 功能工作台会把内部提示词当第一条消息发过来，不能拿它当历史标题 */
function niceTitle(text) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (!t) return '新会话';
  const isPrompt = /^(你是|请你|请为|请根据|请以|请生成|请设计|帮我生成一份)/.test(t) ||
    /输出要求（严格遵守）|格式要求|只输出 JSON|不要任何开场白/.test(t);
  if (isPrompt) {
    /* 优先取书名号里的课题（《矩阵分解》），其次才取「」里的内容（课型等） */
    const m1 = t.match(/《([^》]{1,20})》/);
    const m2 = t.match(/「([^」]{1,20})」/);
    const m = [m1, m2].filter(Boolean)[0] || null;
    if (m) return '生成任务 · ' + m[1];
    if (/教案|教学设计/.test(t)) return '生成任务 · 教案';
    if (/PPT|课件|幻灯片/i.test(t)) return '生成任务 · 课件';
    if (/思维导图|导图|脑图/.test(t)) return '生成任务 · 导图';
    if (/练习|习题|出题/.test(t)) return '生成任务 · 练习';
    return '生成任务';
  }
  return t.slice(0, 40);
}

function saveMessage(convId, role, content, mode) {
  db.prepare('INSERT INTO messages (conv_id, role, content, mode, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(convId, role, String(content), mode || null, nowISO());
  db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(nowISO(), convId);
}

/* ============================== Agent 问答（带工具调用） ============================== */

const TOOL_MAX_STEPS = Number(process.env.EC_TOOL_MAX_STEPS || 3);   /* 一次提问内最多几轮工具调用 */
const ROLE_NAMES = ['老师', '学生'];

/* 工具调用审计入库 */
function auditToolCall(convId, name, args, ok, result) {
  try {
    db.prepare('INSERT INTO tool_calls (conv_id, name, args, ok, result, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(convId || null, String(name || ''), JSON.stringify(args || {}).slice(0, 2000),
        ok ? 1 : 0, JSON.stringify(result || {}).slice(0, 4000), nowISO());
  } catch (e) {
    console.error('[工具] 审计写入失败：' + e.message);
  }
}

/* 给前端展示的一句话摘要（不含大对象） */
function toolSummary(name, result) {
  if (!result) return '';
  if (result.error) return '失败：' + result.error;
  if (name === 'get_time') return result.text || '';
  if (name === 'calc') return '= ' + result.value;
  if (name === 'query_db') return '返回 ' + result.rowCount + ' 行';
  if (name === 'search_messages') return '命中 ' + result.hits + ' 条';
  return '完成';
}

/**
 * 问答主流程（Agent 循环）
 *   1. 让模型决策：直接答 or 调工具
 *   2. 需要工具 → 服务端执行 → 结果回喂 → 再来一轮（最多 TOOL_MAX_STEPS 轮）
 *   3. 模型给出最终回答 → 分片流式推给前端
 * SSE 事件：{conversationId/model/tools} → {tool_call}* → {tool_result}* → {delta}* → {done}
 */
async function apiChat(req, res) {
  const body = await readJSON(req);
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const lastUser = [...messages].reverse().find((m) => m && m.role === 'user');
  if (!lastUser || !String(lastUser.content || '').trim()) {
    return fail(res, 400, 'EMPTY_MESSAGE', '请先输入要问的内容', 'message');
  }

  const session = sessionOf(req);
  const userRow = session ? db.prepare('SELECT phone, role FROM users WHERE id = ?').get(session.user_id) : null;
  const userPhone = userRow ? userRow.phone : null;
  const effectiveRole = ROLE_NAMES.includes(body.role) ? body.role : ((userRow && userRow.role) || '老师');
  const convId = ensureConversation(body.conversationId, userPhone, String(lastUser.content).trim());

  /* 先落库用户消息，模型挂了也不丢提问 */
  saveMessage(convId, 'user', String(lastUser.content).trim(), body.mode || null);

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  const send = (obj) => { try { res.write('data: ' + JSON.stringify(obj) + '\n\n'); } catch (e) {} };
  let aborted = false;
  res.on('close', () => { aborted = true; });

  send({
    conversationId: convId,
    model: llm.config.model,
    tools: tools.list().map((t) => t.name)
  });

  const ctx = { db, role: effectiveRole, userPhone, convId, dataDir: DATA_DIR, origin: originOf(req) };
  const convo = messages
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant'))
    .map((m) => ({ role: m.role, content: String(m.content || '') }));

  let finalText = '';
  let usedTools = 0;

  for (let step = 1; step <= TOOL_MAX_STEPS && !aborted; step++) {
    let plan;
    try {
      plan = await llm.planStep({ messages: convo, tools: tools.defs, mode: body.mode, role: effectiveRole });
    } catch (e) {
      console.error('[Agent] 规划失败：' + e.message);
      send({ error: '模型调用失败：' + e.message });
      break;
    }

    if (!plan.toolCalls.length) { finalText = plan.content || ''; break; }

    /* 回放模型的工具请求，再逐个执行 */
    convo.push({ role: 'assistant', content: plan.content || '', tool_calls: plan.toolCalls });

    for (const tc of plan.toolCalls) {
      if (aborted) break;
      const name = (tc.function && tc.function.name) || '';
      let args = {};
      try { args = JSON.parse((tc.function && tc.function.arguments) || '{}'); }
      catch (e) { args = {}; }

      send({ tool_call: { id: tc.id, name, args } });
      const result = await tools.run(name, args, ctx);
      const ok = !(result && result.error);
      usedTools++;
      auditToolCall(convId, name, args, ok, result);
      send({
        tool_result: {
          id: tc.id, name, ok,
          summary: toolSummary(name, result),
          preview: JSON.stringify(result).slice(0, 500)
        }
      });
      console.log(`[工具] ${convId} ${name} ${JSON.stringify(args).slice(0, 80)} → ${ok ? 'OK' : 'FAIL'}`);
      convo.push({ role: 'tool', tool_call_id: tc.id, name, content: JSON.stringify(result).slice(0, 4000) });
    }
  }

  /* 工具轮次用尽 / 规划出错：带着已有结果让模型收个尾（不再给工具） */
  if (!finalText && !aborted) {
    try {
      const wrap = await llm.planStep({ messages: convo, tools: [], mode: body.mode, role: effectiveRole });
      finalText = wrap.content || '';
      if (finalText) console.log(`[Agent] ${convId} 收尾回答 ${finalText.length} 字`);
    } catch (e) {
      console.error('[Agent] 收尾失败：' + e.message);
    }
  }

  /* 还是空：换「通用」模型把最后一句重答一次（思考型模型偶发只吐 reasoning、content 为空） */
  if (!finalText && !aborted) {
    try {
      const lastUser = [...convo].reverse().find((m) => m && m.role === 'user');
      const simple = lastUser
        ? [{ role: 'user', content: String(lastUser.content) + '\n\n（请直接给出完整答案，不要输出思考过程）' }]
        : convo.slice(-2);
      const retry = await llm.planStep({ messages: simple, tools: [], mode: '通用', role: effectiveRole });
      finalText = retry.content || '';
      if (finalText) console.log(`[Agent] ${convId} 空答案已用通用模型重答 ${finalText.length} 字`);
    } catch (e) {
      console.error('[Agent] 通用模型重答失败：' + e.message);
    }
  }

  if (!finalText && !aborted) {
    finalText = '这次没能生成出内容。原因通常是免费模型（glm-4.5-flash）把额度都用在"思考"上了。\n\n' +
      '**建议**：把输入框右边的「专家」换成「通用」再问一次，或者点消息下面的「重新生成」。';
  }

  /* 分片推送，保持"逐字出现"的体验 */
  if (finalText && !aborted) {
    const SIZE = 24;
    for (let i = 0; i < finalText.length && !aborted; i += SIZE) {
      send({ delta: finalText.slice(i, i + SIZE) });
      await new Promise((r) => setTimeout(r, 8));
    }
  }

  send({ done: true, aborted, toolCalls: usedTools });
  try { res.end(); } catch (e) {}

  if (finalText.trim()) {
    saveMessage(convId, 'assistant', finalText, body.mode || null);
    console.log(`[Agent] ${convId} 回答 ${finalText.length} 字（工具 ${usedTools} 次）`);
  }
}

/* 工具清单：前端/调试用 */
async function apiTools(req, res) {
  return sendJSON(res, 200, { ok: true, count: tools.TOOLS.length, tools: tools.list() });
}

/* 会话列表 / 单个会话的历史消息 */
async function apiConversations(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const id = url.searchParams.get('id');
  const phone = currentPhone(req);
  /* 每个账号只看得到自己的会话；没登录就什么都不给 */
  if (!phone) return sendJSON(res, 200, { ok: true, items: [], messages: [], anonymous: true });

  if (id) {
    const conv = db.prepare('SELECT id, title, created_at, updated_at FROM conversations WHERE id = ? AND user_phone = ?').get(id, phone);
    if (!conv) return fail(res, 404, 'NOT_FOUND', '会话不存在');
    const rows = db.prepare('SELECT role, content, mode, created_at FROM messages WHERE conv_id = ? ORDER BY id').all(id);
    return sendJSON(res, 200, { ok: true, conversation: conv, messages: rows });
  }
  /* 列表带上消息条数与最后一句话，方便区分「只有一句话」和「一整段对话」 */
  const items = db.prepare(
    `SELECT c.id, c.title, c.updated_at,
            (SELECT COUNT(*) FROM messages m WHERE m.conv_id = c.id) AS msg_count,
            (SELECT substr(m.content, 1, 40) FROM messages m
              WHERE m.conv_id = c.id AND m.role = 'user' ORDER BY m.id DESC LIMIT 1) AS last_user
       FROM conversations c WHERE c.user_phone = ? ORDER BY c.updated_at DESC LIMIT 20`
  ).all(phone);
  return sendJSON(res, 200, { ok: true, items });
}

/* 把一段问答直接写进会话历史（不经过模型：智学助教的回答用它入库） */
async function apiAppendMessages(req, res) {
  const body = await readJSON(req);
  const list = Array.isArray(body.messages) ? body.messages : [];
  const clean = list
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && String(m.content || '').trim())
    .map((m) => ({ role: m.role, content: String(m.content) }));
  if (!clean.length) return fail(res, 400, 'EMPTY_MESSAGE', '没有要保存的消息');

  const session = sessionOf(req);
  const userRow = session ? db.prepare('SELECT phone FROM users WHERE id = ?').get(session.user_id) : null;
  const userPhone = userRow ? userRow.phone : null;
  const firstUser = clean.find((m) => m.role === 'user');
  const convId = ensureConversation(body.conversationId, userPhone, (firstUser && firstUser.content) || '新会话');
  clean.forEach((m) => saveMessage(convId, m.role, m.content, body.mode || null));
  console.log(`[记录] ${convId} +${clean.length} 条（${body.source || 'external'}）`);
  return sendJSON(res, 200, { ok: true, conversationId: convId, saved: clean.length });
}

/* 删除单个会话（连同它的消息与工具调用记录） */
async function apiDeleteConversation(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const id = url.searchParams.get('id');
  if (!id) return fail(res, 400, 'BAD_ID', '缺少会话 id');
  const phone = currentPhone(req);
  if (!phone) return fail(res, 401, 'NO_SESSION', '登录状态已失效，请重新登录');
  const row = db.prepare('SELECT id, title FROM conversations WHERE id = ? AND user_phone = ?').get(id, phone);
  if (!row) return fail(res, 404, 'NOT_FOUND', '会话不存在');
  try { db.prepare('DELETE FROM messages WHERE conv_id = ?').run(id); } catch (e) {}
  try { db.prepare('DELETE FROM tool_calls WHERE conv_id = ?').run(id); } catch (e) {}
  db.prepare('DELETE FROM conversations WHERE id = ?').run(id);
  console.log(`[删除会话] ${id} ${String(row.title || '').slice(0, 20)}`);
  return sendJSON(res, 200, { ok: true, id });
}

/* ============================== 静态资源 ============================== */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2'
};
function serveStatic(req, res) {
  let urlPath;
  try { urlPath = decodeURIComponent(new URL(req.url, 'http://localhost').pathname); }
  catch { urlPath = '/'; }

  /* 首页优先用「桌面上的 EduClaw.html」——全站唯一的界面文件，避免出现两份副本 */
  const isIndex = (urlPath === '/' || urlPath === '' || urlPath === '/index.html');
  const candidates = isIndex
    ? INDEX_CANDIDATES
    : [path.normalize(path.join(PUBLIC_DIR, urlPath))];

  const filePath = candidates.find((f) => f && fs.existsSync(f));
  if (!filePath) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('404 Not Found');
  }
  fs.readFile(filePath, (err, buf) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('404 Not Found');
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache'
    });
    res.end(buf);
  });
}

/* ============================== 课件库：上传 + 抽正文 ============================== */
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
try { fs.mkdirSync(UPLOAD_DIR, { recursive: true }); } catch (e) {}
const MAX_UPLOAD = Math.max(1, Number(process.env.EC_MAX_UPLOAD_MB || 12)) * 1024 * 1024;
const TEXT_EXT = ['.txt', '.md', '.markdown', '.csv', '.json', '.html', '.htm', '.xml', '.js', '.ts', '.py', '.css', '.log', '.srt'];

/* 读较大的请求体（上传接口用，普通接口仍走 64KB 的 readJSON） */
function readRawBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > maxBytes) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/* 极简 ZIP 读取：没有第三方依赖，只用来从 docx 里取出 word/document.xml */
function zipEntry(buf, wantName) {
  let i = 0;
  while (i + 30 < buf.length) {
    if (buf.readUInt32LE(i) !== 0x04034b50) { i++; continue; }
    const method = buf.readUInt16LE(i + 8);
    let compSize = buf.readUInt32LE(i + 18);
    const nameLen = buf.readUInt16LE(i + 26);
    const extraLen = buf.readUInt16LE(i + 28);
    const name = buf.slice(i + 30, i + 30 + nameLen).toString('utf8');
    const dataStart = i + 30 + nameLen + extraLen;
    if (compSize === 0) {                       /* 用了数据描述符：找下一个本地文件头 */
      const next = buf.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04]), dataStart);
      compSize = (next > dataStart ? next : buf.length) - dataStart;
    }
    if (name === wantName) {
      const data = buf.slice(dataStart, dataStart + compSize);
      if (method === 0) return data;
      try { return zlib.inflateRawSync(data); } catch (e) { return null; }
    }
    i = dataStart + compSize;
  }
  return null;
}
function docxToText(buf) {
  const xml = zipEntry(buf, 'word/document.xml');
  if (!xml) return '';
  return xml.toString('utf8')
    .replace(/<w:p[ >]/g, '\n<w:p ')
    .replace(/<w:tab\/>/g, '\t')
    .replace(/<w:br\/>/g, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#(\d+);/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
/* 返回抽出的正文；抽不出（pdf/ppt/xls/图片等）返回空串 */
function extractText(name, buf) {
  const ext = path.extname(String(name || '')).toLowerCase();
  try {
    if (TEXT_EXT.indexOf(ext) >= 0) {
      let txt = buf.toString('utf8');
      if (ext === '.html' || ext === '.htm' || ext === '.xml') {
        txt = txt.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ')
          .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ');
      }
      return txt.replace(/\r\n/g, '\n').replace(/[ \t]{2,}/g, ' ').trim();
    }
    if (ext === '.docx') return docxToText(buf);
    return '';
  } catch (e) {
    console.error('[课件] 抽正文失败：' + e.message);
    return '';
  }
}

/* 把正文切成 400~600 字的块（按段落聚合，超长段落硬切） */
function chunkText(text, maxLen) {
  const limit = maxLen || 550;
  const plain = String(text || '').replace(/\r/g, '').trim();
  if (!plain) return [];
  const paras = plain.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const out = [];
  let buf = '';
  const push = () => { if (buf.trim()) { out.push(buf.trim()); buf = ''; } };
  for (const p of paras) {
    if (p.length > limit) {
      push();
      for (let i = 0; i < p.length; i += limit) out.push(p.slice(i, i + limit));
      continue;
    }
    if ((buf + '\n\n' + p).length > limit) push();
    buf = buf ? (buf + '\n\n' + p) : p;
  }
  push();
  return out;
}

async function apiUploadFile(req, res) {
  const body = JSON.parse((await readRawBody(req, Math.ceil(MAX_UPLOAD * 1.4) + 8192)).toString('utf8'));
  const phone = currentPhone(req);
  if (!phone) return fail(res, 401, 'NO_SESSION', '请先登录再上传课件');
  const name = String(body.name || '').trim().slice(0, 160) || '未命名文件';
  const b64 = String(body.dataBase64 || '');
  if (!b64) return fail(res, 400, 'EMPTY_FILE', '没有收到文件内容');
  const buf = Buffer.from(b64, 'base64');
  if (!buf.length) return fail(res, 400, 'EMPTY_FILE', '文件是空的');
  if (buf.length > MAX_UPLOAD) return fail(res, 413, 'TOO_LARGE', `文件太大（上限 ${Math.round(MAX_UPLOAD / 1048576)} MB）`);

  const id = 'f_' + crypto.randomBytes(8).toString('hex');
  const text = extractText(name, buf);
  try { fs.writeFileSync(path.join(UPLOAD_DIR, id + path.extname(name).toLowerCase()), buf); } catch (e) {}
  db.prepare('INSERT INTO files (id,user_phone,orig_name,mime,size,text,chars,created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(id, phone, name, String(body.mime || ''), buf.length, text || null, text ? text.length : 0, nowISO());

  /* 自动切分入库：这是「课程资料管理」的底座，后面检索与知识图谱都靠它 */
  let chunks = 0;
  if (text && text.trim()) {
    const parts = chunkText(text);
    const ins = db.prepare('INSERT INTO chunks (file_id,user_phone,idx,text,chars,kg_done,created_at) VALUES (?,?,?,?,?,0,?)');
    const ts = nowISO();
    parts.forEach((t, i) => { ins.run(id, phone, i + 1, t, t.length, ts); chunks++; });
  }
  console.log(`[课件] ${maskPhone(phone)} 上传 ${name}（${buf.length} 字节，抽出 ${text ? text.length : 0} 字，切成 ${chunks} 块）`);
  return sendJSON(res, 200, {
    ok: true,
    file: { id, name, size: buf.length, chars: text ? text.length : 0, hasText: !!text, chunks }
  });
}

async function apiFiles(req, res) {
  const phone = currentPhone(req);
  if (!phone) return sendJSON(res, 200, { ok: true, items: [] });
  const url = new URL(req.url, 'http://localhost');
  const id = url.searchParams.get('id');
  if (id) {
    const row = db.prepare('SELECT id,orig_name,mime,size,text,chars,created_at FROM files WHERE id = ? AND user_phone = ?').get(id, phone);
    if (!row) return fail(res, 404, 'NOT_FOUND', '文件不存在');
    return sendJSON(res, 200, {
      ok: true,
      file: { id: row.id, name: row.orig_name, mime: row.mime, size: row.size, chars: row.chars, text: row.text || '', created_at: row.created_at }
    });
  }
  const items = db.prepare(
    `SELECT f.id, f.orig_name AS name, f.mime, f.size, f.chars, f.created_at,
            (SELECT COUNT(*) FROM chunks c WHERE c.file_id = f.id) AS chunks,
            (SELECT COUNT(*) FROM chunks c WHERE c.file_id = f.id AND c.kg_done = 0) AS chunks_todo,
            (SELECT COUNT(*) FROM kg_nodes n WHERE n.file_id = f.id AND n.user_phone = f.user_phone) AS kg_nodes
       FROM files f WHERE f.user_phone = ? ORDER BY f.created_at DESC LIMIT 50`
  ).all(phone);
  return sendJSON(res, 200, { ok: true, items });
}

async function apiDeleteFile(req, res) {
  const phone = currentPhone(req);
  if (!phone) return fail(res, 401, 'NO_SESSION', '登录状态已失效');
  const url = new URL(req.url, 'http://localhost');
  const id = url.searchParams.get('id');
  if (!id) return fail(res, 400, 'BAD_ID', '缺少文件 id');
  const row = db.prepare('SELECT id, orig_name FROM files WHERE id = ? AND user_phone = ?').get(id, phone);
  if (!row) return fail(res, 404, 'NOT_FOUND', '文件不存在');
  db.prepare('DELETE FROM files WHERE id = ?').run(id);
  try { db.prepare('DELETE FROM chunks WHERE file_id = ?').run(id); } catch (e) {}
  try { db.prepare('DELETE FROM kg_nodes WHERE file_id = ? AND user_phone = ?').run(id, phone); } catch (e) {}
  try { db.prepare('DELETE FROM kg_edges WHERE file_id = ? AND user_phone = ?').run(id, phone); } catch (e) {}
  try {
    const dir = UPLOAD_DIR;
    fs.readdirSync(dir).filter((f) => f.indexOf(id) === 0).forEach((f) => { try { fs.unlinkSync(path.join(dir, f)); } catch (e) {} });
  } catch (e) {}
  console.log(`[课件] 删除 ${row.orig_name}（含切块与图谱节点）`);
  return sendJSON(res, 200, { ok: true, id });
}

/* ============================== 知识图谱（从切块里抽知识点） ============================== */
const KG_BATCH = Math.max(1, Number(process.env.EC_KG_BATCH || 5));   /* 一次最多处理几块，控制模型调用量 */

async function apiKgSummary(req, res) {
  const phone = currentPhone(req);
  if (!phone) return sendJSON(res, 200, { ok: true, nodes: 0, edges: 0, top: [], pending: 0 });
  const nodes = db.prepare('SELECT COUNT(*) c FROM kg_nodes WHERE user_phone = ?').get(phone).c;
  const edges = db.prepare('SELECT COUNT(*) c FROM kg_edges WHERE user_phone = ?').get(phone).c;
  const pending = db.prepare('SELECT COUNT(*) c FROM chunks WHERE user_phone = ? AND kg_done = 0').get(phone).c;
  const top = db.prepare('SELECT name, kind, weight FROM kg_nodes WHERE user_phone = ? ORDER BY weight DESC, id DESC LIMIT 12').all(phone);
  return sendJSON(res, 200, { ok: true, nodes, edges, pending, top });
}

/* 对未处理的切块抽知识点：每次最多 KG_BATCH 块，前端可以循环调用显示进度 */
async function apiKgBuild(req, res) {
  const phone = currentPhone(req);
  if (!phone) return fail(res, 401, 'NO_SESSION', '请先登录');
  const body = await readJSON(req);
  const fileId = body.fileId ? String(body.fileId) : '';
  const limit = Math.min(Math.max(Number(body.limit) || KG_BATCH, 1), 10);

  const rows = fileId
    ? db.prepare('SELECT id, file_id, text FROM chunks WHERE user_phone = ? AND file_id = ? AND kg_done = 0 ORDER BY id LIMIT ?').all(phone, fileId, limit)
    : db.prepare('SELECT id, file_id, text FROM chunks WHERE user_phone = ? AND kg_done = 0 ORDER BY id LIMIT ?').all(phone, limit);

  if (!rows.length) {
    const pending = db.prepare('SELECT COUNT(*) c FROM chunks WHERE user_phone = ? AND kg_done = 0').get(phone).c;
    return sendJSON(res, 200, { ok: true, processed: 0, pending, nodes: 0, edges: 0, done: pending === 0 });
  }

  let newNodes = 0, newEdges = 0;
  const insNode = db.prepare('INSERT OR IGNORE INTO kg_nodes (user_phone,file_id,name,kind,weight,created_at) VALUES (?,?,?,?,1,?)');
  const bumpNode = db.prepare('UPDATE kg_nodes SET weight = weight + 1 WHERE user_phone = ? AND name = ?');
  const insEdge = db.prepare('INSERT OR IGNORE INTO kg_edges (user_phone,file_id,a,rel,b,created_at) VALUES (?,?,?,?,?,?)');

  for (const row of rows) {
    let parsed = null;
    try {
      const prompt = '从下面这段教学内容里抽取知识点。只输出 JSON，不要任何解释、不要代码块。\n' +
        '格式：{"nodes":[{"name":"知识点名称","kind":"概念|方法|公式|实验|例题"}],"edges":[{"a":"上位知识点","rel":"包含|前置|相关","b":"下位知识点"}]}\n' +
        '要求：nodes 3~8 个，名称不超过 12 字；edges 只连本段里出现过的知识点，最多 6 条；没有关系就返回空数组。\n\n' +
        '【内容】\n' + String(row.text || '').slice(0, 1200);
      const out = await llm.planStep({ messages: [{ role: 'user', content: prompt }], tools: [], mode: '通用', role: '老师' });
      const raw = String(out.content || '');
      const m = raw.match(/\{[\s\S]*\}/);
      if (m) parsed = JSON.parse(m[0]);
    } catch (e) {
      console.error('[图谱] 抽取失败：' + e.message);
    }
    if (parsed) {
      const ts = nowISO();
      (Array.isArray(parsed.nodes) ? parsed.nodes : []).slice(0, 8).forEach((n) => {
        const name = String((n && n.name) || '').trim().slice(0, 20);
        if (!name) return;
        const kind = String((n && n.kind) || '概念').slice(0, 8);
        const r = insNode.run(phone, row.file_id, name, kind, ts);
        if (r.changes) newNodes++; else bumpNode.run(phone, name);
      });
      (Array.isArray(parsed.edges) ? parsed.edges : []).slice(0, 6).forEach((e2) => {
        const a = String((e2 && e2.a) || '').trim().slice(0, 20);
        const b = String((e2 && e2.b) || '').trim().slice(0, 20);
        const rel = String((e2 && e2.rel) || '相关').slice(0, 6);
        if (!a || !b || a === b) return;
        const r = insEdge.run(phone, row.file_id, a, rel, b, ts);
        if (r.changes) newEdges++;
      });
    }
    db.prepare('UPDATE chunks SET kg_done = 1 WHERE id = ?').run(row.id);
  }

  const pending = db.prepare('SELECT COUNT(*) c FROM chunks WHERE user_phone = ? AND kg_done = 0').get(phone).c;
  console.log(`[图谱] ${maskPhone(phone)} 处理 ${rows.length} 块 → +${newNodes} 节点 +${newEdges} 关系，剩余 ${pending} 块`);
  return sendJSON(res, 200, {
    ok: true,
    processed: rows.length,
    pending,
    nodes: newNodes,
    edges: newEdges,
    done: pending === 0
  });
}

/* ============================== 班级（邀请码） ============================== */
function genClassCode() {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < 6; i++) out += abc[crypto.randomInt(abc.length)];
  return out;
}

async function apiClasses(req, res) {
  const phone = currentPhone(req);
  if (!phone) return sendJSON(res, 200, { ok: true, isTeacher: false, items: [] });
  const me = db.prepare('SELECT phone, role, name FROM users WHERE phone = ?').get(phone);
  const isTeacher = me && me.role === '老师';

  if (req.method === 'POST') {
    if (!isTeacher) return fail(res, 403, 'FORBIDDEN', '只有老师可以建班');
    const body = await readJSON(req);
    const name = String(body.name || '').trim().slice(0, 30) || '我的班级';
    let code = genClassCode();
    for (let i = 0; i < 5 && db.prepare('SELECT id FROM classes WHERE code = ?').get(code); i++) code = genClassCode();
    const id = 'cls_' + crypto.randomBytes(6).toString('hex');
    db.prepare('INSERT INTO classes (id,teacher_phone,name,code,created_at) VALUES (?,?,?,?,?)').run(id, phone, name, code, nowISO());
    console.log(`[班级] ${maskPhone(phone)} 建班 ${name}（邀请码 ${code}）`);
    return sendJSON(res, 200, { ok: true, class: { id, name, code, members: 0 } });
  }

  if (isTeacher) {
    const items = db.prepare(
      `SELECT c.id, c.name, c.code, c.created_at,
              (SELECT COUNT(*) FROM class_members m WHERE m.class_id = c.id) AS members
         FROM classes c WHERE c.teacher_phone = ? ORDER BY c.created_at DESC`
    ).all(phone);
    return sendJSON(res, 200, { ok: true, isTeacher: true, items });
  }
  /* 学生端只给班级名和老师，不给邀请码（邀请码只属于老师） */
  const items = db.prepare(
    `SELECT c.id, c.name, m.joined_at,
            (SELECT name FROM users u WHERE u.phone = c.teacher_phone) AS teacher
       FROM class_members m JOIN classes c ON c.id = m.class_id
      WHERE m.student_phone = ? ORDER BY m.joined_at DESC`
  ).all(phone);
  return sendJSON(res, 200, { ok: true, isTeacher: false, items });
}

/* 删除班级：只有班主任本人能删，连班里成员一起清掉（学生的提问记录保留） */
function apiDeleteClass(req, res) {
  const phone = currentPhone(req);
  if (!phone) return fail(res, 401, 'NO_SESSION', '请先登录');
  const me = db.prepare('SELECT role FROM users WHERE phone = ?').get(phone);
  if (!me || me.role !== '老师') return fail(res, 403, 'FORBIDDEN', '只有老师可以删除班级');
  const url = new URL(req.url, 'http://127.0.0.1');
  const id = String(url.searchParams.get('id') || '').trim();
  if (!id) return fail(res, 400, 'BAD_CLASS', '缺少班级 id', 'id');
  const cls = db.prepare('SELECT id, name, code FROM classes WHERE id = ? AND teacher_phone = ?').get(id, phone);
  if (!cls) return fail(res, 404, 'CLASS_NOT_FOUND', '没有这个班级（或不是你的班）');
  const members = db.prepare('SELECT COUNT(*) c FROM class_members WHERE class_id = ?').get(id).c;
  db.prepare('DELETE FROM class_members WHERE class_id = ?').run(id);
  db.prepare('DELETE FROM classes WHERE id = ?').run(id);
  console.log(`[班级] ${maskPhone(phone)} 删除 ${cls.name}（${cls.code}，${members} 名学生）`);
  return sendJSON(res, 200, { ok: true, id, name: cls.name, removedMembers: members });
}

async function apiJoinClass(req, res) {
  const phone = currentPhone(req);
  if (!phone) return fail(res, 401, 'NO_SESSION', '请先登录');
  const body = await readJSON(req);
  const code = String(body.code || '').trim().toUpperCase();
  if (!/^[A-Z0-9]{6}$/.test(code)) return fail(res, 400, 'BAD_CODE', '邀请码是 6 位字母数字', 'code');
  const cls = db.prepare('SELECT id, name, teacher_phone FROM classes WHERE code = ?').get(code);
  if (!cls) return fail(res, 404, 'CLASS_NOT_FOUND', '没有找到这个邀请码对应的班级', 'code');
  const me = db.prepare('SELECT role FROM users WHERE phone = ?').get(phone);
  if (me && me.role === '老师') return fail(res, 400, 'IS_TEACHER', '老师账号不能加入别的班级');
  db.prepare('INSERT OR IGNORE INTO class_members (class_id,student_phone,joined_at) VALUES (?,?,?)').run(cls.id, phone, nowISO());
  console.log(`[班级] ${maskPhone(phone)} 加入 ${cls.name}`);
  const members = db.prepare('SELECT COUNT(*) c FROM class_members WHERE class_id = ?').get(cls.id).c;
  return sendJSON(res, 200, { ok: true, class: { id: cls.id, name: cls.name, code, members } });
}

/* ============================== 学情看板（按班级聚合学生提问） ============================== */
const ANA_BATCH = Math.max(1, Number(process.env.EC_ANA_BATCH || 20));   /* 一次最多归纳几条提问 */

/* 老师名下（或指定某个班）的学生手机号 */
function classStudents(teacherPhone, classId) {
  if (classId) {
    const own = db.prepare('SELECT id FROM classes WHERE id = ? AND teacher_phone = ?').get(classId, teacherPhone);
    if (!own) return [];
    return db.prepare('SELECT student_phone p FROM class_members WHERE class_id = ?').all(classId).map((r) => r.p);
  }
  return db.prepare(
    `SELECT DISTINCT m.student_phone p FROM class_members m
       JOIN classes c ON c.id = m.class_id WHERE c.teacher_phone = ?`
  ).all(teacherPhone).map((r) => r.p);
}

/* 回答只留摘要：去代码块、去 markdown 符号、压成一行（老师不该看到完整对话） */
function digest(text, max) {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/[#>*`_~|]+/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max || 100);
}

const MISTAKE_RE = /做错|答错|选错|算错|写错|填错|不会做|不会写|不懂|不明白|没听懂|没搞懂|看不懂|搞不清|分不清|为什么.*不对|答案不对|求解释|求助|怎么做/;

/* 用老师自己的知识图谱给提问打标签（纯字符串命中，不花模型调用） */
function tagByKg(text, nodes) {
  const hits = [];
  for (const n of nodes) {
    const name = String(n.name || '');
    if (name.length >= 2 && text.indexOf(name) >= 0) {
      hits.push(name);
      if (hits.length >= 3) break;
    }
  }
  return hits;
}

/* 打标签用的知识点：老师用自己的图谱；学生用所在班级老师的图谱（班级共用一套知识点） */
function kgNamesFor(phone, isTeacher) {
  if (isTeacher) {
    return db.prepare('SELECT name FROM kg_nodes WHERE user_phone = ? ORDER BY weight DESC LIMIT 200').all(phone);
  }
  return db.prepare(
    `SELECT n.name FROM kg_nodes n
       JOIN classes c ON c.teacher_phone = n.user_phone
       JOIN class_members m ON m.class_id = c.id
      WHERE m.student_phone = ?
      GROUP BY n.name ORDER BY MAX(n.weight) DESC LIMIT 200`
  ).all(phone);
}

function pendingQaCount(students) {
  if (!students.length) return 0;
  const marks = students.map(() => '?').join(',');
  return db.prepare(
    `SELECT COUNT(*) c FROM messages m JOIN conversations cv ON cv.id = m.conv_id
      WHERE m.role = 'user' AND cv.user_phone IN (${marks})
        AND NOT EXISTS (SELECT 1 FROM qa_log q WHERE q.msg_id = m.id)`
  ).get(...students).c;
}

/* 归纳一批学生提问进 qa_log：问题 + 回答摘要 + 知识点，不存完整对话 */
async function apiAnalyticsBuild(req, res) {
  const phone = currentPhone(req);
  if (!phone) return fail(res, 401, 'NO_SESSION', '请先登录');
  const me = db.prepare('SELECT role FROM users WHERE phone = ?').get(phone);
  const isTeacher = !!(me && me.role === '老师');

  let body = {};
  try { body = await readJSON(req); } catch (e) { body = {}; }
  const classId = body.classId ? String(body.classId) : '';
  const limit = Math.min(Math.max(Number(body.limit) || ANA_BATCH, 1), 40);
  const useAI = !!body.ai;

  /* 老师归纳整班；学生只归纳自己的提问（自己的数据自己看） */
  const students = isTeacher ? classStudents(phone, classId) : [phone];
  if (!students.length) return sendJSON(res, 200, { ok: true, processed: 0, pending: 0, tagged: 0, done: true, noClass: true });

  const marks = students.map(() => '?').join(',');
  const nodes = kgNamesFor(phone, isTeacher);

  /* 顺手给之前没打上标签的老记录补标签（老师这边有图谱，能补上） */
  let retagged = 0;
  if (isTeacher && nodes.length) {
    try {
      const olds = db.prepare(
        `SELECT id, question, answer FROM qa_log
          WHERE student_phone IN (${marks}) AND (tags IS NULL OR tags = '' OR tags = '[]')
          ORDER BY asked_at DESC LIMIT 20`
      ).all(...students);
      const upd = db.prepare('UPDATE qa_log SET tags = ? WHERE id = ?');
      for (const o of olds) {
        const tags = tagByKg(String(o.question || '') + ' ' + String(o.answer || ''), nodes);
        if (tags.length) { upd.run(JSON.stringify(tags), o.id); retagged++; }
      }
    } catch (e) {
      console.error('[学情] 补标签失败：' + e.message);
    }
  }

  const rows = db.prepare(
    `SELECT m.id, m.conv_id, m.content, m.created_at, cv.user_phone AS sp
       FROM messages m JOIN conversations cv ON cv.id = m.conv_id
      WHERE m.role = 'user' AND cv.user_phone IN (${marks})
        AND NOT EXISTS (SELECT 1 FROM qa_log q WHERE q.msg_id = m.id)
      ORDER BY m.id ASC LIMIT ?`
  ).all(...students, limit);

  if (!rows.length) {
    return sendJSON(res, 200, { ok: true, processed: 0, pending: 0, tagged: 0, retagged, done: true });
  }

  const ansStmt = db.prepare(
    "SELECT content FROM messages WHERE conv_id = ? AND role = 'assistant' AND id > ? ORDER BY id ASC LIMIT 1"
  );
  const ins = db.prepare(
    'INSERT OR IGNORE INTO qa_log (msg_id,conv_id,student_phone,question,answer,tags,flag,asked_at,created_at) VALUES (?,?,?,?,?,?,?,?,?)'
  );

  /* ① 先做本地归纳：截断问题、取回答摘要、按知识图谱命中打标签 */
  const items = [];
  for (const row of rows) {
    const q = digest(row.content, 120);
    if (q.length < 4) {   /* 「好」「继续」这类没有信息量，直接标记已处理 */
      ins.run(row.id, row.conv_id, row.sp, q || '（空提问）', '', '[]', '', row.created_at, nowISO());
      continue;
    }
    const a = ansStmt.get(row.conv_id, row.id);
    const ans = digest(a ? a.content : '', 90);
    let tags = tagByKg(q + ' ' + ans, nodes);
    items.push({
      msgId: row.id, convId: row.conv_id, phone: row.sp,
      q, ans, tags,
      flag: MISTAKE_RE.test(q) ? 'mistake' : '',
      at: row.created_at
    });
  }

  /* ② 没命中知识点的，可选让模型补标签（一次调用最多处理 12 条） */
  let taggedByAI = 0;
  if (useAI) {
    const todo = items.filter((it) => !it.tags.length).slice(0, 12);
    if (todo.length) {
      try {
        const known = nodes.map((n) => n.name).slice(0, 60).join('、');
        const prompt = '下面是学生提出的一批问题。请给每条标注涉及的学科知识点。\n' +
          (known ? '已有知识点（优先从里面选）：' + known + '\n' : '') +
          '只输出 JSON，不要解释、不要代码块：{"items":[{"i":1,"tags":["知识点1"],"flag":"mistake|normal"}]}\n' +
          '要求：每题最多 2 个标签，每个标签不超过 8 个字；flag=mistake 表示学生在问自己做错/没做懂的题。\n\n' +
          todo.map((it, i) => (i + 1) + '. ' + it.q).join('\n');
        const out = await llm.planStep({ messages: [{ role: 'user', content: prompt }], tools: [], mode: '通用', role: '老师' });
        const m = String(out.content || '').match(/\{[\s\S]*\}/);
        if (m) {
          const parsed = JSON.parse(m[0]);
          (Array.isArray(parsed.items) ? parsed.items : []).forEach((it) => {
            const idx = Number(it && it.i) - 1;
            const target = todo[idx];
            if (!target) return;
            const tags = (Array.isArray(it.tags) ? it.tags : [])
              .map((t) => String(t || '').trim().slice(0, 12)).filter(Boolean).slice(0, 2);
            if (tags.length) { target.tags = tags; taggedByAI++; }
            if (String(it.flag || '') === 'mistake') target.flag = 'mistake';
          });
        }
      } catch (e) {
        console.error('[学情] AI 补标签失败：' + e.message);
      }
    }
  }

  /* ③ 落库 */
  const ts = nowISO();
  let tagged = 0;
  for (const it of items) {
    if (it.tags.length) tagged++;
    ins.run(it.msgId, it.convId, it.phone, it.q, it.ans, JSON.stringify(it.tags), it.flag, it.at, ts);
  }

  /* ④ 落库后统计剩余 */
  const pending = pendingQaCount(students);
  console.log(`[学情] ${maskPhone(phone)} 归纳 ${items.length} 条提问（有知识点 ${tagged} 条，AI 补 ${taggedByAI} 条，老记录补 ${retagged} 条），剩余 ${pending} 条`);
  return sendJSON(res, 200, {
    ok: true, processed: items.length, tagged, aiTagged: taggedByAI, retagged, pending, done: pending === 0
  });
}

/* 学情看板数据：提问热点 / 课堂难点 / 答疑记录（只给「问题 + 回答摘要 + 知识点」） */
function apiAnalytics(req, res) {
  const phone = currentPhone(req);
  if (!phone) return sendJSON(res, 200, { ok: true, isTeacher: false, total: 0, recent: [] });
  const me = db.prepare('SELECT phone, role, name FROM users WHERE phone = ?').get(phone);
  const isTeacher = me && me.role === '老师';
  const url = new URL(req.url, 'http://127.0.0.1');
  const classId = String(url.searchParams.get('classId') || '');
  const days = Math.min(Math.max(Number(url.searchParams.get('days')) || 30, 1), 365);
  const since = new Date(Date.now() - days * 86400000).toISOString().replace('T', ' ').slice(0, 19);

  if (!isTeacher) {
    const mine = db.prepare('SELECT * FROM qa_log WHERE student_phone = ? ORDER BY asked_at DESC LIMIT 40').all(phone);
    const inWin = mine.filter((q) => String(q.asked_at || '') >= since);
    const tagCount = new Map();
    inWin.forEach((q) => {
      let tags = [];
      try { tags = JSON.parse(q.tags || '[]'); } catch (e) { tags = []; }
      tags.forEach((t) => tagCount.set(t, (tagCount.get(t) || 0) + 1));
    });
    const myTags = [...tagCount.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([tag, n]) => ({ tag, n }));
    const classes = db.prepare(
      `SELECT c.id, c.name, (SELECT name FROM users u WHERE u.phone = c.teacher_phone) teacher
         FROM class_members m JOIN classes c ON c.id = m.class_id
        WHERE m.student_phone = ? ORDER BY m.joined_at DESC`
    ).all(phone);
    return sendJSON(res, 200, {
      ok: true, isTeacher: false, days, total: inWin.length, tags: myTags, classes,
      pending: pendingQaCount([phone]),
      recent: inWin.slice(0, 15).map((q) => {
        let tags = [];
        try { tags = JSON.parse(q.tags || '[]'); } catch (e) { tags = []; }
        return { id: q.id, q: q.question, a: q.answer, tags, flag: q.flag || '', at: q.asked_at };
      })
    });
  }

  const classes = db.prepare(
    `SELECT c.id, c.name, c.code, c.created_at,
            (SELECT COUNT(*) FROM class_members m WHERE m.class_id = c.id) AS members
       FROM classes c WHERE c.teacher_phone = ? ORDER BY c.created_at DESC`
  ).all(phone);
  const useClassId = classId && classes.some((c) => c.id === classId) ? classId : (classes[0] ? classes[0].id : '');
  const students = classStudents(phone, useClassId);
  const empty = {
    ok: true, isTeacher: true, days, classes, classId: useClassId,
    students: students.length, total: 0, askedStudents: 0, tagged: 0, mistakes: 0, pending: 0,
    hot: [], hard: [], recent: []
  };
  if (!students.length) return sendJSON(res, 200, empty);

  const marks = students.map(() => '?').join(',');
  const nameOf = new Map(
    db.prepare(`SELECT phone, name FROM users WHERE phone IN (${marks})`).all(...students).map((u) => [u.phone, u.name])
  );
  const rows = db.prepare(
    `SELECT * FROM qa_log WHERE student_phone IN (${marks}) AND asked_at >= ? ORDER BY asked_at DESC`
  ).all(...students, since);

  const tagMap = new Map();
  const askedSet = new Set();
  let tagged = 0, mistakes = 0;
  const recent = [];
  for (const q of rows) {
    let tags = [];
    try { tags = JSON.parse(q.tags || '[]'); } catch (e) { tags = []; }
    if (tags.length) tagged++;
    if (q.flag === 'mistake') mistakes++;
    askedSet.add(q.student_phone);
    tags.forEach((t) => {
      const cur = tagMap.get(t) || { tag: t, n: 0, students: new Set(), mistakes: 0, last: '', sample: '' };
      cur.n++;
      cur.students.add(q.student_phone);
      if (q.flag === 'mistake') cur.mistakes++;
      if (!cur.last || q.asked_at > cur.last) cur.last = q.asked_at;
      if (!cur.sample || (q.flag === 'mistake' && cur.sampleFlag !== 'mistake')) {
        cur.sample = q.question;
        cur.sampleFlag = q.flag || '';
      }
      tagMap.set(t, cur);
    });
    if (recent.length < 20) {
      recent.push({
        id: q.id,
        name: nameOf.get(q.student_phone) || '学生',
        q: q.question,
        a: q.answer,
        tags,
        flag: q.flag || '',
        at: q.asked_at
      });
    }
  }

  const flat = [...tagMap.values()].map((t) => ({
    tag: t.tag, n: t.n, students: t.students.size, mistakes: t.mistakes, last: t.last, sample: t.sample
  }));
  const hot = flat.slice().sort((a, b) => b.n - a.n).slice(0, 8);
  const hard = flat
    .filter((t) => t.n >= 2 || t.mistakes > 0)
    .sort((a, b) => (b.mistakes * 2 + b.students) - (a.mistakes * 2 + a.students) || b.n - a.n)
    .slice(0, 3)
    .map((t) => ({
      tag: t.tag, n: t.n, students: t.students, mistakes: t.mistakes, sample: t.sample, last: t.last,
      hint: t.students >= 2 && t.mistakes > 0 ? '多人没做懂'
        : t.students >= 2 ? '多人同问'
        : t.mistakes >= 2 ? '反复做错'
        : t.mistakes > 0 ? '有错题信号'
        : '反复追问'
    }));

  return sendJSON(res, 200, {
    ok: true, isTeacher: true, days,
    classes, classId: useClassId, students: students.length,
    total: rows.length, askedStudents: askedSet.size, tagged, mistakes,
    pending: pendingQaCount(students),
    hot, hard, recent
  });
}

/* ============================== 我的成果（跨页面 / 跨设备） ============================== */
function apiWorks(req, res) {
  const phone = currentPhone(req);
  if (!phone) return fail(res, 401, 'NO_SESSION', '请先登录');
  const rows = db.prepare('SELECT id, kind, title, payload, created_at FROM works WHERE user_phone = ? ORDER BY created_at DESC LIMIT 60').all(phone);
  return sendJSON(res, 200, {
    ok: true,
    items: rows.map((r) => ({
      id: r.id, kind: r.kind, title: r.title, at: r.created_at,
      data: (() => { try { return JSON.parse(r.payload || '{}'); } catch (e) { return {}; } })()
    }))
  });
}

async function apiWorkSave(req, res) {
  const phone = currentPhone(req);
  if (!phone) return fail(res, 401, 'NO_SESSION', '请先登录');
  const body = await readJSON(req);
  const kind = String(body.kind || '').trim();
  const title = String(body.title || '').trim().slice(0, 60);
  if (!kind || !title) return fail(res, 400, 'BAD_WORK', '缺少类型或标题');
  const id = String(body.id || ('w_' + crypto.randomBytes(6).toString('hex')));
  const ts = nowISO();
  db.prepare('DELETE FROM works WHERE user_phone = ? AND kind = ? AND title = ?').run(phone, kind, title);
  db.prepare('INSERT INTO works (id,user_phone,kind,title,payload,created_at) VALUES (?,?,?,?,?,?)')
    .run(id, phone, kind, title, JSON.stringify(body.data || {}), ts);
  return sendJSON(res, 200, { ok: true, id, at: ts });
}

function apiWorkDelete(req, res) {
  const phone = currentPhone(req);
  if (!phone) return fail(res, 401, 'NO_SESSION', '请先登录');
  const url = new URL(req.url, 'http://127.0.0.1');
  const id = String(url.searchParams.get('id') || '');
  if (!id) return fail(res, 400, 'BAD_ID', '缺少 id');
  const r = db.prepare('DELETE FROM works WHERE id = ? AND user_phone = ?').run(id, phone);
  return sendJSON(res, 200, { ok: true, deleted: r.changes });
}

/* ============================== 三段式任务（预习 / 课中 / 课后） ============================== */
const TRI_KEYS = ['pre', 'in', 'post'];
const TRI_TITLES = { pre: '预习', in: '课中', post: '课后' };
const TRI_MINS = { pre: 15, in: 40, post: 20 };

/* 老师的学生最近反复问到的知识点，用来给起草埋任务 */
function hardTagsFor(teacherPhone, limit) {
  const students = classStudents(teacherPhone, '');
  if (!students.length) return [];
  const marks = students.map(() => '?').join(',');
  const since = new Date(Date.now() - 30 * 86400000).toISOString().replace('T', ' ').slice(0, 19);
  const rows = db.prepare(`SELECT tags FROM qa_log WHERE student_phone IN (${marks}) AND asked_at >= ?`).all(...students, since);
  const count = new Map();
  rows.forEach((r) => {
    let tags = [];
    try { tags = JSON.parse(r.tags || '[]'); } catch (e) { tags = []; }
    tags.forEach((t) => count.set(t, (count.get(t) || 0) + 1));
  });
  return [...count.entries()]
    .filter(([, n]) => n >= 1)
    .sort((a, b) => b[1] - a[1])
    .slice(0, Math.max(1, limit || 3))
    .map(([tag, n]) => ({ tag, n }));
}

/* 把模型/前端给的 stages 洗成固定结构，避免脏数据进库 */
function normStages(raw) {
  const src = (raw && typeof raw === 'object') ? raw : {};
  const out = {};
  TRI_KEYS.forEach((k) => {
    const v = (src[k] && typeof src[k] === 'object') ? src[k] : {};
    const items = (Array.isArray(v.items) ? v.items : [])
      .map((x) => String(x == null ? '' : x).replace(/\s+/g, ' ').trim().slice(0, 120))
      .filter(Boolean)
      .slice(0, 8);
    out[k] = {
      title: TRI_TITLES[k],
      minutes: Math.min(Math.max(Number(v.minutes) || TRI_MINS[k], 1), 180),
      goal: String(v.goal || '').replace(/\s+/g, ' ').trim().slice(0, 120),
      items
    };
  });
  return out;
}

function taskRow(phone, fileId) {
  return db.prepare('SELECT * FROM task_configs WHERE user_phone = ? AND file_id = ?').get(phone, fileId);
}

/* GET /api/tasks?fileId= → 已保存的三段式 + 本班难点提示 */
function apiTasks(req, res) {
  const phone = currentPhone(req);
  if (!phone) return fail(res, 401, 'NO_SESSION', '请先登录');
  const url = new URL(req.url, 'http://127.0.0.1');
  const fileId = String(url.searchParams.get('fileId') || '');
  const row = fileId ? taskRow(phone, fileId) : null;
  let stages = null;
  if (row) {
    try { stages = normStages(JSON.parse(row.stages)); } catch (e) { stages = null; }
  }
  return sendJSON(res, 200, {
    ok: true, fileId, stages,
    source: row ? row.source || '' : '',
    updatedAt: row ? row.updated_at : '',
    hint: hardTagsFor(phone, 3)
  });
}

/* POST /api/tasks → 保存三段式 */
async function apiTasksSave(req, res) {
  const phone = currentPhone(req);
  if (!phone) return fail(res, 401, 'NO_SESSION', '请先登录');
  const body = await readJSON(req);
  const fileId = String(body.fileId || '');
  if (!fileId) return fail(res, 400, 'NO_FILE', '缺少资料 id', 'fileId');
  const f = db.prepare('SELECT id, orig_name FROM files WHERE id = ? AND user_phone = ?').get(fileId, phone);
  if (!f) return fail(res, 404, 'FILE_NOT_FOUND', '没有这份资料');

  const stages = normStages(body.stages);
  const source = /^(ai|manual)$/.test(String(body.source || '')) ? String(body.source) : 'manual';
  const ts = nowISO();
  const exists = taskRow(phone, fileId);
  if (exists) {
    db.prepare('UPDATE task_configs SET stages = ?, source = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(stages), source, ts, exists.id);
  } else {
    db.prepare('INSERT INTO task_configs (user_phone, file_id, stages, source, created_at, updated_at) VALUES (?,?,?,?,?,?)')
      .run(phone, fileId, JSON.stringify(stages), source, ts, ts);
  }
  const total = TRI_KEYS.reduce((n, k) => n + stages[k].items.length, 0);
  console.log(`[三段式] ${maskPhone(phone)} 保存 ${f.orig_name}（${total} 条任务，来源 ${source}）`);
  return sendJSON(res, 200, { ok: true, fileId, stages, source, updatedAt: ts });
}

/* POST /api/tasks/draft → 按课件正文 + 本班学情起草三段式（不落库，前端确认后再保存） */
async function apiTasksDraft(req, res) {
  const phone = currentPhone(req);
  if (!phone) return fail(res, 401, 'NO_SESSION', '请先登录');
  const body = await readJSON(req);
  const fileId = String(body.fileId || '');
  const f = db.prepare('SELECT id, orig_name, text FROM files WHERE id = ? AND user_phone = ?').get(fileId, phone);
  if (!f) return fail(res, 404, 'FILE_NOT_FOUND', '没有这份资料');
  const text = String(f.text || '').trim();
  if (text.length < 20) return fail(res, 400, 'NO_TEXT', '这份资料读不出正文，换 txt / md / docx 再试');

  const hint = hardTagsFor(phone, 3);
  const hintLine = hint.length
    ? '本班学生最近反复问到的知识点（务必在任务里安排上）：' + hint.map((h) => h.tag).join('、') + '\n'
    : '';
  const prompt = '你是有经验的老师，请根据下面的课件正文设计「预习 / 课中 / 课后」三段式学习任务。\n' +
    '要求：\n' +
    '- 每段 3~5 条任务，每条一句话，动词开头，学生能直接照着做；\n' +
    '- 预习：15 分钟内可完成，含 1 个带思考的引导问题；\n' +
    '- 课中：围绕课堂活动、讨论、当堂练习；\n' +
    '- 课后：作业与巩固，含 1 条自检清单；\n' +
    hintLine +
    '只输出 JSON，不要解释、不要代码块，格式：\n' +
    '{"pre":{"minutes":15,"goal":"一句话目标","items":["任务1","任务2"]},' +
    '"in":{"minutes":40,"goal":"...","items":["..."]},' +
    '"post":{"minutes":20,"goal":"...","items":["..."]}}\n\n' +
    '【课件正文】\n' + text.slice(0, 2000);

  let stages = null;
  try {
    const out = await llm.planStep({ messages: [{ role: 'user', content: prompt }], tools: [], mode: '通用', role: '老师' });
    const raw = String(out.content || '');
    const m = raw.match(/\{[\s\S]*\}/);
    if (m) stages = normStages(JSON.parse(m[0]));
  } catch (e) {
    console.error('[三段式] 起草失败：' + e.message);
  }
  if (!stages || !TRI_KEYS.some((k) => stages[k].items.length)) {
    return fail(res, 502, 'DRAFT_FAILED', '这次没起草出来，再点一次试试');
  }
  const total = TRI_KEYS.reduce((n, k) => n + stages[k].items.length, 0);
  console.log(`[三段式] ${maskPhone(phone)} 起草 ${f.orig_name}（${total} 条任务）`);
  return sendJSON(res, 200, { ok: true, fileId, stages, hint, source: 'ai' });
}

/* 重命名会话（教案 / PPT / 导图等生成会话用它写一个人类可读的标题） */
async function apiRenameConversation(req, res) {
  const body = await readJSON(req);
  const id = String(body.id || '').trim();
  const title = String(body.title || '').trim().slice(0, 60);
  if (!id) return fail(res, 400, 'BAD_ID', '缺少会话 id');
  if (!title) return fail(res, 400, 'BAD_TITLE', '标题不能为空');
  const phone = currentPhone(req);
  if (!phone) return fail(res, 401, 'NO_SESSION', '登录状态已失效，请重新登录');
  const row = db.prepare('SELECT id FROM conversations WHERE id = ? AND user_phone = ?').get(id, phone);
  if (!row) return fail(res, 404, 'NOT_FOUND', '会话不存在');
  db.prepare('UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?').run(title, nowISO(), id);
  return sendJSON(res, 200, { ok: true, id, title });
}

/* ============================== PPT 生成 / 下载 ============================== */
const PPT_DIR = path.join(DATA_DIR, 'ppt');
try { fs.mkdirSync(PPT_DIR, { recursive: true }); } catch (e) {}

/* 当前请求能访问到的站点根地址（兼容 ngrok 之类的反代） */
function originOf(req) {
  const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '127.0.0.1:8787').split(',')[0].trim();
  return proto + '://' + host;
}

function safeFileName(s) {
  return String(s || '课件').replace(/[\\/:*?"<>|\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || '课件';
}

async function apiMakePpt(req, res) {
  const body = await readJSON(req);
  const slides = Array.isArray(body.slides) ? body.slides : [];
  if (!slides.length) return fail(res, 400, 'EMPTY_SLIDES', '至少需要一页内容');
  const result = ppt.build({
    title: body.title,
    subtitle: body.subtitle,
    author: body.author || '',
    footer: body.footer || '',
    theme: body.theme,
    slides
  });
  const id = 'p_' + crypto.randomBytes(8).toString('hex');
  const file = path.join(PPT_DIR, id + '.pptx');
  fs.writeFileSync(file, result.buffer);
  /* 记住标题，下载时用作文件名 */
  try { fs.writeFileSync(file + '.json', JSON.stringify({ name: safeFileName(body.title), pages: result.pages })); } catch (e) {}
  console.log(`[PPT] 生成 ${id} 《${safeFileName(body.title)}》 ${result.pages} 页 ${result.buffer.length} 字节`);
  return sendJSON(res, 200, {
    ok: true,
    id,
    pages: result.pages,
    bytes: result.buffer.length,
    name: safeFileName(body.title) + '.pptx',
    url: originOf(req) + '/api/ppt?id=' + id
  });
}

async function apiGetPpt(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const id = String(url.searchParams.get('id') || '').replace(/[^a-zA-Z0-9_]/g, '');
  if (!id) return fail(res, 400, 'BAD_ID', '缺少 id');
  const file = path.join(PPT_DIR, id + '.pptx');
  if (!fs.existsSync(file)) return fail(res, 404, 'NOT_FOUND', '这个 PPT 已经不存在了，请重新生成');
  let name = '课件.pptx';
  try {
    const meta = JSON.parse(fs.readFileSync(file + '.json', 'utf8'));
    if (meta && meta.name) name = meta.name + '.pptx';
  } catch (e) {}
  const buf = fs.readFileSync(file);
  res.writeHead(200, {
    'Content-Type': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    'Content-Length': buf.length,
    'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(name)
  });
  res.end(buf);
}

/* ============================== 路由 ============================== */const ROUTES = {
  'POST /api/sms/send': apiSmsSend,
  'POST /api/register': apiRegister,
  'POST /api/login/password': apiLoginPassword,
  'POST /api/login/sms': apiLoginSms,
  'GET /api/me': apiMe,
  'POST /api/logout': apiLogout,
  'GET /api/stats': apiStats,
  'GET /api/sms/status': apiSmsStatus,
  'GET /api/health': apiHealth,
  'GET /api/chat/status': apiChatStatus,
  'GET /api/tools': apiTools,
  'POST /api/chat': apiChat,
  'GET /api/conversations': apiConversations,
  'DELETE /api/conversations': apiDeleteConversation,
  'POST /api/conversation/append': apiAppendMessages,
  'POST /api/conversation/title': apiRenameConversation,
  'POST /api/files': apiUploadFile,
  'GET /api/files': apiFiles,
  'DELETE /api/files': apiDeleteFile,
  'GET /api/kg': apiKgSummary,
  'POST /api/kg/build': apiKgBuild,
  'GET /api/classes': apiClasses,
  'POST /api/classes': apiClasses,
  'POST /api/classes/join': apiJoinClass,
  'DELETE /api/classes': apiDeleteClass,
  'GET /api/analytics': apiAnalytics,
  'POST /api/analytics/build': apiAnalyticsBuild,
  'GET /api/works': apiWorks,
  'POST /api/works': apiWorkSave,
  'DELETE /api/works': apiWorkDelete,
  'GET /api/tasks': apiTasks,
  'POST /api/tasks': apiTasksSave,
  'POST /api/tasks/draft': apiTasksDraft,
  'POST /api/ppt': apiMakePpt,
  'GET /api/ppt': apiGetPpt
};

/* ---------- 跨域：前端与后端不同域时用，EC_CORS_ORIGIN 控制 ---------- */
function applyCors(req, res) {
  if (!CORS_ORIGIN) return false;
  const origin = req.headers.origin || '';
  const list = CORS_ORIGIN.split(',').map((s) => s.trim()).filter(Boolean);
  const allow = list.includes('*') ? '*' : (origin && list.includes(origin) ? origin : '');
  if (!allow) return false;
  res.setHeader('Access-Control-Allow-Origin', allow);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
  /* 双击本地文件（file://，Origin: null）访问本机服务时，Chrome 的私有网络访问要求这个头 */
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
  res.setHeader('Access-Control-Max-Age', '86400');
  return true;
}

/* ---------- 客户端 IP（反向代理后面要用 EC_TRUST_PROXY=1）---------- */
function clientIP(req) {
  if (TRUST_PROXY) {
    const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (fwd) return fwd;
  }
  return req.socket.remoteAddress || 'unknown';
}

/* ---------- 问答限流 ---------- */
function chatRateLimit(req, res) {
  const ip = clientIP(req);
  const now = Date.now();
  const rec = chatHits.get(ip);
  if (!rec || now - rec.start > CHAT_WINDOW) {
    chatHits.set(ip, { start: now, count: 1 });
    if (chatHits.size > 5000) chatHits.clear();
    return true;
  }
  rec.count++;
  if (rec.count > CHAT_LIMIT) {
    const wait = Math.ceil((CHAT_WINDOW - (now - rec.start)) / 1000);
    fail(res, 429, 'RATE_LIMITED', `提问太频繁，请 ${wait} 秒后再试`, null, { retryAfter: wait });
    return false;
  }
  return true;
}

/* 健康检查：云平台存活探针用 */
async function apiHealth(req, res) {
  let users = 0, convs = 0;
  try {
    users = db.prepare('SELECT COUNT(*) AS c FROM users').get().c;
    convs = db.prepare('SELECT COUNT(*) AS c FROM conversations').get().c;
  } catch (e) { /* 库还没建好 */ }
  return sendJSON(res, 200, {
    ok: true,
    uptimeSeconds: Math.round(process.uptime()),
    model: { provider: llm.config.provider, model: llm.config.model, hasKey: Boolean(llm.config.apiKey) },
    db: { file: DB_FILE, users, conversations: convs },
    sms: { mode: sms.config.mode, provider: sms.config.provider }
  });
}

const server = http.createServer(async (req, res) => {
  const pathname = (() => {
    try { return new URL(req.url, 'http://localhost').pathname; } catch { return '/'; }
  })();

  if (pathname.startsWith('/api/')) {
    applyCors(req, res);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }
    const handler = ROUTES[`${req.method} ${pathname}`];
    if (!handler) return fail(res, 404, 'NO_ROUTE', '接口不存在');
    if (pathname === '/api/chat' && req.method === 'POST' && !chatRateLimit(req, res)) return;
    try {
      await handler(req, res);
    } catch (e) {
      console.error('[错误]', e);
      if (!res.headersSent) fail(res, 500, 'SERVER_ERROR', '服务器错误，请查看服务日志');
    }
    return;
  }
  return serveStatic(req, res);
});

/* 空库时补演示账号（云端免费实例重启会清空磁盘） */
seedDemoUsers();

server.listen(PORT, HOST, () => {
  const shown = HOST === '0.0.0.0' ? 'localhost' : HOST;
  console.log('==============================================');
  console.log('  EduClaw 服务已启动');
  console.log(`  页面地址 : http://${shown}:${PORT}`);
  console.log(`  监听     : ${HOST}:${PORT}`);
  console.log(`  数据库   : ${DB_FILE}`);
  console.log(`  验证码   : ${CODE_TTL / 60} 分钟内有效，${RESEND_COOLDOWN} 秒后可重发`);
  console.log(`  短信通道 : ${sms.describe()}`);
  console.log(`  模型通道 : ${llm.describe()}${llm.config.apiKey ? '' : '  ⚠ 未配置 API Key'}`);
  console.log(`  跨域     : ${CORS_ORIGIN || '未开启（仅同源）'}`);
  console.log(`  问答限流 : 每 IP ${CHAT_LIMIT} 次 / ${Math.round(CHAT_WINDOW / 60000)} 分钟`);
  console.log('==============================================');

  if (process.env.EC_OPEN === '1') {
    const url = `http://${shown}:${PORT}`;
    try {
      const { spawn } = require('node:child_process');
      spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } catch (e) {
      console.log('请手动在浏览器打开：' + url);
    }
  }
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error(`[错误] 端口 ${PORT} 已被占用：可能已经启动过了，直接用浏览器打开 http://${HOST}:${PORT} 即可。`);
    console.error('       如需换端口：set EC_PORT=8788 && node server.js');
  } else {
    console.error('[错误]', e);
  }
  process.exitCode = 1;
});

/* 云平台停止实例时先优雅关闭 */
function shutdown(signal) {
  console.log(`[${signal}] 正在关闭…`);
  try { db.close(); } catch (e) {}
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

/* 兜底：任何未捕获异常都记录下来，避免进程静默退出把服务搞挂 */
process.on('uncaughtException', (e) => {
  console.error('[未捕获异常]', e && e.stack ? e.stack : e);
});
process.on('unhandledRejection', (e) => {
  console.error('[未处理的 Promise 拒绝]', e && e.stack ? e.stack : e);
});
