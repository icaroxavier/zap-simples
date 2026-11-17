FROM node:22-slim

# Chromium do Debian (o app usa ele em vez de baixar o do Puppeteer)
RUN apt-get update \
 && apt-get install -y --no-install-recommends chromium fonts-liberation ca-certificates \
 && rm -rf /var/lib/apt/lists/*

ENV PUPPETEER_SKIP_DOWNLOAD=true \
    CHROME_PATH=/usr/bin/chromium \
    NODE_ENV=production

WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY server.js index.html ./

# SESSION_DIR e LOG_FILE devem apontar para o disco persistente (ex.: /data)
EXPOSE 3000
CMD ["node", "server.js"]
