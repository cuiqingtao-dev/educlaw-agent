'use strict';
/**
 * 短信通道 · 演示模式
 * ---------------------------------------------------------------
 * 不调用任何外部服务，只把验证码打印到控制台。
 * 用于本机演示：页面会把这条"短信"以通知卡片的形式显示出来。
 */

module.exports = {
  name: 'console',
  label: '演示模式',
  /** 是否配置完整（演示模式永远可用） */
  isReady() {
    return true;
  },
  async send(phone, code) {
    const smsText = `【EduClaw】您的验证码是 ${code}，5 分钟内有效。请勿泄露给他人。`;
    console.log(`[SMS][演示模式] ${phone} 验证码 ${code}（未配置短信服务商，仅打印到控制台）`);
    return { ok: true, provider: 'console', demo: true, smsText };
  }
};
