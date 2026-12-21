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
# ffprobe reads resolution, codecs and audio tracks; ffmpeg takes one frame
# for titles without catalogue artwork. Nothing is transcoded. Static binaries
# (FFmpeg 7.1.1), pinned by digest, instead of Debian's ffmpeg package and the
# ~700 MB of codec libraries it brings.
COPY --from=mwader/static-ffmpeg:7.1.1@sha256:11a44711684c0b9f754c047dcd64235b8b52deab251bd0e0a86f22faa160749c /ffprobe /ffmpeg /usr/local/bin/
# cloudflared runs the built-in Cloudflare Tunnel when the owner turns it on in
# the console (Outside access). Official image, 2026.12.2, pinned by digest.
COPY --from=cloudflare/cloudflared:2026.12.2@sha256:1984c699f48667554b8249e4f4953bf3d217ec20a9f6974a3770fb79712087e4 /usr/local/bin/cloudflared /usr/local/bin/cloudflared
COPY --from=build /out ./
RUN mkdir -p /config /media && chown node:node /config
USER node
EXPOSE 4810
VOLUME /config
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.LMS_PORT||4810)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "dist/index.js"]
