FROM grafana/k6:latest AS k6

FROM node:22-bookworm-slim

ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable && corepack prepare pnpm@9.15.9 --activate
COPY --from=k6 /usr/bin/k6 /usr/local/bin/k6

WORKDIR /app
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml tsconfig.base.json ./
COPY apps ./apps
COPY packages ./packages
RUN pnpm install --frozen-lockfile

ENV NODE_ENV=production
ENV KAIJU_SERVER_URL=http://api:4000
ENV KAIJU_AGENT_NAME=agent-1
CMD ["pnpm", "--filter", "@kaiju/agent", "start"]
