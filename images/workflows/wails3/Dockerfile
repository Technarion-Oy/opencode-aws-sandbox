# syntax=docker/dockerfile:1
# Build context is the repository root.
ARG BASE_IMAGE=ghcr.io/technarion-oy/opencode-base:latest
FROM ${BASE_IMAGE}

ARG TARGETARCH
ARG GO_VERSION=1.26.12
ARG GO_SHA256_AMD64=625e6b3f7170876645a980a9c5813c1bba8b3182ba2d06f002b8dcbb599b9f1f
ARG GO_SHA256_ARM64=f9d17b1a3568a74cf5ff519f43de64dd6b90460fb0fc875324b3df8aba991428
ARG NODE_VERSION=22.24.0
ARG NODE_SHA256_AMD64=d97f6cf3dcda8aac8401ffc168b0e6b6debb387a10816752e40e4bc88de33fa2
ARG NODE_SHA256_ARM64=2c80687029b236cb3db838be270e061391b6cee0bf32ac9aa303a3f15c405152
ARG PNPM_VERSION=10.34.10
ARG WAILS_VERSION=v3.2.0
ARG DEBIAN_FRONTEND=noninteractive

SHELL ["/bin/bash", "-euo", "pipefail", "-c"]
USER root

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    build-essential pkg-config libgtk-4-dev libwebkitgtk-6.0-dev \
  && rm -rf /var/lib/apt/lists/* \
  && pkg-config --exists gtk4 webkitgtk-6.0

RUN case "${TARGETARCH}" in \
    amd64) go_sha="${GO_SHA256_AMD64}"; node_arch=x64; node_sha="${NODE_SHA256_AMD64}" ;; \
    arm64) go_sha="${GO_SHA256_ARM64}"; node_arch=arm64; node_sha="${NODE_SHA256_ARM64}" ;; \
    *) echo "Unsupported: ${TARGETARCH}" >&2; exit 1 ;; \
  esac \
  && curl -fsSL "https://go.dev/dl/go${GO_VERSION}.linux-${TARGETARCH}.tar.gz" -o /tmp/go.tgz \
  && curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${node_arch}.tar.xz" -o /tmp/node.txz \
  && echo "${go_sha}  /tmp/go.tgz" | sha256sum -c - \
  && echo "${node_sha}  /tmp/node.txz" | sha256sum -c - \
  && tar -C /usr/local -xzf /tmp/go.tgz \
  && tar -C /usr/local --strip-components=1 --no-same-owner -xJf /tmp/node.txz \
  && rm /tmp/go.tgz /tmp/node.txz \
  && corepack enable

ENV GOPATH=/home/dev/go PATH=/usr/local/go/bin:/home/dev/go/bin:$PATH

COPY images/workflows/wails3/context/ /opt/opencode/context/workflow/
COPY images/workflows/wails3/watchdog.d/ /opt/opencode/watchdog.d/

USER dev
RUN corepack prepare "pnpm@${PNPM_VERSION}" --activate \
  && go install "github.com/wailsapp/wails/v3/cmd/wails3@${WAILS_VERSION}" \
  && go clean -cache \
  && go version && node --version && npm --version && pnpm --version && wails3 version
