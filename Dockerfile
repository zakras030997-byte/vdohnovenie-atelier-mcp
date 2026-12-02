FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends fonts-dejavu-core fontconfig \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /app /data && chown node:node /app /data
WORKDIR /app
COPY --chown=node:node package.json package-lock.json ./
USER node
RUN npm ci --omit=dev
COPY --chown=node:node src/ ./src/
COPY --chown=node:node example/ ./example/
ENV ATELIER_DATA_DIR=/data ATELIER_HOST=0.0.0.0 NODE_ENV=production
EXPOSE 8080
CMD ["node", "src/server.mjs"]
