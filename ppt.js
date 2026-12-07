'use strict';
/**
 * 极简 PPTX 生成器（零依赖）
 * ---------------------------------------------------------------
 * 输入：{ title, subtitle?, author?, slides: [{ title, bullets: [string] }] }
 * 输出：可直接用 PowerPoint / WPS / Keynote 打开的 .pptx（Buffer）
 *
 * 做法：手写最小 OOXML 部件 + 自带 ZIP 打包（store 模式，不压缩）
 *   [Content_Types].xml
 *   _rels/.rels
 *   ppt/presentation.xml (+ .rels)
 *   ppt/slideMasters/slideMaster1.xml (+ .rels)
 *   ppt/slideLayouts/slideLayout1.xml (+ .rels)
 *   ppt/theme/theme1.xml
 *   ppt/slides/slideN.xml (+ .rels)
 */

/* ---------------- ZIP（store 模式） ---------------- */
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
function zip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const f of files) {
    const nameBuf = Buffer.from(f.name, 'utf8');
    const data = Buffer.isBuffer(f.data) ? f.data : Buffer.from(String(f.data), 'utf8');
    const crc = crc32(data);

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);      /* version needed */
    lh.writeUInt16LE(0x0800, 6);  /* flag: UTF-8 文件名 */
    lh.writeUInt16LE(0, 8);       /* method: store */
    lh.writeUInt16LE(0, 10);      /* time */
    lh.writeUInt16LE(0x21, 12);   /* date: 1980-01-01 */
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(data.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    locals.push(lh, nameBuf, data);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);      /* version made by */
    cd.writeUInt16LE(20, 6);      /* version needed */
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(0, 10);      /* method */
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0x21, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(data.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(0, 30);      /* extra+comment 长度 */
    cd.writeUInt32LE(0, 34);      /* disk + internal attrs */
    cd.writeUInt32LE(0, 38);      /* external attrs */
    cd.writeUInt32LE(offset, 42);
    centrals.push(cd, nameBuf);

    offset += 30 + nameBuf.length + data.length;
  }
  const central = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(central.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, central, eocd]);
}

/* ---------------- XML 小工具 ---------------- */
function xesc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}
const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n';
const NS = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
  'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
  'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';

/* 空白的 spTree 头部（每组形状都需要） */
function spTreeHead() {
  return '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
    '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/>' +
    '<a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>';
}

/* 文本框：多段落（每段可设定字号/加粗/颜色/项目符号） */
function textBox(id, name, x, y, cx, cy, paras, opt) {
  opt = opt || {};
  const body = paras.map((p) => {
    const runs = (Array.isArray(p.runs) ? p.runs : [{ text: p.text }]).map((r) => {
      const sz = Math.round((r.size || p.size || opt.size || 20) * 100);
      const bold = (r.bold || p.bold || opt.bold) ? ' b="1"' : '';
      const color = r.color || p.color || opt.color || '333333';
      return '<a:r><a:rPr lang="zh-CN" altLang="en-US" sz="' + sz + '"' + bold + ' dirty="0">' +
        '<a:solidFill><a:srgbClr val="' + color + '"/></a:solidFill>' +
        '<a:latin typeface="微软雅黑"/><a:ea typeface="微软雅黑"/></a:rPr>' +
        '<a:t>' + xesc(r.text) + '</a:t></a:r>';
    }).join('');
    const algn = p.align || opt.align || 'l';
    const pPr = '<a:pPr algn="' + algn + '"' + (p.bullet ? ' marL="285750" indent="-285750"' : '') + '>' +
      (p.bullet ? '<a:buFont typeface="Arial"/><a:buChar char="•"/>' : '<a:buNone/>') +
      '<a:lnSpc><a:spcPct val="' + (opt.lineSpacing || 110000) + '"/></a:lnSpc>' +
      '<a:spcBef><a:spcPts val="' + (p.spaceBefore == null ? 600 : p.spaceBefore) + '"/></a:spcBef>' +
      '</a:pPr>';
    return '<a:p>' + pPr + runs + '</a:p>';
  }).join('');
  return '<p:sp><p:nvSpPr><p:cNvPr id="' + id + '" name="' + xesc(name) + '"/>' +
    '<p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>' +
    '<p:spPr><a:xfrm><a:off x="' + x + '" y="' + y + '"/><a:ext cx="' + cx + '" cy="' + cy + '"/></a:xfrm>' +
    '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr>' +
    '<p:txBody><a:bodyPr wrap="square" lIns="91440" tIns="45720" rIns="91440" bIns="45720" anchor="t">' +
    '<a:normAutofit/></a:bodyPr><a:lstStyle/>' + body + '</p:txBody></p:sp>';
}

