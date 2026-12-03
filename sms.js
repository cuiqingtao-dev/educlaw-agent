'use strict';
/**
 * 短信通道调度器
 * ---------------------------------------------------------------
 * 通道（模块）都在 sms/providers/ 下，新增服务商只要：
 *   1. 在 sms/providers/ 新建 xxx.js，导出 { name, label, isReady(cfg), send(phone, code, cfg) }
 *   2. 在下面的 PROVIDERS 里注册一行
 *   3. sms.config.json 里 provider 改成 "xxx"
 *
 * 可用通道：
 *   aliyun  —— 阿里云短信（Dysmsapi，国内号码推荐）
 *   twilio  —— Twilio（海外号码）
 *   console —— 演示模式（不发短信，页面以通知卡片形式展示"收到的短信"）
 *
 * 配置优先级：环境变量 > sms.config.json > 默认（console）
 */

const fs = require('node:fs');
const path = require('node:path');

const CONFIG_FILE = path.join(__dirname, 'sms.config.json');

const PROVIDERS = {
  aliyun: require('./sms/providers/aliyun'),
  twilio: require('./sms/providers/twilio'),
  console: require('./sms/providers/console')
};

function readConfigFile() {
  if (!fs.existsSync(CONFIG_FILE)) return {};
  try {
    return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch (e) {
    console.error('[SMS] sms.config.json 解析失败：' + e.message);
    return {};
  }
}

function truthy(v) {
  return /^(1|true|yes|on)$/i.test(String(v || '').trim());
}

function loadConfig() {
  const raw = readConfigFile();
  const aliyun = Object.assign({}, raw.aliyun);
  const twilio = Object.assign({}, raw.twilio);

  if (process.env.EC_ALIYUN_KEY_ID) aliyun.accessKeyId = process.env.EC_ALIYUN_KEY_ID;
  if (process.env.EC_ALIYUN_KEY_SECRET) aliyun.accessKeySecret = process.env.EC_ALIYUN_KEY_SECRET;
  if (process.env.EC_ALIYUN_SIGN_NAME) aliyun.signName = process.env.EC_ALIYUN_SIGN_NAME;
  if (process.env.EC_ALIYUN_TEMPLATE_CODE) aliyun.templateCode = process.env.EC_ALIYUN_TEMPLATE_CODE;
  if (process.env.EC_TWILIO_SID) twilio.accountSid = process.env.EC_TWILIO_SID;
  if (process.env.EC_TWILIO_TOKEN) twilio.authToken = process.env.EC_TWILIO_TOKEN;
  if (process.env.EC_TWILIO_FROM) twilio.from = process.env.EC_TWILIO_FROM;

  const requested = String(process.env.EC_SMS_PROVIDER || raw.provider || 'console').toLowerCase();

  const cfg = {
    aliyun: {
      accessKeyId: aliyun.accessKeyId || '',
      accessKeySecret: aliyun.accessKeySecret || '',
      signName: aliyun.signName || '',
      templateCode: aliyun.templateCode || '',
      templateParamKey: aliyun.templateParamKey || 'code',
      regionId: aliyun.regionId || 'cn-hangzhou',
      extraParams: aliyun.extraParams || null
    },
    twilio: {
      accountSid: twilio.accountSid || '',
      authToken: twilio.authToken || '',
      from: twilio.from || ''
    }
  };

  /* 选中的通道是否存在、是否配置完整；不满足就回落演示模式 */
  let provider = PROVIDERS[requested] ? requested : 'console';
  let fallbackReason = '';
  if (provider !== 'console' && !PROVIDERS[provider].isReady(cfg[provider])) {
    fallbackReason = `通道 ${requested} 的密钥未填完整，已回落到演示模式`;
    provider = 'console';
  }
  if (!PROVIDERS[requested]) {
    fallbackReason = `没有名为 ${requested} 的短信通道，已回落到演示模式`;
  }

  return {
    provider,
    requested,
    fallbackReason,
    mode: provider === 'console' ? 'demo' : 'real',
    /* 真实通道下是否仍把短信内容显示在页面上（仅调试用，默认关闭） */
    preview: truthy(process.env.EC_SMS_PREVIEW) || truthy(raw.previewSmsOnPage),
    aliyun: cfg.aliyun,
    twilio: cfg.twilio
  };
}

const config = loadConfig();

async function send(phone, code) {
  const provider = PROVIDERS[config.provider];

  if (config.provider === 'console') {
    return provider.send(phone, code);
  }

  try {
    const result = await provider.send(phone, code, config[config.provider] || {});
    console.log(`[SMS][${provider.label}] 已发送到 ${phone}，id=${result.id || '-'}`);
    return result;
  } catch (e) {
    console.error(`[SMS][${provider.label}] 发送失败：${e.message}`);
    return { ok: false, provider: config.provider, error: e.message };
  }
}

function describe() {
  if (config.fallbackReason) {
    return `演示模式（${config.fallbackReason}）`;
  }
  if (config.mode === 'demo') {
    return '演示模式（未配置短信服务商，页面以「短信通知」形式展示验证码）';
  }
  const p = PROVIDERS[config.provider];
  if (config.provider === 'aliyun') {
    return `${p.label}（签名 ${config.aliyun.signName} / 模板 ${config.aliyun.templateCode}）` +
      (config.preview ? ' · 页面同时显示短信内容（调试预览已开启）' : '');
  }
  return `${p.label}（发信号码 ${config.twilio.from}）` +
    (config.preview ? ' · 页面同时显示短信内容（调试预览已开启）' : '');
}

module.exports = { config, send, describe, CONFIG_FILE, PROVIDERS };
