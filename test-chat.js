'use strict';
/**
 * 问答链路自检：node test-chat.js [端口] ["你的问题"]
 * 会真实走一遍：/api/chat/status → /api/chat 流式 → /api/conversations 入库
 */
const PORT = Number(process.argv[2] || process.env.EC_PORT || 8787);
const QUESTION = process.argv[3] || '帮我设计一堂初中语文阅读课，含导入和分层练习';
const BASE = `http://127.0.0.1:${PORT}`;

(async () => {
  console.log(`目标服务：${BASE}\n问题：${QUESTION}\n`);

  /* 1. 模型状态 */
  const st = await fetch(BASE + '/api/chat/status').then((r) => r.json()).catch((e) => ({ ok: false, error: e.message }));
  console.log('① 模型状态：' + JSON.stringify(st));
  if (!st.reachable) {
    console.log('   ⚠ 模型不可达，后面的流式测试大概率失败');
  }

  /* 2. 流式问答 */
  const t0 = Date.now();
  const res = await fetch(BASE + '/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      conversationId: '',
      messages: [{ role: 'user', content: QUESTION }],
      mode: '专家',
      role: '老师'
    })
  });

  if (!res.ok) {
    console.log(`② 流式问答：HTTP ${res.status} → ` + (await res.text()).slice(0, 300));
    process.exit(1);
  }

  const reader = res.body.getReader();
  const dec = new TextDecoder('utf-8');
  let buffer = '';
  let text = '';
  let frames = 0;
  let convId = '';
  let firstFrameAt = 0;
  let error = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += dec.decode(value, { stream: true });
    const parts = buffer.split('\n\n');
    buffer = parts.pop() || '';
    for (const part of parts) {
      for (const line of part.split('\n')) {
        const t = line.trim();
        if (!t.startsWith('data:')) continue;
        const data = t.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        let obj;
        try { obj = JSON.parse(data); } catch (e) { continue; }
        frames++;
        if (obj.conversationId) convId = obj.conversationId;
        if (obj.delta) {
          if (!firstFrameAt) firstFrameAt = Date.now() - t0;
          text += obj.delta;
        }
        if (obj.error) error = obj.error;
      }
    }
  }
  const cost = Date.now() - t0;
  console.log(`② 流式问答：${frames} 个事件 · 首字 ${firstFrameAt}ms · 总耗时 ${cost}ms · 回答 ${text.length} 字`);
  if (error) console.log('   错误：' + error);
  console.log('   回答开头：' + text.slice(0, 90).replace(/\n/g, ' ⏎ '));
  console.log('   回答结尾：' + text.slice(-60).replace(/\n/g, ' ⏎ '));

  /* 3. 入库检查 */
  const convs = await fetch(BASE + '/api/conversations').then((r) => r.json()).catch(() => ({ items: [] }));
  const latest = (convs.items || [])[0];
  if (!latest) {
    console.log('③ 会话入库：没有会话记录（失败）');
    process.exit(1);
  }
  const detail = await fetch(BASE + '/api/conversations?id=' + encodeURIComponent(latest.id)).then((r) => r.json());
  const msgs = detail.messages || [];
  console.log(`③ 会话入库：${latest.id} 「${latest.title}」 共 ${msgs.length} 条消息`);
  msgs.forEach((m) => console.log(`   [${m.role}] ${m.content.length} 字`));

  const ok = text.length > 0 && msgs.length >= 2;
  console.log('\n结果：' + (ok ? '✅ 链路正常（流式 + 渲染数据 + 入库都通了）' : '❌ 有问题，看上面的输出'));
  process.exit(ok ? 0 : 1);
})().catch((e) => {
  console.error('自检失败：' + e.message);
  process.exit(1);
});
