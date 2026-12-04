FROM oven/bun:1.4.5

WORKDIR /app
COPY package.json bun.lock turbo.json tsconfig.base.json ./
COPY apps ./apps
COPY packages ./packages
RUN bun install --frozen-lockfile

ENV PORT=4100
EXPOSE 4100
CMD ["bun", "run", "--cwd", "apps/sample-api", "start"]
