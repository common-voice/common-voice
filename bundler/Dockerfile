# Builder — compile native tools, install deps, build
# ===================================================
FROM node:24-trixie AS builder

RUN apt-get update && apt-get install -y \
    python3 python3-venv python3-dev build-essential \
    git curl ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Python virtual environment
RUN python3 -m venv /opt/venv
ENV PATH="/opt/venv/bin:$PATH"
RUN pip install --upgrade pip setuptools wheel

WORKDIR /build

# Rust toolchain + mp3-duration-reporter binary => /usr/local/bin
RUN curl https://sh.rustup.rs -sSf | sh -s -- -y
ENV PATH="/root/.cargo/bin:$PATH"
RUN git clone --depth 1 -b release-v1.0.0 \
        https://github.com/common-voice/mp3-duration-reporter.git && \
    cd mp3-duration-reporter && \
    cargo install --path . --root /usr/local && \
    cd .. && rm -rf mp3-duration-reporter

# CorporaCreator into the virtual environment
# v1.5.0: rewritten with polars (replaces pandas+swifter), fixes OOM on large datasets
RUN git clone --depth 1 -b release-v1.5.0 \
        https://github.com/common-voice/CorporaCreator.git && \
    cd CorporaCreator && \
    pip install . && \
    cd .. && rm -rf CorporaCreator

# MDC Uploader into the virtual environment: its dependencies from the hash-checked lock,
# then the package itself without resolving again. pip check covers CorporaCreator's
# packages too, since both share /opt/venv.
COPY uploader/ /tmp/uploader/
RUN pip install --no-cache-dir --require-hashes -r /tmp/uploader/requirements.lock \
    && pip install --no-cache-dir --no-deps /tmp/uploader/ \
    && pip check \
    && rm -rf /tmp/uploader/

# Node.js application
WORKDIR /home/node/code
COPY package.json ./
COPY package-lock.json ./
RUN npm ci --audit=false --cache /tmp/npm-cache && rm -rf /tmp/npm-cache
COPY ./ ./
# Compile with dev deps (typescript), then drop them so the runtime stage gets production deps only
RUN npm run build && npm prune --omit=dev

# Runtime — image with only what's needed
# =======================================
FROM node:24-trixie-slim

ARG UID=10001
ARG GID=10001

# Minimal runtime deps: python3 interpreter for CorporaCreator
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    && rm -rf /var/lib/apt/lists/*

EXPOSE 9001

# Non-root user matching K8s security context (same pattern as main app)
RUN groupadd -g $GID app && \
    useradd -g $GID -u $UID -m -d /code -s /usr/sbin/nologin app

# mp3-duration-reporter binary (compiled Rust, accessible to all users)
COPY --from=builder /usr/local/bin/mp3-duration-reporter /usr/local/bin/

# Python virtual environment with CorporaCreator + dependencies
COPY --from=builder /opt/venv /opt/venv
ENV PATH="/opt/venv/bin:$PATH"

# Application code — owned by app user (UID 10001)
WORKDIR /code
COPY --from=builder --chown=app:app /home/node/code ./

USER app

CMD ["npm", "run", "start"]
