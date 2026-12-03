'use strict';
/**
 * 短信通道自检（不联网）：node sms/selftest.js
 * 校验阿里云签名相关的编码规则、参数组装、签名稳定性。
 */
const ali = require('./providers/aliyun');

let pass = 0;
let failCount = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { failCount++; console.log('  ✗ ' + name + (extra ? ' → ' + extra : '')); }
}

console.log('阿里云短信通道自检：');

/* 1. URL 编码规则（阿里云文档要求：空格 %20、* %2A、~ 不编码） */
check('percentEncode 空格 → %20', ali.percentEncode('a b') === 'a%20b', ali.percentEncode('a b'));
check('percentEncode * → %2A', ali.percentEncode('a*b') === 'a%2Ab', ali.percentEncode('a*b'));
check('percentEncode ~ 不转义', ali.percentEncode('a~b') === 'a~b', ali.percentEncode('a~b'));
check('percentEncode 中文', ali.percentEncode('语文') === '%E8%AF%AD%E6%96%87', ali.percentEncode('语文'));

/* 2. 参数组装 */
const cfg = {
  accessKeyId: 'testKeyId',
  accessKeySecret: 'testSecret',
  signName: 'EduClaw',
  templateCode: 'SMS_000001',
  templateParamKey: 'code',
  regionId: 'cn-hangzhou'
};
const params = ali.buildParams(cfg, '13800138000', '123456');
check('Action=SendSms', params.Action === 'SendSms');
check('Version=2017-05-25', params.Version === '2017-05-25');
check('SignatureMethod=HMAC-SHA1', params.SignatureMethod === 'HMAC-SHA1');
check('SignatureVersion=1.0', params.SignatureVersion === '1.0');
check('PhoneNumbers 正确', params.PhoneNumbers === '13800138000');
check('TemplateParam 含验证码', JSON.parse(params.TemplateParam).code === '123456', params.TemplateParam);
check('Timestamp 为 UTC Z 格式', /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(params.Timestamp), params.Timestamp);
check('SignatureNonce 唯一', ali.buildParams(cfg, '13800138000', '123456').SignatureNonce !== params.SignatureNonce);

/* 3. 规范化字符串按 key 排序 */
const canonical = ali.canonicalize({ b: '2', a: '1', C: '3' });
check('参数按 key 排序拼接', canonical === 'C=3&a=1&b=2', canonical);

/* 4. 签名稳定且为 Base64 */
const s1 = ali.sign(canonical, cfg.accessKeySecret);
const s2 = ali.sign(canonical, cfg.accessKeySecret);
check('相同输入签名一致', s1 === s2);
check('签名是 Base64（含 = 结尾或 24 位）', /^[A-Za-z0-9+/]{27}=$/.test(s1), s1);
check('换密钥签名变化', ali.sign(canonical, 'otherSecret') !== s1);

/* 5. 密钥占位文案时 isReady=false */
check('占位密钥判定为未配置', ali.isReady({
  accessKeyId: '在这里填阿里云 AccessKeyId',
  accessKeySecret: 'XXXX',
  signName: 'EduClaw',
  templateCode: 'SMS_XXXXXXX'
}) === false);
check('真实密钥判定为已配置', ali.isReady(cfg) === true);

console.log(`\n结果：通过 ${pass} 项，失败 ${failCount} 项`);
process.exit(failCount ? 1 : 0);
