# syntax=docker/dockerfile:1

# Build: install, compile, then copy out only the production files.
FROM node:24-bookworm-slim AS build
WORKDIR /src
RUN npm install -g pnpm@10.34.5
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile --filter @lms/server... --filter @lms/web...
COPY apps/server apps/server
COPY apps/web apps/web
# The console is plain static files; they sit in /app/public next to the server.
RUN pnpm --filter @lms/server build \
 && pnpm --filter @lms/web build \
 && pnpm --filter @lms/server deploy --prod --legacy /out \
 && cp -r apps/web/dist /out/public

# Run: a non-root user, the database and secrets in /config, media read only in /media.
FROM node:24-bookworm-slim
ENV NODE_ENV=production \
    LMS_CONFIG_DIR=/config \
    LMS_MEDIA_ROOT=/media \
    LMS_PORT=4810
WORKDIR /app
# ffprobe reads resolution, codecs and audio tracks; nothing is transcoded.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg \
 && rm -rf /var/lib/apt/lists/*
COPY --from=build /out ./
RUN mkdir -p /config /media && chown node:node /config
USER node
EXPOSE 4810
VOLUME /config
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.LMS_PORT||4810)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "dist/index.js"]
