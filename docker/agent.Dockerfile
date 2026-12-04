FROM grafana/k6:latest AS k6

FROM oven/bun:1.4.5

COPY --from=k6 /usr/bin/k6 /usr/local/bin/k6

WORKDIR /app
COPY package.json bun.lock turbo.json tsconfig.base.json ./
COPY apps ./apps
COPY packages ./packages
RUN bun install --frozen-lockfile

ENV NODE_ENV=production
ENV KAIJU_SERVER_URL=http://api:4000
ENV KAIJU_AGENT_NAME=agent-1
CMD ["bun", "run", "--cwd", "apps/agent", "start"]
