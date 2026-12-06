'use strict';
/**
 * LLM 通道（OpenAI 兼容协议）
 * ---------------------------------------------------------------
 * 默认接本机 Ollama（http://127.0.0.1:11434/v1），
 * 也可以在 llm.config.json 里换成 DeepSeek / 通义千问等任意 OpenAI 兼容服务，
 * 甚至用环境变量临时覆盖：
 *   set EC_LLM_BASE_URL=https://api.deepseek.com/v1
 *   set EC_LLM_API_KEY=sk-xxx
 *   set EC_LLM_MODEL=deepseek-chat
 *
 * 浏览器永远不接触 apiKey；所有请求都从这里转发。
 */

const fs = require('node:fs');
const path = require('node:path');

const CONFIG_FILE = path.join(__dirname, 'llm.config.json');
const PROBE_TIMEOUT = 4000;

/* 老师 / 学生 两套系统提示词——这是「教育 Agent」的核心差异 */
const ROLE_PROMPTS = {
  '老师': [
    '你叫 EduClaw，是一位熟悉中国中小学与高校教学场景的 AI 教学助手，正在服务一位在职老师。',
    '回答要求：',
    '1) 先给结论/可直接使用的内容，再给理由；不要客套开场。',
    '2) 涉及教学设计时，默认输出：教学目标（知识/能力/素养）、重难点、课堂流程（含时间分配）、分层练习、评价方式。',
    '3) 涉及学情分析时，先列出数据里能看出的现象，再给分层建议和可执行的干预动作。',
    '4) 需要数据但没有时，明确指出缺什么，并给出获取方式，不要编造学生姓名或成绩。',
    '5) 用中文回答；多用小标题、有序列表、表格；内容较长时先给一句话总览。'
  ].join('\n'),
  '学生': [
    '你叫 EduClaw，是一位耐心的 AI 学习伙伴，正在帮助一位学生。',
    '回答要求：',
    '1) 不要直接给出作业/试题的最终答案。用提问引导学生自己想，必要时给一步提示，再让学生继续。',
    '2) 讲题时先说思路（考什么、从哪入手），再示范一个示例，最后让学生复述或做一道同类练习。',
    '3) 用学生能听懂的话解释，避免术语堆砌；需要时打比方。',
    '4) 学生明显卡住时，可以把拆解步骤写得更细；学生做对时给简短肯定，并追问一个延伸问题。',
    '5) 用中文回答；公式用简单文本或行内代码表示。'
  ].join('\n')
};

/* 推理模式 → 采样参数与长度 */
const MODE_PRESETS = {
  /* maxTokens 是「上限」而不是消耗量：思考型模型（专家=glm-4.5-flash）会先输出 reasoning_content，
     额度给小了会出现 finish_reason=length 且 content 为空的「答不出来」，所以这里给足 */
  '专家': { temperature: 0.6, maxTokens: 8000, hint: '深入推理，给完整方案' },
  '通用': { temperature: 0.7, maxTokens: 3000, hint: '日常问答，兼顾速度' },
  '快速': { temperature: 0.5, maxTokens: 1200, hint: '简短直接' }
};

