'use strict';
/**
 * 工具注册表（Agent 的"手脚"）
 * ---------------------------------------------------------------
 * 新增一个工具只需两步：
 *   1. 在下面 TOOLS 里加一项：{ name, description, parameters, run }
 *      - parameters 用 JSON Schema 描述参数（模型据此生成调用）
 *      - run(args, ctx) 返回任意可 JSON 序列化的结果
 *   2. 重启服务即可，模型会自动看到它
 *
 * 安全约束（重要）：
 *   - 工具在服务端执行，模型只能通过 JSON 参数调用，不能执行任意代码
 *   - query_db 只允许 SELECT，且表名白名单 + 自动 LIMIT
 *   - calc 只允许数字与四则运算符号，不用 eval 任意字符串
 *   - 每个工具都可以通过 ctx.role（老师/学生）做权限区分
 */

const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');

/* ============================ 工具实现 ============================ */

/** 1) 当前时间 */
const toolGetTime = {
  name: 'get_time',
  description: '获取当前日期与时间。用户问"现在几点""今天几号""今天星期几"时必须调用本工具，不要凭记忆回答。',
  parameters: {
    type: 'object',
    properties: {
      timezone: { type: 'string', description: 'IANA 时区，默认 Asia/Shanghai' }
    },
    required: []
  },
  run(args) {
    const tz = (args && args.timezone) || 'Asia/Shanghai';
    const now = new Date();
    const fmt = new Intl.DateTimeFormat('zh-CN', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      weekday: 'long', hour12: false
    });
    return {
      timezone: tz,
      text: fmt.format(now).replace(/\//g, '-'),
      iso: now.toISOString(),
      epochMs: now.getTime()
    };
  }
};

/** 2) 四则运算（只认数字和运算符，避免任意代码执行） */
const toolCalc = {
  name: 'calc',
  description: '精确计算数学表达式（加减乘除、括号、百分比、幂）。需要算数时用本工具，不要心算。',
  parameters: {
    type: 'object',
    properties: {
      expression: { type: 'string', description: '算术表达式，例如 (37*89+12)/5 或 2^10' }
    },
    required: ['expression']
  },
  run(args) {
    const raw = String((args && args.expression) || '').trim();
    if (!raw) throw new Error('expression 不能为空');
    if (raw.length > 200) throw new Error('表达式过长');
    /* 只允许：数字、+ - * / % ( ) . ^ 和空格 */
    if (!/^[0-9+\-*/%.()^ \t]+$/.test(raw)) throw new Error('表达式包含不允许的字符（只支持数字与 + - * / % ^ 括号）');
    const jsExpr = raw.replace(/\^/g, '**').replace(/%/g, '/100*');
    /* 二次校验替换后的字符串依然只含安全字符 */
    if (!/^[0-9+\-*/(). \t*]+$/.test(jsExpr)) throw new Error('表达式不合法');
    let value;
    try {
      value = Function('"use strict";return (' + jsExpr + ')')();
    } catch (e) {
      throw new Error('计算失败：' + e.message);
    }
    if (typeof value !== 'number' || !isFinite(value)) throw new Error('结果不是有效数字');
    return { expression: raw, value: Math.round(value * 1e10) / 1e10 };
  }
};

/** 3) 只读 SQL 查询（表名白名单 + 自动 LIMIT） */
const ALLOWED_TABLES = ['users', 'conversations', 'messages', 'sms_codes'];
const toolQueryDb = {
  name: 'query_db',
  description: '查询 EduClaw 自己的数据库（只读）。可用表：users（账号：phone/role/name/school/subject/grade/class_name/created_at）、conversations（会话：id/title/created_at/updated_at）、messages（消息：conv_id/role/content/created_at）、sms_codes（验证码：phone/purpose/tries）。只能写 SELECT 语句。',
  parameters: {
    type: 'object',
    properties: {
      sql: { type: 'string', description: '一条 SELECT 语句，例如 SELECT role, COUNT(*) c FROM users GROUP BY role' }
    },
    required: ['sql']
  },
  run(args, ctx) {
    const sql = String((args && args.sql) || '').trim();
    if (!sql) throw new Error('sql 不能为空');
    if (!/^(select|with)\b/i.test(sql)) throw new Error('只允许 SELECT / WITH 查询');
    if (/\b(insert|update|delete|drop|alter|attach|detach|pragma|create|replace|vacuum)\b/i.test(sql)) {
      throw new Error('检测到写操作，已拒绝（本工具只读）');
    }
    const tables = sql.match(/\bfrom\s+([a-z_][a-z0-9_]*)/gi) || [];
    const used = tables.map((t) => t.replace(/\bfrom\s+/i, '').toLowerCase());
    for (const t of used) {
      if (ALLOWED_TABLES.indexOf(t) < 0) throw new Error('不允许查询表：' + t + '（可用：' + ALLOWED_TABLES.join('、') + '）');
    }
    /* 学生身份只允许看自己的账号信息 */
    let finalSql = sql;
    if (ctx && ctx.role === '学生' && /\busers\b/i.test(sql) && !/phone\s*=/i.test(sql)) {
      throw new Error('学生身份只能按自己的手机号查询 users 表');
    }
    if (!/\blimit\b/i.test(finalSql)) finalSql += ' LIMIT 50';
    const db = ctx.db;
    const rows = db.prepare(finalSql).all();
    return { sql: finalSql, rowCount: rows.length, rows: rows.slice(0, 50) };
  }
};

