FROM node:24-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    bubblewrap \
    ca-certificates \
    curl \
    git \
    python3 \
    python3-pip \
    ripgrep \
    util-linux \
  && rm -rf /var/lib/apt/lists/*

RUN corepack enable && corepack prepare pnpm@12.21.0 --activate

WORKDIR /app
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/ ./packages/
COPY plugins/ ./plugins/
COPY profiles/ ./profiles/
COPY sql/ ./sql/

RUN chmod +x packages/sandbox/scripts/bwrap-runner.sh && pnpm install --frozen-lockfile && pnpm run build

ENV NODE_ENV=production \
    DSH_SERVER_HOST=127.0.0.1 \
    DSH_SERVER_PORT=3080 \
    DSH_HOME=/var/lib/dsh-server \
    DSH_USERS_ROOT=/var/lib/dsh-server/users \
    NODE_OPTIONS="--max-old-space-size=4096"

VOLUME ["/var/lib/dsh-server"]
EXPOSE 3080

CMD ["node", "packages/cli/dist/bin.js"]
