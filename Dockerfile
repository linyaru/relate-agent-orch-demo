# Build the Relate revision used by the original live demo; no locally built base is needed.
FROM rust:1.88.0-bookworm AS relate-build
ARG RELATE_COMMIT=90e06e7884a282d5c8f22621c1b0d1bbbd3a3b4d
ARG RELATE_ARCHIVE_SHA256=44081941c9cca913ec58334379c8437f5210ab7d48f92f63d7b1978e99ffa5a6
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates clang curl pkg-config \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /src
RUN curl -fsSL "https://codeload.github.com/relatedb/relate/tar.gz/${RELATE_COMMIT}" -o /tmp/relate.tar.gz \
    && printf '%s  /tmp/relate.tar.gz\n' "$RELATE_ARCHIVE_SHA256" | sha256sum --check \
    && tar -xzf /tmp/relate.tar.gz --strip-components=1 \
    && rm /tmp/relate.tar.gz \
    && cargo build --locked --release -p relate-cli \
    && strip target/release/relate

FROM node:24-bookworm-slim
ARG CLAUDE_CODE_VERSION=2.1.318
ARG NEO4J_DRIVER_VERSION=6.4.1
RUN apt-get update && apt-get install -y --no-install-recommends bash ca-certificates curl git python3 python3-venv \
    && rm -rf /var/lib/apt/lists/* \
    && python3 -m venv /opt/wt-venv \
    && /opt/wt-venv/bin/pip install --no-cache-dir "neo4j==${NEO4J_DRIVER_VERSION}" \
    && npm install --global "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
    && npm cache clean --force \
    && groupadd --gid 1001 agent && useradd --uid 1001 --gid 1001 --create-home --shell /bin/bash agent \
    && install -d -o agent -g agent /work
COPY --from=relate-build /src/target/release/relate /usr/local/bin/relate
COPY --from=relate-build /src/LICENSE /usr/local/share/licenses/relate/LICENSE
COPY wt.py /opt/wt/wt.py
COPY --chown=agent:agent skill/SKILL.md /home/agent/.claude/skills/wt/SKILL.md
RUN printf '#!/bin/sh\nexec /opt/wt-venv/bin/python /opt/wt/wt.py "$@"\n' >/usr/local/bin/wt \
    && chmod 755 /usr/local/bin/wt
ENV HOME=/home/agent
USER agent
WORKDIR /work
RUN relate --version && claude --version && wt --help >/dev/null
