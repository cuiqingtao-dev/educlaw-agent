const ppt = require('..\\ppt');
const fs = require('node:fs');
const zlib = require('node:zlib');
const out = ppt.build({
  title: '《光合作用》第一课时',
  subtitle: '初二生物 · 人教版',
  author: '王小明',
  theme: 'green',
  slides: [
    { title: '教学目标', bullets: ['理解光合作用的概念与总反应式', '说出光反应与暗反应的场所与产物', '能分析光照强度对光合速率的影响'] },
    { title: '教学重难点', bullets: ['重点：光反应与暗反应的区别', '难点：ATP 与 NADPH 的去向'] },
    { title: '课堂小结', bullets: ['光合作用为生物提供有机物和氧气', '影响因素：光照、CO2、温度'] }
  ]
});
fs.writeFileSync('D:\\Users\\崔庆涛\\Desktop\\测试课件.pptx', out.buffer);
console.log('生成成功：' + out.buffer.length + ' 字节，共 ' + out.pages + ' 页');
/* 用自研 ZIP 读取器反查部件 */
function list(buf) {
  const names = [];
  let i = 0;
  while (i + 30 < buf.length) {
    if (buf.readUInt32LE(i) !== 0x04034b50) { i++; continue; }
    const compSize = buf.readUInt32LE(i + 18);
    const nameLen = buf.readUInt16LE(i + 26);
    const extraLen = buf.readUInt16LE(i + 28);
    const name = buf.slice(i + 30, i + 30 + nameLen).toString('utf8');
    names.push(name);
    i = i + 30 + nameLen + extraLen + compSize;
  }
  return names;
}
const names = list(out.buffer);
console.log('部件数：' + names.length);
names.forEach((n) => console.log('  · ' + n));
const ok = ['[Content_Types].xml', 'ppt/presentation.xml', 'ppt/slideMasters/slideMaster1.xml',
  'ppt/slideLayouts/slideLayout1.xml', 'ppt/theme/theme1.xml', 'ppt/slides/slide1.xml'].every((n) => names.indexOf(n) >= 0);
console.log(ok ? '✅ 关键部件齐全' : '❌ 缺部件');
