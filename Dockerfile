# 观音寺 · 猫猫小寺：给谷歌云 Cloud Run 用的容器
FROM node:22-slim
WORKDIR /app
RUN chown node:node /app
COPY --chown=node:node package.json server.js index.html ./
ENV NODE_ENV=production
# Cloud Run 会通过 PORT 环境变量告诉程序监听哪个端口（默认 8080）
EXPOSE 8080
USER node
CMD ["node", "server.js"]
