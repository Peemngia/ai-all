FROM node:22-alpine
RUN apk add --no-cache ffmpeg tini
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --omit=optional --no-audit --no-fund
COPY server ./server
COPY public ./public
COPY migrations ./migrations
COPY scripts ./scripts
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000 DATA_DIR=/data
# Runs as root on purpose: Render mounts the persistent disk at /data owned by root, so a non-root user cannot write to it.
RUN mkdir -p /data
ENTRYPOINT ["/sbin/tini","--"]
CMD ["node","--no-warnings","server/index.js"]