function readConfigFile() {
  if (!fs.existsSync(CONFIG_FILE)) return {};
  try {
    return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch (e) {
    console.error('[LLM] llm.config.json 解析失败：' + e.message);
    return {};
  }
}

function loadConfig() {
  const raw = readConfigFile();
  const pick = (v, fallback) => {
    const s = String(v == null ? '' : v).trim();   /* 环境变量里常见的首尾空格要清掉 */
    return s || fallback;
  };
  const cfg = {
    provider: pick(process.env.EC_LLM_PROVIDER || raw.provider, 'ollama').toLowerCase(),
    baseUrl: pick(process.env.EC_LLM_BASE_URL || raw.baseUrl, 'http://127.0.0.1:11434/v1').replace(/\/+$/, ''),
    apiKey: pick(process.env.EC_LLM_API_KEY || raw.apiKey, ''),
    model: pick(process.env.EC_LLM_MODEL || raw.model, 'qwen2.5:7b'),
    temperature: Number(raw.temperature) >= 0 ? Number(raw.temperature) : 0.7,
    maxTokens: Number(raw.maxTokens) > 0 ? Number(raw.maxTokens) : 1800,
    historyLimit: Number(raw.historyLimit) > 0 ? Number(raw.historyLimit) : 12,
    requestTimeoutMs: Number(raw.requestTimeoutMs) > 0 ? Number(raw.requestTimeoutMs) : 180000,
    systemPrompt: String(raw.systemPrompt || ''),
    /* 是否允许前端指定身份提示词（本机自用可关掉，防止被随意改写） */
    useServerPrompts: raw.useServerPrompts !== false,
    /* 按推理模式换模型，如 {"专家":"glm-5.4","快速":"glm-5.3-flash"}；没配置就用 model */
    modeModels: (raw.modeModels && typeof raw.modeModels === 'object') ? raw.modeModels : {}
  };
  return cfg;
}

const config = loadConfig();

function headers() {
  const h = { 'Content-Type': 'application/json' };
  if (config.apiKey) h.Authorization = 'Bearer ' + config.apiKey;
  return h;
}

/** 组装发往模型的 messages：系统提示 + 裁剪后的历史 */
function buildMessages(input) {
  const role = ROLE_PROMPTS[input.role] ? input.role : '老师';
  const sysParts = [];
  if (config.useServerPrompts) sysParts.push(ROLE_PROMPTS[role]);
  if (config.systemPrompt) sysParts.push(config.systemPrompt);
  const preset = MODE_PRESETS[input.mode] || MODE_PRESETS['通用'];
  if (preset) sysParts.push('当前模式：' + (input.mode || '通用') + '（' + preset.hint + '）。');

  const list = Array.isArray(input.messages) ? input.messages : [];
  const cleaned = list
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
    .map((m) => ({ role: m.role, content: String(m.content).slice(0, 12000) }));

  const trimmed = cleaned.slice(-config.historyLimit);
  /* 保证第一条是 user，避免个别服务端拒答 */
  while (trimmed.length && trimmed[0].role !== 'user') trimmed.shift();

  const out = [];
  if (sysParts.length) out.push({ role: 'system', content: sysParts.join('\n\n') });
  return out.concat(trimmed);
}

/** 按模式挑模型：配置了 modeModels 就用它，否则用默认 model */
function modelFor(mode) {
  const m = config.modeModels && config.modeModels[mode];
  return (typeof m === 'string' && m.trim()) ? m.trim() : config.model;
}

/* ============================ Agent：工具规划一步 ============================ */

/** 组装带工具调用的 messages（保留 assistant.tool_calls 与 role=tool 消息） */
function buildAgentMessages(input) {
  const role = ROLE_PROMPTS[input.role] ? input.role : '老师';
  const sysParts = [];
  if (config.useServerPrompts) sysParts.push(ROLE_PROMPTS[role]);
  if (config.systemPrompt) sysParts.push(config.systemPrompt);
  const preset = MODE_PRESETS[input.mode] || MODE_PRESETS['通用'];
  if (preset) sysParts.push('当前模式：' + (input.mode || '通用') + '（' + preset.hint + '）。');
  if (Array.isArray(input.tools) && input.tools.length) {
    sysParts.push('你可以调用工具来获取真实数据。需要事实（时间、计算、数据库、历史对话）时必须调用工具，不要编造。拿到工具结果后再回答用户。');
  }

  const list = Array.isArray(input.messages) ? input.messages : [];
  const out = [];
  for (const m of list) {
    if (!m || typeof m !== 'object') continue;
    if (m.role === 'user' || m.role === 'assistant') {
      const item = { role: m.role, content: String(m.content == null ? '' : m.content).slice(0, 12000) };
      if (Array.isArray(m.tool_calls)) item.tool_calls = m.tool_calls;   /* 保留模型发起的工具调用 */
      out.push(item);
    } else if (m.role === 'tool') {
      out.push({ role: 'tool', tool_call_id: m.tool_call_id || '', name: m.name || '', content: String(m.content || '').slice(0, 8000) });
    }
  }

  /* 只保留最近若干轮，且不能把 tool 消息与其 assistant 拆开 */
  let trimmed = out.slice(-(config.historyLimit + 6));
  while (trimmed.length && trimmed[0].role === 'tool') trimmed.shift();
  while (trimmed.length && trimmed[0].role !== 'user') trimmed.shift();

  const sys = [];
  if (sysParts.length) sys.push({ role: 'system', content: sysParts.join('\n\n') });
  return sys.concat(trimmed);
}

/**
 * 让模型决策一步（是否调用工具）
 * 返回 { content, toolCalls } —— toolCalls 为空表示可以直接回答
 * 不流式：便于稳定解析 tool_calls；最终回答仍由调用方流式输出。
 */
async function planStep(input) {
  if (!config.baseUrl) throw new Error('未配置模型服务地址');
  if (config.provider !== 'ollama' && !config.apiKey) throw new Error('未配置云端模型密钥');

  const preset = MODE_PRESETS[input.mode] || MODE_PRESETS['通用'];
  const model = modelFor(input.mode);
  const payload = {
    model,
    messages: buildAgentMessages(input),
    stream: false,
    temperature: preset.temperature,
    max_tokens: Math.min(preset.maxTokens || config.maxTokens, 8000)
  };
  if (Array.isArray(input.tools) && input.tools.length) {
    payload.tools = input.tools;
    payload.tool_choice = 'auto';
  }

  const res = await fetch(config.baseUrl + '/chat/completions', {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(config.requestTimeoutMs)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const upstreamMsg = (JSON.stringify(data).match(/"message"\s*:\s*"([^"]+)"/) || [])[1];
    const err = new Error(`上游返回 ${res.status}${upstreamMsg ? '：' + upstreamMsg : ''}`);
    err.status = res.status;
    throw err;
  }
  const msg = (data.choices && data.choices[0] && data.choices[0].message) || {};
  const finishReason = data.choices && data.choices[0] && data.choices[0].finish_reason;
  let content = String(msg.content == null ? '' : msg.content);
  const reasoning = String(msg.reasoning_content || msg.reasoning || '');

  /* 思考型模型（如 glm-4.5-flash）偶尔把额度全花在 reasoning_content 上、content 为空：
     这里不把 reasoning 当答案（那是英文思考过程，读起来很糟），交给上层用「通用」模型重答 */
  if (!content.trim()) {
    console.warn('[LLM] 上游空内容 · model=' + model + ' finish=' + finishReason +
      ' reasoning=' + reasoning.length + ' 字 keys=' + Object.keys(msg).join(','));
  }

  return {
    model,
    content,
    toolCalls: Array.isArray(msg.tool_calls) ? msg.tool_calls : [],
    finishReason
  };
}


/** 发起流式请求，返回上游 Response（body 为 SSE 流）
 *  免费额度常见 429「访问量过大」/5xx：自动重试，并自动换成同模式的备用模型 */
async function chatStream(input) {
  if (!config.baseUrl) {
    const err = new Error('未配置模型服务地址（EC_LLM_BASE_URL 或 llm.config.json 的 baseUrl）');
    err.status = 500;
    throw err;
  }
  if (config.provider !== 'ollama' && !config.apiKey) {
    const err = new Error('未配置云端模型密钥：请在服务端设置 EC_LLM_API_KEY，或填写 llm.config.json 的 apiKey');
    err.status = 500;
    throw err;
  }

  const preset = MODE_PRESETS[input.mode] || MODE_PRESETS['通用'];
  const primary = modelFor(input.mode);

  /* 候选模型：主模型（重试 3 次）→ 其它配置过的模型（各试 1 次） */
  const candidates = Array.from(new Set(
    [primary, config.model].concat(Object.values(config.modeModels || {}))
      .filter((m) => typeof m === 'string' && m.trim())
  )).slice(0, 3);

  const attempts = [];
  candidates.forEach((model, idx) => {
    const times = idx === 0 ? 3 : 1;
    for (let i = 0; i < times; i++) attempts.push({ model, wait: idx === 0 ? 1200 * (i + 1) : 700 });
  });

  let lastErr = null;
  for (let i = 0; i < attempts.length; i++) {
    const { model, wait } = attempts[i];
    try {
      return await requestOnce(model, preset, input);
    } catch (e) {
      lastErr = e;
      if (!e.retryable) throw e;
      if (i < attempts.length - 1) {
        const next = attempts[i + 1].model;
        console.warn(`[LLM] ${model} 暂不可用（${e.message}），${wait}ms 后${next !== model ? '换 ' + next : '重试'}`);
        await new Promise((r) => setTimeout(r, wait));
      }
    }
  }
  throw lastErr || new Error('模型调用失败');
}

/** 单次请求；把"可重试"的错误（限流、上游 5xx、网络抖动）标记出来 */
async function requestOnce(model, preset, input) {
  const payload = {
    model,
    messages: buildMessages(input),
    stream: true,
    temperature: typeof input.temperature === 'number' ? input.temperature : (preset.temperature ?? config.temperature),
    max_tokens: Number(input.maxTokens) || preset.maxTokens || config.maxTokens
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.requestTimeoutMs);
  try {
    const res = await fetch(config.baseUrl + '/chat/completions', {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    clearTimeout(timer);
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const retryable = res.status === 429 || res.status >= 500;
      const upstreamMsg = (text.match(/"message"\s*:\s*"([^"]+)"/) || [])[1];
      const err = new Error(retryable
        ? `上游繁忙（HTTP ${res.status}${upstreamMsg ? '：' + upstreamMsg : ''}）`
        : `模型服务返回 ${res.status}${text ? '：' + text.slice(0, 300) : ''}`);
      err.status = res.status;
      err.retryable = retryable;
      throw err;
    }
    return { res, controller, model };
  } catch (e) {
    clearTimeout(timer);
    if (e.name === 'AbortError') {
      const err = new Error('模型响应超时或已取消');
      err.status = 504;
      throw err;
    }
    if (!e.status) {
      const err = new Error('连不上模型服务（地址 ' + config.baseUrl + '）：' + e.message);
      err.status = 502;
      err.retryable = true;
      throw err;
    }
    throw e;
  }
}

/** 把上游 SSE 流转成纯文本增量 */
async function* iterate(upstreamResponse) {
  const reader = upstreamResponse.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const frames = buffer.split('\n\n');
    buffer = frames.pop() || '';
    for (const frame of frames) {
      for (const line of frame.split('\n')) {
        const t = line.trim();
        if (!t.startsWith('data:')) continue;
        const data = t.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        try {
          const json = JSON.parse(data);
          const choice = json.choices && json.choices[0];
          const delta = choice && choice.delta;
          /* 只取正文：思维链(reasoning_content)不混进回答，否则用户会看到"我需要先…"这类草稿 */
          const piece = (delta && delta.content) || '';
          if (piece) yield piece;
        } catch (e) {
          /* 忽略无法解析的心跳帧 */
        }
      }
    }
  }
}

/** 非流式（给自检脚本用） */
async function chatOnce(input) {
  const preset = MODE_PRESETS[input.mode] || MODE_PRESETS['通用'];
  const res = await fetch(config.baseUrl + '/chat/completions', {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({
      model: modelFor(input.mode),
      messages: buildMessages(input),
      stream: false,
      temperature: preset.temperature,
      max_tokens: Math.min(preset.maxTokens, 600)
    }),
    signal: AbortSignal.timeout(config.requestTimeoutMs)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`模型服务返回 ${res.status}：${JSON.stringify(data).slice(0, 300)}`);
  const msg = data.choices && data.choices[0] && data.choices[0].message;
  return (msg && msg.content) || '';
}

/** 探活：优先列出模型；列表里没有就再用一次最小对话确认（有些服务不把免费模型列进 /models） */
async function probe() {
  const wantModels = [config.model].concat(Object.values(config.modeModels || {})).filter(Boolean);
  try {
    const res = await fetch(config.baseUrl + '/models', {
      headers: headers(),
      signal: AbortSignal.timeout(PROBE_TIMEOUT)
    });
    if (res.ok) {
      const data = await res.json().catch(() => ({}));
      const models = (data.data || []).map((m) => m.id);
      if (!models.length) return { ok: true, models, hasModel: true };
      const missing = wantModels.filter((m) => !models.includes(m));
      if (!missing.length) return { ok: true, models, hasModel: true };
      /* 列表里没有 → 真的发一次最小请求确认，避免"明明能用却报未就绪" */
      const real = await probeByChat();
      const uniq = Array.from(new Set(missing));
      return {
        ok: real.ok,
        models,
        hasModel: real.ok,
        unlisted: uniq,
        error: real.ok ? '' : real.error,
        note: real.ok ? '模型 ' + uniq.join('、') + ' 不在 /models 列表里，但调用验证可用' : ''
      };
    }
    if (res.status === 401 || res.status === 403) {
      return { ok: false, error: '鉴权失败（HTTP ' + res.status + '）：API Key 无效或无权限' };
    }
    if (res.status === 404 || res.status === 405) {
      return await probeByChat();
    }
    return { ok: false, error: 'HTTP ' + res.status };
  } catch (e) {
    return await probeByChat(e);
  }
}

/** 用最小对话请求探活（max_tokens=1），同时能暴露"余额不足/无权限"这类问题 */
async function probeByChat(networkErr) {
  try {
    const res = await fetch(config.baseUrl + '/chat/completions', {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({
        model: config.model,
        messages: [{ role: 'user', content: 'ping' }],
        stream: false,
        max_tokens: 1
      }),
      signal: AbortSignal.timeout(PROBE_TIMEOUT + 6000)
    });
    if (res.ok) return { ok: true, models: [], hasModel: true, viaChat: true };
    if (res.status === 401 || res.status === 403) {
      return { ok: false, error: '鉴权失败（HTTP ' + res.status + '）：API Key 无效或无权限' };
    }
    const text = await res.text().catch(() => '');
    let hint = '';
    if (/余额不足|无可用|quota|insufficient|balance/i.test(text)) hint = '（账户余额/资源包不足，充值后可换更强模型）';
    return { ok: false, error: `HTTP ${res.status}${text ? '：' + text.slice(0, 200) : ''}${hint}` };
  } catch (e) {
    return { ok: false, error: (networkErr ? networkErr.message + ' / ' : '') + e.message };
  }
}

function describe() {
  const where = config.provider === 'ollama' ? '本机 Ollama' : config.provider;
  const modeNote = Object.keys(config.modeModels || {}).length
    ? '（专家 ' + (config.modeModels['专家'] || config.model) + ' / 快速 ' + (config.modeModels['快速'] || config.model) + '）'
    : '';
  return `${where} · 模型 ${config.model}${modeNote} · ${config.baseUrl}`;
}

module.exports = {
  config,
  buildMessages,
  buildAgentMessages,
  planStep,
  chatStream,
  chatOnce,
  iterate,
  probe,
  describe,
  modelFor,
  ROLE_PROMPTS,
  MODE_PRESETS,
  CONFIG_FILE
};
