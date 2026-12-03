# EduClaw Agent（云端版）

教育 Agent：登录 / 注册（老师·学生）+ 云端大模型问答（智谱 GLM）+ 工具调用 + 多轮会话入库。

## 一键部署到 Render

1. 把本仓库推到 GitHub
2. Render → New → **Web Service** → 选本仓库
   - Runtime：**Node**
   - Build Command：留空
   - Start Command：`node server.js`
   - Instance Type：**Free**
3. Environment 里加一个变量（其余已在 render.yaml 里配好）：
   - `EC_LLM_API_KEY` = 你的智谱 API Key
4. 部署完成后访问 `https://<你的服务名>.onrender.com`

> 也可以直接把仓库里的 `render.yaml` 用 Render Blueprint 一键拉起。

## 本地跑

```bash
npm start              # 默认 http://127.0.0.1:8787
```

## 主要接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | /api/health | 健康检查 |
| GET | /api/tools | 当前可用的 Agent 工具清单 |
| POST | /api/chat | 流式问答（SSE，含工具调用事件） |
| GET | /api/conversations | 历史会话 |
| POST | /api/register \| /api/login/password \| /api/login/sms | 注册 / 登录 |

## 说明

- 免费实例闲置 15 分钟后休眠，首次访问约 20–30 秒唤醒
- 免费实例磁盘是临时的，**重启后账号与会话会清空**（付费挂盘即可持久化）
- 密钥只从环境变量读取，不会出现在前端
