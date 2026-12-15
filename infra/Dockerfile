FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
COPY frontend/package*.json ./frontend/
RUN npm ci && npm ci --prefix frontend
COPY frontend ./frontend
RUN npm run build --prefix frontend

FROM node:22-bookworm-slim AS app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3001 DB_PATH=/data/platform.sqlite
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev && mkdir /data && chown node:node /data
COPY server ./server
COPY --from=build /app/frontend/dist ./frontend/dist
USER node
EXPOSE 3001
CMD ["node", "server/index.mjs"]
