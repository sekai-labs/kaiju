FROM oven/bun:1.4.5 AS build

WORKDIR /app
COPY package.json bun.lock turbo.json tsconfig.base.json ./
COPY apps ./apps
COPY packages ./packages
RUN bun install --frozen-lockfile
RUN bun run --cwd apps/web build

FROM oven/bun:1.4.5
LABEL org.opencontainers.image.source=https://codeberg.org/sekai-labs/kaiju

WORKDIR /app
ENV NODE_ENV=production \
    PORT=8080 \
    KAIJU_API_URL=http://api:4000

COPY --from=build /app/apps/web/dist ./dist
COPY --from=build /app/apps/web/bff.ts ./bff.ts
RUN chown -R bun:bun /app

EXPOSE 8080
USER bun
CMD ["bun", "bff.ts"]
