# Builder — compile native tools, install deps, build
# ===================================================
FROM node:24-trixie AS builder

RUN apt-get update && apt-get install -y \
    python3 python3-venv python3-dev build-essential \
    git curl ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Python virtual environment (the venv's own pip; every package comes from python/requirements.lock)
RUN python3 -m venv /opt/venv
ENV PATH="/opt/venv/bin:$PATH"

WORKDIR /build

# Rust toolchain + mp3-duration-reporter binary => /usr/local/bin
# The installer is downloaded to a file, then run, so a failed download fails the RUN.
RUN set -eux; \
    curl --proto '=https' --tlsv1.2 --retry 5 --retry-connrefused -sSf \
        https://sh.rustup.rs -o /tmp/rustup-init.sh; \
    sh /tmp/rustup-init.sh -y --no-modify-path --profile minimal --default-toolchain stable; \
    rm /tmp/rustup-init.sh; \
    /root/.cargo/bin/cargo --version
ENV PATH="/root/.cargo/bin:$PATH"
RUN git clone --depth 1 -b release-v1.0.0 \
        https://github.com/common-voice/mp3-duration-reporter.git && \
    cd mp3-duration-reporter && \
    cargo install --locked --path . --root /usr/local && \
    cd .. && rm -rf mp3-duration-reporter

# CorporaCreator (v1.5.1: polars, empty sentences invalidated) and the MDC Uploader into the
# virtual environment. Every package, build backends included, comes from one hash-checked
# lock; the two packages are then built from source with those backends, resolving nothing
# (CorporaCreator at the commit in python/corporacreator.txt).
COPY python/ /tmp/python/
COPY uploader/ /tmp/uploader/
RUN pip install --no-cache-dir --require-hashes -r /tmp/python/requirements.lock \
    && pip install --no-cache-dir --no-deps --no-build-isolation \
        -r /tmp/python/corporacreator.txt /tmp/uploader/ \
    && pip check \
    && rm -rf /tmp/python/ /tmp/uploader/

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
