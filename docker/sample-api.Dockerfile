FROM oven/bun:1.4.5
LABEL org.opencontainers.image.source=https://codeberg.org/sekai-labs/kaiju

WORKDIR /app
COPY package.json bun.lock turbo.json tsconfig.base.json ./
COPY apps ./apps
COPY packages ./packages
RUN bun install --frozen-lockfile
RUN chown -R bun:bun /app

ENV PORT=4100
EXPOSE 4100
USER bun
CMD ["bun", "run", "--cwd", "apps/sample-api", "start"]
