FROM grafana/k6:2.4.0@sha256:d41bb79cd8de5a7ad619b53570e3712633e8bff0937010a5c6c57a4747e7a276 AS k6

FROM oven/bun:1.4.5
LABEL org.opencontainers.image.source=https://codeberg.org/sekai-labs/kaiju

COPY --from=k6 /usr/bin/k6 /usr/local/bin/k6

WORKDIR /app
COPY package.json bun.lock turbo.json tsconfig.base.json ./
COPY apps ./apps
COPY packages ./packages
RUN bun install --frozen-lockfile
RUN chown -R bun:bun /app

ENV NODE_ENV=production
ENV KAIJU_SERVER_URL=http://api:4000
ENV KAIJU_AGENT_NAME=agent-1
USER bun
CMD ["bun", "run", "--cwd", "apps/agent", "start"]
