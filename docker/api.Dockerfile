FROM oven/bun:1.4.5
LABEL org.opencontainers.image.source=https://codeberg.org/sekai-labs/kaiju

WORKDIR /app
COPY package.json bun.lock turbo.json tsconfig.base.json ./
COPY apps ./apps
COPY packages ./packages
RUN bun install --frozen-lockfile

# The API writes data sheets under /data; create it with bun ownership so a
# fresh named volume inherits writable permissions.
RUN mkdir -p /data && chown -R bun:bun /app /data

ENV NODE_ENV=production
ENV PORT=4000
ENV KAIJU_IN_DOCKER=1
ENV KAIJU_API_DOCS=0
EXPOSE 4000
USER bun
CMD ["bun", "run", "--cwd", "apps/api", "start"]
