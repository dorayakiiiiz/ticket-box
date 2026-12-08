FROM node:20-alpine AS builder
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:20-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY --from=builder /app/dist ./dist

USER node
EXPOSE 8080
# Chạy node trực tiếp làm PID 1 để nhận SIGTERM và kích hoạt Graceful Shutdown
CMD ["node", "dist/main.js"]