/** 4) 搜索历史对话（关键词） */
const toolSearchMessages = {
  name: 'search_messages',
  description: '在自己/所有历史对话消息里做关键词搜索，返回命中片段。用户问"我之前问过…""上次那个教案"时使用。',
  parameters: {
    type: 'object',
    properties: {
      keyword: { type: 'string', description: '要搜索的关键词' },
      limit: { type: 'number', description: '返回条数，默认 5，最多 20' }
    },
    required: ['keyword']
  },
  run(args, ctx) {
    const kw = String((args && args.keyword) || '').trim();
    if (!kw) throw new Error('keyword 不能为空');
    const limit = Math.min(Math.max(Number(args && args.limit) || 5, 1), 20);
    const rows = ctx.db.prepare(
      `SELECT m.conv_id, m.role, substr(m.content, 1, 300) AS snippet, m.created_at, c.title
       FROM messages m LEFT JOIN conversations c ON c.id = m.conv_id
       WHERE m.content LIKE ? ORDER BY m.id DESC LIMIT ?`
    ).all('%' + kw + '%', limit);
    return { keyword: kw, hits: rows.length, results: rows };
  }
};

/* ============================ 注册表 ============================ */

/** 5) 列出我上传的课件 */
const toolListCourseware = {
  name: 'list_courseware',
  description: '列出当前用户上传到「课件库」的文件（id、文件名、正文字数、上传时间）。用户说"我的课件""我上传的文件""课件库里有什么"时先调用它。',
  parameters: { type: 'object', properties: {}, required: [] },
  run(args, ctx) {
    if (!ctx || !ctx.db) throw new Error('缺少数据库上下文');
    const rows = ctx.db.prepare(
      'SELECT id, orig_name AS name, chars, size, created_at FROM files WHERE user_phone = ? ORDER BY created_at DESC LIMIT 20'
    ).all(ctx.userPhone || '');
    return { count: rows.length, files: rows };
  }
};

/** 6) 读取某个课件的正文（供出配套练习、总结要点等） */
const toolReadCourseware = {
  name: 'read_courseware',
  description: '读取「课件库」里某个文件的正文文字。用户让你"根据我的课件出题/做练习/总结"时必须先调用本工具拿到正文，不要凭空编。不传 fileId 时读最近上传的那份。',
  parameters: {
    type: 'object',
    properties: {
      fileId: { type: 'string', description: '课件 id（先用 list_courseware 查）；留空表示最近上传的一份' },
      offset: { type: 'number', description: '从第几个字开始读，默认 0' },
      maxChars: { type: 'number', description: '本次最多读多少字，默认 2500，上限 3500' }
    },
    required: []
  },
  run(args, ctx) {
    if (!ctx || !ctx.db) throw new Error('缺少数据库上下文');
    const phone = ctx.userPhone || '';
    let row;
    if (args && args.fileId) {
      row = ctx.db.prepare('SELECT id, orig_name, text, chars FROM files WHERE id = ? AND user_phone = ?').get(String(args.fileId), phone);
      if (!row) throw new Error('没有找到这份课件：' + args.fileId);
    } else {
      row = ctx.db.prepare('SELECT id, orig_name, text, chars FROM files WHERE user_phone = ? ORDER BY created_at DESC LIMIT 1').get(phone);
      if (!row) throw new Error('课件库里还没有文件，请先上传课件');
    }
    const text = String(row.text || '');
    if (!text.trim()) {
      throw new Error(`《${row.orig_name}》读不出正文（可能是 PDF / PPT / 图片）。请换 txt / md / docx 格式重新上传`);
    }
    const offset = Math.max(0, Number((args && args.offset) || 0));
    const maxChars = Math.min(Math.max(Number((args && args.maxChars) || 2500), 200), 3500);
    const slice = text.slice(offset, offset + maxChars);
    return {
      id: row.id,
      name: row.orig_name,
      totalChars: row.chars || text.length,
      offset,
      returned: slice.length,
      hasMore: offset + slice.length < text.length,
      text: slice
    };
  }
};

