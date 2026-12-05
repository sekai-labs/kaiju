FROM oven/bun:1.4.5 AS build

WORKDIR /app
COPY package.json bun.lock turbo.json tsconfig.base.json ./
COPY apps ./apps
COPY packages ./packages
RUN bun install --frozen-lockfile
RUN bun run --cwd apps/web build

FROM oven/bun:1.4.5

WORKDIR /app
ENV NODE_ENV=production \
    PORT=8080 \
    KAIJU_API_URL=http://api:4000

COPY --from=build /app/apps/web/dist ./dist
COPY --from=build /app/apps/web/bff.ts ./bff.ts

EXPOSE 8080
CMD ["bun", "bff.ts"]
