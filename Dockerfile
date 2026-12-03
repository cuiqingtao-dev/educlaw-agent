# EduClaw Agent 后端（云端）
FROM node:22-alpine
ENV TZ=Asia/Shanghai
WORKDIR /app

# 纯 Node 内置模块，无需 npm install
COPY server.js llm.js sms.js ./
COPY sms ./sms
COPY llm.config.json sms.config.json ./
COPY EduClaw.html ./

ENV EC_DATA_DIR=/data \
    EC_HOST=0.0.0.0 \
    EC_PORT=8787 \
    EC_DESKTOP_HTML=/app/EduClaw.html \
    NODE_ENV=production

RUN mkdir -p /data
VOLUME ["/data"]
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.EC_PORT||8787)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
