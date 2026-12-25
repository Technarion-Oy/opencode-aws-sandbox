# syntax=docker/dockerfile:1
# Build context is the repository root: docker build -f images/base/Dockerfile .
FROM ubuntu:24.04

ARG OPENCODE_VERSION=2.6.7
ARG TARGETARCH

SHELL ["/bin/bash", "-euo", "pipefail", "-c"]
ARG DEBIAN_FRONTEND=noninteractive
ENV LANG=C.UTF-8

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates curl wget git openssh-client gnupg jq ripgrep fd-find zip unzip tar xz-utils \
    tmux less vim tree procps \
  && ln -s /usr/bin/fdfind /usr/local/bin/fd \
  && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
    -o /usr/share/keyrings/githubcli-archive-keyring.gpg \
  && chmod a+r /usr/share/keyrings/githubcli-archive-keyring.gpg \
  && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
    > /etc/apt/sources.list.d/github-cli.list \
  && apt-get update \
  && apt-get install -y --no-install-recommends gh \
  && rm -rf /var/lib/apt/lists/*

RUN curl -fsSL "https://awscli.amazonaws.com/awscli-exe-linux-$(uname -m).zip" -o /tmp/awscli.zip \
  && unzip -q /tmp/awscli.zip -d /tmp \
  && /tmp/aws/install \
  && rm -rf /tmp/aws /tmp/awscli.zip \
  && aws --version

RUN case "${TARGETARCH}" in amd64) arch=x64 ;; arm64) arch=arm64 ;; *) echo "Unsupported: ${TARGETARCH}" >&2; exit 1 ;; esac \
  && curl -fsSL "https://update.code.visualstudio.com/latest/cli-linux-${arch}/stable" | tar -xz -C /usr/local/bin code \
  && chmod 0755 /usr/local/bin/code \
  && code --version

RUN export HOME=/tmp/opencode-install SHELL=/bin/bash \
  && mkdir -p "$HOME" \
  && curl -fsSL https://opencode.ai/v2/install | bash -s -- --version "${OPENCODE_VERSION}" --no-modify-path \
  && install -m 0755 "$HOME/.opencode/bin/opencode" /usr/local/bin/opencode \
  && opencode --version \
  && rm -rf "$HOME"

# The Ubuntu image already has a user with UID 1000.
RUN userdel --remove ubuntu 2>/dev/null || true; \
  groupadd --gid 1000 dev \
  && useradd --uid 1000 --gid 1000 --create-home --shell /bin/bash dev \
  && install -d -o dev -g dev /workspace \
  && install -d /opt/opencode/context/base /opt/opencode/context/workflow /opt/opencode/watchdog.d

COPY context/ /opt/opencode/context/base/
COPY images/base/opencode.json /opt/opencode/default-opencode.json
COPY images/base/watchdog.conf /opt/opencode/watchdog.conf
COPY --chmod=0755 images/base/entrypoint.sh /usr/local/bin/sandbox-entrypoint
COPY --chmod=0755 images/base/scripts/cb-docker-build.sh /usr/local/bin/cb-docker-build
COPY --chmod=0755 images/base/scripts/idle-watchdog.sh /usr/local/bin/idle-watchdog
COPY --chmod=0755 images/base/scripts/keepalive.sh /usr/local/bin/keepalive

# There is no desktop keyring, so the VS Code CLI keeps its login in a file on the ephemeral disk.
ENV VSCODE_CLI_USE_FILE_KEYCHAIN=1

USER dev
WORKDIR /workspace
ENTRYPOINT ["/usr/local/bin/sandbox-entrypoint"]
