FROM oven/bun:1.4.5-alpine AS build

WORKDIR /app
COPY package.json bun.lock turbo.json tsconfig.base.json ./
COPY apps ./apps
COPY packages ./packages
RUN bun install --frozen-lockfile
RUN bun run --cwd apps/web build

FROM oven/bun:1.4.5-alpine
LABEL org.opencontainers.image.source=https://codeberg.org/sekai-labs/kaiju

RUN apk upgrade --no-cache

WORKDIR /app
ENV NODE_ENV=production \
    PORT=8080 \
    KAIJU_API_URL=http://api:4000

COPY --from=build --chown=bun:bun /app/apps/web/dist ./dist
COPY --from=build --chown=bun:bun /app/apps/web/bff.ts ./bff.ts

EXPOSE 8080
USER bun
CMD ["bun", "bff.ts"]
