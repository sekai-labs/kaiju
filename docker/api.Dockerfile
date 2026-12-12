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

# The API writes data sheets under /data; create it with bun ownership so a
# fresh named volume inherits writable permissions.
RUN mkdir -p /data && chown bun:bun /data

ENV NODE_ENV=production
ENV PORT=4000
ENV KAIJU_IN_DOCKER=1
ENV KAIJU_API_DOCS=0
EXPOSE 4000
USER bun
CMD ["bun", "run", "--cwd", "apps/api", "start"]