/* 色块（装饰条） */
function rect(id, x, y, cx, cy, color) {
  return '<p:sp><p:nvSpPr><p:cNvPr id="' + id + '" name="Rect ' + id + '"/>' +
    '<p:cNvSpPr/><p:nvPr/></p:nvSpPr>' +
    '<p:spPr><a:xfrm><a:off x="' + x + '" y="' + y + '"/><a:ext cx="' + cx + '" cy="' + cy + '"/></a:xfrm>' +
    '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>' +
    '<a:solidFill><a:srgbClr val="' + color + '"/></a:solidFill><a:ln><a:noFill/></a:ln></p:spPr>' +
    '<p:txBody><a:bodyPr/><a:lstStyle/><a:p/></p:txBody></p:sp>';
}

/* 一页幻灯片 */
function slideXml(slide, index, total, theme) {
  const W = 12192000;
  const H = 6858000;
  const pad = 762000;
  let shapes = '';
  let id = 2;

  if (slide.cover) {
    shapes += rect(id++, 0, 0, W, 1905000, theme.accent);
    shapes += rect(id++, 0, 1905000, W, 76200, theme.accent2);
    shapes += textBox(id++, 'Title', pad, 2667000, W - pad * 2, 1600000, [
      { text: slide.title || '未命名课件', size: 40, bold: true, color: theme.titleColor, align: 'l', spaceBefore: 0 }
    ]);
    if (slide.subtitle) {
      shapes += textBox(id++, 'Subtitle', pad, 4267200, W - pad * 2, 700000, [
        { text: slide.subtitle, size: 20, color: theme.subColor, align: 'l', spaceBefore: 0 }
      ]);
    }
    if (slide.footer) {
      shapes += textBox(id++, 'Footer', pad, H - 1000000, W - pad * 2, 500000, [
        { text: slide.footer, size: 14, color: theme.subColor, align: 'l', spaceBefore: 0 }
      ]);
    }
  } else {
    shapes += rect(id++, pad, 560000, 152400, 560000, theme.accent);
    shapes += textBox(id++, 'Heading', pad + 320000, 470000, W - pad * 2 - 320000, 800000, [
      { text: slide.title || ('第 ' + index + ' 页'), size: 30, bold: true, color: theme.titleColor, spaceBefore: 0 }
    ]);
    shapes += rect(id++, pad, 1330000, W - pad * 2, 12700, theme.lineColor);
    const bullets = (slide.bullets || []).filter((b) => String(b).trim()).slice(0, 7);
    shapes += textBox(id++, 'Body', pad, 1600000, W - pad * 2, H - 2500000,
      bullets.map((b) => ({ text: String(b), size: 20, color: theme.bodyColor, bullet: true, spaceBefore: 800 })),
      { lineSpacing: 130000 });
    shapes += textBox(id++, 'PageNo', W - 1600000, H - 900000, 900000, 400000, [
      { text: index + ' / ' + total, size: 12, color: theme.subColor, align: 'r', spaceBefore: 0 }
    ]);
  }

  return XML_HEAD + '<p:sld ' + NS + '><p:cSld><p:spTree>' + spTreeHead() + shapes +
    '</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>';
}

