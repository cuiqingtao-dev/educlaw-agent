'use strict';
/**
 * 短信通道 · 阿里云短信服务（Dysmsapi 2017-05-25）
 * ---------------------------------------------------------------
 * 纯 Node 实现，无需安装 aliyun SDK：
 *   RPC 风格请求 + HMAC-SHA1 签名（SignatureVersion 1.0）
 *
 * 需要配置（sms.config.json → aliyun）：
 *   accessKeyId      RAM 子账号的 AccessKeyId（建议只授予 AliyunDysmsFullAccess）
 *   accessKeySecret  AccessKeySecret
 *   signName         短信签名，如 "EduClaw"（控制台审核通过后才有）
 *   templateCode     模板 CODE，如 "SMS_123456789"
 *   templateParamKey 模板里的变量名，默认 "code"
 *   regionId         默认 "cn-hangzhou"
 *
 * 文档：https://help.aliyun.com/zh/sms/developer-reference/api-dysmsapi-2017-05-25-sendsms
 */

const crypto = require('node:crypto');

const ENDPOINT = 'https://dysmsapi.aliyuncs.com/';
const TIMEOUT_MS = 12000;
const API_VERSION = '2017-05-25';

/* 常见错误码 → 人话，方便直接看出是签名没审核还是余额不足 */
const ERROR_HINTS = {
  'InvalidAccessKeyId.NotFound': 'AccessKeyId 不存在，请检查配置',
  'SignatureDoesNotMatch': '签名计算不匹配，请检查 AccessKeySecret 是否正确',
  'Forbidden.AccessKeyDisabled': 'AccessKey 已被禁用',
  'Forbidden.RAM': 'RAM 子账号没有短信权限，需要授予 AliyunDysmsFullAccess',
  'isv.SMS_SIGNATURE_ILLEGAL': '短信签名未审核通过或不存在',
  'isv.SMS_TEMPLATE_ILLEGAL': '短信模板未审核通过或不存在',
  'isv.MOBILE_NUMBER_ILLEGAL': '手机号码格式不正确',
  'isv.AMOUNT_NOT_ENOUGH': '账户余额不足，请先充值',
  'isv.OUT_OF_SERVICE': '短信服务已停止（可能欠费）',
  'isv.BUSINESS_LIMIT_CONTROL': '触发发送频率限制，请稍后再试',
  'isv.DAY_LIMIT_CONTROL': '触发单日发送量限制',
  'isv.INVALID_PARAMETERS': '参数不正确：请确认签名、模板与模板变量名是否匹配',
  'isv.PARAM_LENGTH_LIMIT': '短信内容超长',
  'isp.RAM_PERMISSION_DENY': 'RAM 权限不足，无法发送短信'
};

/** 阿里云要求的 URL 编码规则 */
function percentEncode(str) {
  return encodeURIComponent(str)
    .replace(/\+/g, '%20')
    .replace(/\*/g, '%2A')
    .replace(/%7E/g, '~');
}

/** 组装签名参数（导出便于单测） */
function buildParams(cfg, phone, code) {
  const templateParam = Object.assign(
    { [cfg.templateParamKey || 'code']: code },
    cfg.extraParams && typeof cfg.extraParams === 'object' ? cfg.extraParams : {}
  );
  return {
    AccessKeyId: cfg.accessKeyId,
    Action: 'SendSms',
    Format: 'JSON',
    PhoneNumbers: String(phone),
    RegionId: cfg.regionId || 'cn-hangzhou',
    SignName: cfg.signName,
    SignatureMethod: 'HMAC-SHA1',
    SignatureNonce: crypto.randomUUID(),
    SignatureVersion: '1.0',
    TemplateCode: cfg.templateCode,
    TemplateParam: JSON.stringify(templateParam),
    Timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    Version: API_VERSION
  };
}

/** 计算 RPC 签名（导出便于单测） */
function sign(canonicalQuery, accessKeySecret) {
  const stringToSign = 'POST&' + percentEncode('/') + '&' + percentEncode(canonicalQuery);
  return crypto.createHmac('sha1', accessKeySecret + '&').update(stringToSign).digest('base64');
}

function canonicalize(params) {
  return Object.keys(params)
    .sort()
    .map((k) => percentEncode(k) + '=' + percentEncode(params[k]))
    .join('&');
}

function filled(v) {
  return Boolean(v) && String(v).trim().length > 0 && !/在这里|请填|XXXX|xxxx|xxxxxx/i.test(String(v));
}

module.exports = {
  name: 'aliyun',
  label: '阿里云短信',
  percentEncode,
  buildParams,
  sign,
  canonicalize,

  isReady(cfg) {
    return filled(cfg.accessKeyId) && filled(cfg.accessKeySecret) &&
           filled(cfg.signName) && filled(cfg.templateCode);
  },

  async send(phone, code, cfg) {
    const params = buildParams(cfg, phone, code);
    const canonicalQuery = canonicalize(params);
    const signature = sign(canonicalQuery, cfg.accessKeySecret);
    const body = canonicalQuery + '&Signature=' + percentEncode(signature);

    let res;
    try {
      res = await fetch(ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
        signal: AbortSignal.timeout(TIMEOUT_MS)
      });
    } catch (e) {
      throw new Error('无法连接阿里云短信服务（网络不通或超时）：' + e.message);
    }

    const data = await res.json().catch(() => ({}));
    if (data.Code !== 'OK') {
      const reason = ERROR_HINTS[data.Code] || data.Message || ('HTTP ' + res.status);
      const err = new Error(`${reason}（${data.Code || res.status}）`);
      err.raw = data;
      throw err;
    }

    /* 预览用的短信文案（真实文案由控制台模板决定，这里按常见模板拼一份给页面展示） */
    const smsText = `【${cfg.signName}】您的验证码是 ${code}，5 分钟内有效。请勿泄露给他人。`;
    return { ok: true, provider: 'aliyun', id: data.BizId || null, smsText };
  }
};
