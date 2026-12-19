# Build from the repository root, because the server shares the app's catalogue queries:
#   docker build -f server/Dockerfile -t kicks-machine-server .
FROM node:24-slim
ENV NODE_ENV=production
WORKDIR /app/server
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev
COPY server/src ./src
COPY src/services/shopify/queries.ts /app/src/services/shopify/queries.ts
USER node
CMD ["node", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "src/index.ts"]
