FROM node:20-alpine AS builder
# better-sqlite3のビルドに必要なツールをインストール
RUN apk add --no-cache python3 make g++
WORKDIR /app
COPY package*.json ./
RUN npm install

FROM node:20-alpine
# SQLiteの実行に必要なランタイム
RUN apk add --no-cache libstdc++
WORKDIR /app
COPY --from=builder /app/node_modules ./node_modules
COPY package*.json ./
COPY index.js ./

CMD ["node", "index.js"]
