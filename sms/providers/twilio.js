'use strict';
/**
 * 短信通道 · Twilio Messages API
 * ---------------------------------------------------------------
 * 需要配置（sms.config.json → twilio）：
 *   accountSid  Account SID（AC 开头）
 *   authToken   Auth Token
 *   from        发信号码（带国际区号，如 +12025550123）
 */

const TIMEOUT_MS = 12000;

function filled(v) {
  return Boolean(v) && String(v).trim().length > 0 && !/在这里|请填|XXXX|xxxx|xxxxxx/i.test(String(v));
}

module.exports = {
  name: 'twilio',
  label: 'Twilio',

  isReady(cfg) {
    return filled(cfg.accountSid) && filled(cfg.authToken) && filled(cfg.from);
  },

  async send(phone, code, cfg) {
    const smsText = `【EduClaw】您的验证码是 ${code}，5 分钟内有效。请勿泄露给他人。`;
    const auth = Buffer.from(cfg.accountSid + ':' + cfg.authToken).toString('base64');
    const body = new URLSearchParams({
      To: phone.startsWith('+') ? phone : '+' + phone,
      From: cfg.from,
      Body: smsText
    });

    let res;
    try {
      res = await fetch(
        `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(cfg.accountSid)}/Messages.json`,
        {
          method: 'POST',
          headers: { Authorization: 'Basic ' + auth, 'Content-Type': 'application/x-www-form-urlencoded' },
          body,
          signal: AbortSignal.timeout(TIMEOUT_MS)
        }
      );
    } catch (e) {
      throw new Error('无法连接 Twilio（网络不通或超时）：' + e.message);
    }

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(`Twilio 返回 ${res.status}${data.message ? '：' + data.message : ''}`);
    }
    return { ok: true, provider: 'twilio', id: data.sid || null, smsText };
  }
};
