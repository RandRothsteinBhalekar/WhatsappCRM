# syntax=docker/dockerfile:1

# Debian, not Alpine: onnxruntime-node (local image model for photo
# matching) ships glibc binaries only.
FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

FROM node:22-bookworm-slim AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .

ARG NEXT_PUBLIC_SITE_URL
ARG NEXT_PUBLIC_APP_LOCALE=en
ENV NEXT_PUBLIC_SITE_URL=$NEXT_PUBLIC_SITE_URL \
    NEXT_PUBLIC_APP_LOCALE=$NEXT_PUBLIC_APP_LOCALE \
    NEXT_TELEMETRY_DISABLED=1

# Some pages are prerendered at build time and the auth module refuses the
# default secret. The placeholder is set for this RUN only, so it is never
# stored in an image layer; the real secret comes from env_file at runtime.
RUN BETTER_AUTH_SECRET=build-placeholder-not-for-runtime npm run build

FROM node:22-bookworm-slim AS runner
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0 \
    MEDIA_ROOT=/data/media \
    VISUAL_MODEL_DIR=/data/models

# fonts-dejavu-core: the contact sheet draws its tile numbers with SVG text.
RUN apt-get update \
    && apt-get install -y --no-install-recommends fonts-dejavu-core \
    && rm -rf /var/lib/apt/lists/*

RUN groupadd --system nextjs && useradd --system --gid nextjs --home /app nextjs \
    && mkdir -p /data/media /data/models && chown -R nextjs:nextjs /data/media /data/models

COPY --from=builder --chown=nextjs:nextjs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nextjs /app/.next/static ./.next/static
COPY --from=builder --chown=nextjs:nextjs /app/public ./public

USER nextjs
EXPOSE 3000
CMD ["node", "server.js"]
