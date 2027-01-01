# syntax=docker/dockerfile:1
# Build context is the repository root.
ARG BASE_IMAGE=ghcr.io/technarion-oy/opencode-base:latest
FROM ${BASE_IMAGE}

ARG TARGETARCH
# Checksums: https://go.dev/dl/?mode=json
ARG GO_VERSION=1.27.5
ARG GO_SHA256_AMD64=174b28eaedab04ef98bf14ee72d24122d14f66fcde618c76028b61d9f88fff91
ARG GO_SHA256_ARM64=6646f0fca41f88090aef3ebbfc2b93a80b33c329f16f8a140302809eea0ebbdb
# Checksum of https://repo1.maven.org/maven2/org/antlr/antlr4/<version>/antlr4-<version>-complete.jar
ARG ANTLR_VERSION=4.13.2
ARG ANTLR_SHA256=eae2dfa119a64327444672aff63e9ec35a20180dc5b8090b7a6ab85125df4d76
# Go tools are verified against the Go checksum database when installed.
ARG GOPLS_VERSION=v0.25.0
ARG GOLANGCI_LINT_VERSION=v2.16.0
ARG DELVE_VERSION=v1.28.0
ARG X_TOOLS_VERSION=v0.54.0
ARG DEBIAN_FRONTEND=noninteractive

SHELL ["/bin/bash", "-euo", "pipefail", "-c"]
USER root

# A C compiler for cgo and the race detector, and a JRE for the ANTLR tool.
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    build-essential pkg-config default-jre-headless \
  && rm -rf /var/lib/apt/lists/*

RUN case "${TARGETARCH}" in \
    amd64) go_sha="${GO_SHA256_AMD64}" ;; \
    arm64) go_sha="${GO_SHA256_ARM64}" ;; \
    *) echo "Unsupported: ${TARGETARCH}" >&2; exit 1 ;; \
  esac \
  && curl -fsSL "https://go.dev/dl/go${GO_VERSION}.linux-${TARGETARCH}.tar.gz" -o /tmp/go.tgz \
  && echo "${go_sha}  /tmp/go.tgz" | sha256sum -c - \
  && tar -C /usr/local -xzf /tmp/go.tgz \
  && rm /tmp/go.tgz

RUN curl -fsSL "https://repo1.maven.org/maven2/org/antlr/antlr4/${ANTLR_VERSION}/antlr4-${ANTLR_VERSION}-complete.jar" \
    -o /usr/local/lib/antlr4-complete.jar \
  && echo "${ANTLR_SHA256}  /usr/local/lib/antlr4-complete.jar" | sha256sum -c - \
  && chmod 0644 /usr/local/lib/antlr4-complete.jar \
  && printf '#!/bin/sh\nexec java -jar /usr/local/lib/antlr4-complete.jar "$@"\n' > /usr/local/bin/antlr4 \
  && printf '#!/bin/sh\nexec java -cp /usr/local/lib/antlr4-complete.jar org.antlr.v4.gui.TestRig "$@"\n' > /usr/local/bin/grun \
  && chmod 0755 /usr/local/bin/antlr4 /usr/local/bin/grun

# GOTOOLCHAIN=local keeps this Go; a module that needs a newer one fails clearly instead of downloading it.
ENV GOPATH=/home/dev/go PATH=/usr/local/go/bin:/home/dev/go/bin:$PATH GOTOOLCHAIN=local

COPY images/workflows/go/context/ /opt/opencode/context/workflow/
COPY images/workflows/go/watchdog.d/ /opt/opencode/watchdog.d/

USER dev
RUN go install "golang.org/x/tools/gopls@${GOPLS_VERSION}" \
  && go install "github.com/golangci/golangci-lint/v2/cmd/golangci-lint@${GOLANGCI_LINT_VERSION}" \
  && go install "github.com/go-delve/delve/cmd/dlv@${DELVE_VERSION}" \
  && go install "golang.org/x/tools/cmd/goyacc@${X_TOOLS_VERSION}" \
  && go install "golang.org/x/tools/cmd/stringer@${X_TOOLS_VERSION}" \
  && go clean -cache -modcache \
  && go version && gopls version && golangci-lint version && dlv version \
  && command -v goyacc stringer && antlr4 | head -n 1 && java -version
