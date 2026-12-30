FROM node:24-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    bubblewrap \
    ca-certificates \
    cmake \
    curl \
    g++ \
    gcc \
    gdb \
    git \
    jq \
    libc6-dev \
    make \
    python-is-python3 \
    python3 \
    python3-cryptography \
    python3-numpy \
    python3-pip \
    python3-pytest \
    python3-yaml \
    ripgrep \
    sqlite3 \
    util-linux \
  && rm -rf /var/lib/apt/lists/*

RUN npm install -g pnpm@12.21.0

WORKDIR /app
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY apps/ ./apps/
COPY packages/ ./packages/
COPY plugins/ ./plugins/
COPY sql/ ./sql/

RUN chmod +x packages/sandbox/scripts/bwrap-runner.sh && pnpm install --frozen-lockfile && pnpm run build

ENV NODE_ENV=production \
    GATEWAY_HOST=0.0.0.0 \
    GATEWAY_PORT=3080 \
    DSH_HOME=/var/lib/dsh-server \
    DSH_USERS_ROOT=/var/lib/dsh-server/users \
    NODE_OPTIONS="--max-old-space-size=2048"

VOLUME ["/var/lib/dsh-server"]
EXPOSE 3080

CMD ["node", "apps/gateway/dist/server.js"]
