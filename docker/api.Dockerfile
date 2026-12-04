FROM oven/bun:1.4.5

WORKDIR /app
COPY package.json bun.lock turbo.json tsconfig.base.json ./
COPY apps ./apps
COPY packages ./packages
RUN bun install --frozen-lockfile

ENV NODE_ENV=production
ENV PORT=4000
EXPOSE 4000
CMD ["bun", "run", "--cwd", "apps/api", "start"]
