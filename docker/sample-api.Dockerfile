FROM oven/bun:1.4.5-alpine AS deps
WORKDIR /app
COPY package.json bun.lock turbo.json tsconfig.base.json ./
COPY apps ./apps
COPY packages ./packages
RUN bun install --frozen-lockfile --production

FROM oven/bun:1.4.5-alpine
LABEL org.opencontainers.image.source=https://codeberg.org/sekai-labs/kaiju

RUN apk upgrade --no-cache

WORKDIR /app
COPY --from=deps --chown=bun:bun /app /app

ENV NODE_ENV=production
ENV PORT=4100
EXPOSE 4100
USER bun
CMD ["bun", "run", "--cwd", "apps/sample-api", "start"]
