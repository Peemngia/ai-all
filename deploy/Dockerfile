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
RUN mkdir /data && chown node:node /data
VOLUME /data
USER node
ENTRYPOINT ["/sbin/tini","--"]
CMD ["node","--no-warnings","server/index.js"]
