# syntax=docker/dockerfile:1
# Build context is the repository root.
ARG BASE_IMAGE=ghcr.io/technarion-oy/opencode-base:latest
FROM ${BASE_IMAGE}

ARG TARGETARCH
# Checksums: https://github.com/astral-sh/uv/releases (uv-<arch>-unknown-linux-gnu.tar.gz.sha256)
ARG UV_VERSION=0.14.0
ARG UV_SHA256_AMD64=5ef099434875a9c9178db4c6d058b829f9b0619aaf9258ee38dec848acc216b9
ARG UV_SHA256_ARM64=8c02faed8eca1fba99194a9ee56c4795ff78d894bb28559cc2898257d7a88fef
# uv verifies the Python download against the checksums built into it.
ARG PYTHON_VERSION=3.15.3
ARG DEBIAN_FRONTEND=noninteractive

SHELL ["/bin/bash", "-euo", "pipefail", "-c"]
USER root

# Compilers and headers for packages that build from source.
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    build-essential pkg-config libssl-dev libffi-dev \
  && rm -rf /var/lib/apt/lists/*

RUN case "${TARGETARCH}" in \
    amd64) arch=x86_64; sha="${UV_SHA256_AMD64}" ;; \
    arm64) arch=aarch64; sha="${UV_SHA256_ARM64}" ;; \
    *) echo "Unsupported: ${TARGETARCH}" >&2; exit 1 ;; \
  esac \
  && curl -fsSL "https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-${arch}-unknown-linux-gnu.tar.gz" -o /tmp/uv.tgz \
  && echo "${sha}  /tmp/uv.tgz" | sha256sum -c - \
  && tar -C /usr/local/bin --strip-components=1 --no-same-owner -xzf /tmp/uv.tgz \
  && rm /tmp/uv.tgz

COPY images/workflows/python/context/ /opt/opencode/context/workflow/
COPY images/workflows/python/watchdog.d/ /opt/opencode/watchdog.d/

# Python lives in dev's home, so uv can also install the versions that projects pin.
ENV PATH=/home/dev/.local/bin:$PATH

USER dev
RUN uv python install "${PYTHON_VERSION}" --default \
  && uv cache clean \
  && uv --version && python --version && python3 --version && python -m pip --version