/** 7) 生成 PPT 课件（真正生成 .pptx 文件并给出下载链接） */
const toolMakePpt = {
  name: 'make_ppt',
  description: '根据给定的大纲真正生成一个 .pptx 课件文件，并返回可直接点击的下载链接。用户说"做一个PPT""生成课件""帮我把这节课做成幻灯片"时必须调用本工具。生成完把返回的 url 用 Markdown 链接原样告诉用户。',
  parameters: {
    type: 'object',
    properties: {
      title: { type: 'string', description: '课件标题，例如：《光合作用》第一课时' },
      subtitle: { type: 'string', description: '副标题，例如：初二生物 · 人教版' },
      theme: { type: 'string', description: '配色：default（紫）/ green（绿）/ blue（蓝）/ warm（暖橙），默认 default' },
      slides: {
        type: 'array',
        description: '正文页列表（不含封面和结尾页，工具会自动加）。建议 4~12 页。',
        items: {
          type: 'object',
          properties: {
            title: { type: 'string', description: '这一页的标题，例如：教学目标' },
            bullets: { type: 'array', items: { type: 'string' }, description: '这一页的要点，每条一句话，最多 6 条' }
          },
          required: ['title', 'bullets']
        }
      }
    },
    required: ['title', 'slides']
  },
  run(args, ctx) {
    const ppt = require('../ppt');
    const fs = require('node:fs');
    const path = require('node:path');
    const crypto = require('node:crypto');
    const slides = Array.isArray(args && args.slides) ? args.slides : [];
    if (!slides.length) throw new Error('slides 不能为空');
    const out = ppt.build({
      title: args.title,
      subtitle: args.subtitle,
      theme: args.theme,
      author: ctx && ctx.userPhone ? '' : '',
      slides
    });
    const dataDir = (ctx && ctx.dataDir) || path.join(__dirname, '..', 'data');
    const dir = path.join(dataDir, 'ppt');
    try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {}
    const id = 'p_' + crypto.randomBytes(8).toString('hex');
    fs.writeFileSync(path.join(dir, id + '.pptx'), out.buffer);
    const name = String(args.title || '课件').replace(/[\\/:*?"<>|]+/g, ' ').trim().slice(0, 50) || '课件';
    try { fs.writeFileSync(path.join(dir, id + '.pptx.json'), JSON.stringify({ name, pages: out.pages })); } catch (e) {}
    const base = (ctx && ctx.origin) || '';
    return {
      ok: true,
      pages: out.pages,
      bytes: out.buffer.length,
      name: name + '.pptx',
      url: base + '/api/ppt?id=' + id,
      tip: '把这个 url 用 Markdown 链接给用户，例如：[点击下载课件](' + base + '/api/ppt?id=' + id + ')，点击即可下载 .pptx'
    };
  }
};

/** 8) 在课程资料切块里做关键词检索 */
const toolSearchCourseware = {
  name: 'search_courseware',
  description: '在当前用户上传的课程资料（教材/课件/习题的正文切块）里按关键词检索原文片段。用户问"我的资料里怎么写的""课件上怎么讲的""资料里有没有提到X"时必须先调用本工具，不要凭空回答。',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: '关键词或短语，例如「光合作用」「二次函数顶点」' },
      limit: { type: 'number', description: '返回条数，默认 4，最多 8' }
    },
    required: ['query']
  },
  run(args, ctx) {
    if (!ctx || !ctx.db) throw new Error('缺少数据库上下文');
    const kw = String((args && args.query) || '').trim();
    if (!kw) throw new Error('query 不能为空');
    const limit = Math.min(Math.max(Number(args.limit) || 4, 1), 8);
    const rows = ctx.db.prepare(
      `SELECT c.file_id, f.orig_name AS name, c.idx, substr(c.text, 1, 380) AS snippet
         FROM chunks c LEFT JOIN files f ON f.id = c.file_id
        WHERE c.user_phone = ? AND c.text LIKE ?
        ORDER BY c.id LIMIT ?`
    ).all(ctx.userPhone || '', '%' + kw + '%', limit);
    return { query: kw, hits: rows.length, results: rows };
  }
};

const TOOLS = [toolGetTime, toolCalc, toolQueryDb, toolSearchMessages, toolListCourseware, toolReadCourseware, toolMakePpt, toolSearchCourseware];

/** 给模型看的工具定义（OpenAI / 智谱通用格式） */
const defs = TOOLS.map((t) => ({
  type: 'function',
  function: { name: t.name, description: t.description, parameters: t.parameters }
}));

/** 执行工具：统一异常处理，永远返回可序列化结果 */
async function run(name, args, ctx) {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return { error: '未知工具：' + name };
  try {
    const result = await tool.run(args || {}, ctx || {});
    return result;
  } catch (e) {
    return { error: e.message };
  }
}

function list() {
  return TOOLS.map((t) => ({ name: t.name, description: t.description }));
}

module.exports = { TOOLS, defs, run, list };