const THEMES = {
  default: { accent: '8B73C9', accent2: 'E7DDF7', titleColor: '2B2833', subColor: '8C8599', bodyColor: '3A3546', lineColor: 'E7E1EF' },
  green: { accent: '5AA88F', accent2: 'DDEFE7', titleColor: '223A32', subColor: '7C9489', bodyColor: '33463E', lineColor: 'DEEBE5' },
  blue: { accent: '5B9BD5', accent2: 'DCE9F6', titleColor: '20303F', subColor: '7A8C9C', bodyColor: '2F4152', lineColor: 'DAE4EF' },
  warm: { accent: 'E0A45F', accent2: 'F8EAD8', titleColor: '3B2C1B', subColor: '9A8B75', bodyColor: '453625', lineColor: 'F0E4D3' }
};

/* ---------------- 组装 ---------------- */
function build(spec) {
  spec = spec || {};
  const th = THEMES[spec.theme] || THEMES.default;
  const rawSlides = Array.isArray(spec.slides) ? spec.slides.filter((s) => s && (s.title || (s.bullets && s.bullets.length))) : [];
  const slides = [];
  /* 首页：封面 */
  slides.push({
    cover: true,
    title: spec.title || '未命名课件',
    subtitle: spec.subtitle || '',
    footer: spec.author || ''
  });
  rawSlides.forEach((s) => slides.push({ title: String(s.title || '').slice(0, 80), bullets: (s.bullets || []).map((b) => String(b).slice(0, 160)) }));
  /* 末页 */
  slides.push({
    cover: true,
    title: '谢谢',
    subtitle: spec.footer || '由 EduClaw 自动生成',
    footer: ''
  });
  const total = slides.length;

  const slideFiles = slides.map((s, i) => ({
    name: 'ppt/slides/slide' + (i + 1) + '.xml',
    data: slideXml(s, i + 1, total, th)
  }));
  const slideRels = slides.map((s, i) => ({
    name: 'ppt/slides/_rels/slide' + (i + 1) + '.xml.rels',
    data: XML_HEAD + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>' +
      '</Relationships>'
  }));

  const sldIds = slides.map((s, i) => '<p:sldId id="' + (256 + i) + '" r:id="rId' + (i + 2) + '"/>').join('');
  const presRels = slides.map((s, i) =>
    '<Relationship Id="rId' + (i + 2) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide' + (i + 1) + '.xml"/>'
  ).join('');

  const contentTypes = XML_HEAD +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>' +
    '<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>' +
    '<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>' +
    '<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>' +
    slides.map((s, i) => '<Override PartName="/ppt/slides/slide' + (i + 1) + '.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>').join('') +
    '</Types>';

  const rootRels = XML_HEAD +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>' +
    '</Relationships>';

  const presentation = XML_HEAD +
    '<p:presentation ' + NS + ' saveSubsetFonts="1">' +
    '<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>' +
    '<p:sldIdLst>' + sldIds + '</p:sldIdLst>' +
    '<p:sldSz cx="12192000" cy="6858000"/>' +
    '<p:notesSz cx="6858000" cy="9144000"/>' +
    '</p:presentation>';

  const presentationRels = XML_HEAD +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>' +
    presRels +
    '</Relationships>';

  const master = XML_HEAD +
    '<p:sldMaster ' + NS + '>' +
    '<p:cSld><p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg>' +
    '<p:spTree>' + spTreeHead() +
    '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title Placeholder 1"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr>' +
    '<p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="762000" y="457200"/><a:ext cx="10668000" cy="1005840"/></a:xfrm>' +
    '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>' +
    '<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="zh-CN"/><a:t>Title</a:t></a:r></a:p></p:txBody></p:sp>' +
    '<p:sp><p:nvSpPr><p:cNvPr id="3" name="Text Placeholder 2"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr>' +
    '<p:nvPr><p:ph idx="1"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="762000" y="1600200"/><a:ext cx="10668000" cy="4525963"/></a:xfrm>' +
    '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>' +
    '<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:endParaRPr lang="zh-CN"/></a:p></p:txBody></p:sp>' +
    '</p:spTree></p:cSld>' +
    '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" ' +
    'accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>' +
    '<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>' +
    '<p:txStyles><p:titleStyle/><p:bodyStyle/><p:otherStyle/></p:txStyles>' +
    '</p:sldMaster>';

  const masterRels = XML_HEAD +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>' +
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>' +
    '</Relationships>';

  const layout = XML_HEAD +
    '<p:sldLayout ' + NS + ' type="blank" preserve="1">' +
    '<p:cSld name="Blank"><p:spTree>' + spTreeHead() + '</p:spTree></p:cSld>' +
    '<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>';

  const layoutRels = XML_HEAD +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>' +
    '</Relationships>';

  const themeXml = XML_HEAD +
    '<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="EduClaw">' +
    '<a:themeElements>' +
    '<a:clrScheme name="EduClaw">' +
    '<a:dk1><a:srgbClr val="2B2833"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>' +
    '<a:dk2><a:srgbClr val="3A3546"/></a:dk2><a:lt2><a:srgbClr val="F4EEF5"/></a:lt2>' +
    '<a:accent1><a:srgbClr val="' + th.accent + '"/></a:accent1>' +
    '<a:accent2><a:srgbClr val="5B9BD5"/></a:accent2><a:accent3><a:srgbClr val="5AA88F"/></a:accent3>' +
    '<a:accent4><a:srgbClr val="E0A45F"/></a:accent4><a:accent5><a:srgbClr val="D4739B"/></a:accent5>' +
    '<a:accent6><a:srgbClr val="7AA7C9"/></a:accent6>' +
    '<a:hlink><a:srgbClr val="8B73C9"/></a:hlink><a:folHlink><a:srgbClr val="6F58B0"/></a:folHlink>' +
    '</a:clrScheme>' +
    '<a:fontScheme name="EduClaw">' +
    '<a:majorFont><a:latin typeface="微软雅黑"/><a:ea typeface="微软雅黑"/><a:cs typeface=""/></a:majorFont>' +
    '<a:minorFont><a:latin typeface="微软雅黑"/><a:ea typeface="微软雅黑"/><a:cs typeface=""/></a:minorFont>' +
    '</a:fontScheme>' +
    '<a:fmtScheme name="EduClaw">' +
    '<a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill>' +
    '<a:solidFill><a:schemeClr val="phClr"><a:tint val="50000"/></a:schemeClr></a:solidFill>' +
    '<a:solidFill><a:schemeClr val="phClr"><a:shade val="50000"/></a:schemeClr></a:solidFill></a:fillStyleLst>' +
    '<a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln>' +
    '<a:ln w="25400"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln>' +
    '<a:ln w="38100"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>' +
    '<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle>' +
    '<a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>' +
    '<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill>' +
    '<a:solidFill><a:schemeClr val="phClr"><a:tint val="95000"/></a:schemeClr></a:solidFill>' +
    '<a:solidFill><a:schemeClr val="phClr"><a:shade val="90000"/></a:schemeClr></a:solidFill></a:bgFillStyleLst>' +
    '</a:fmtScheme></a:themeElements><a:objectDefaults/><a:extraClrSchemeLst/></a:theme>';

  const files = [
    { name: '[Content_Types].xml', data: contentTypes },
    { name: '_rels/.rels', data: rootRels },
    { name: 'ppt/presentation.xml', data: presentation },
    { name: 'ppt/_rels/presentation.xml.rels', data: presentationRels },
    { name: 'ppt/presProps.xml', data: XML_HEAD + '<p:presentationPr ' + NS + '/>' },
    { name: 'ppt/_rels/presProps.xml.rels', data: XML_HEAD + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>' },
    { name: 'ppt/slideMasters/slideMaster1.xml', data: master },
    { name: 'ppt/slideMasters/_rels/slideMaster1.xml.rels', data: masterRels },
    { name: 'ppt/slideLayouts/slideLayout1.xml', data: layout },
    { name: 'ppt/slideLayouts/_rels/slideLayout1.xml.rels', data: layoutRels },
    { name: 'ppt/theme/theme1.xml', data: themeXml },
    ...slideFiles,
    ...slideRels
  ];
  return { buffer: zip(files), pages: slides.length };
}

module.exports = { build };
