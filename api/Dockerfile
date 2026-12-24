FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY migrations ./migrations
COPY src ./src
USER node
# Migrations take a lock, so several replicas can start at once. exec lets the server receive shutdown signals.
CMD ["sh", "-c", "node src/migrate.ts && exec node src/server.ts"]
