# syntax=docker/dockerfile:1
# Build context is the repository root: docker build -f images/base/Dockerfile .
FROM ubuntu:24.04

ARG OPENCODE_VERSION=2.6.7
# Checksums: https://downloads.claude.ai/claude-code-releases/<version>/manifest.json
ARG CLAUDE_CODE_VERSION=2.1.352
ARG CLAUDE_CODE_SHA256_AMD64=8bc94a846d365351c589c3e249b3c15de0f4fa7b17e32b903ad137d9cfdfa2fa
ARG CLAUDE_CODE_SHA256_ARM64=c8cb45c2b0d99c8ff8c8d5c82bee3164a367da500de74635afb656278edf8588
# Checksums: https://github.com/google-antigravity/antigravity-cli/releases
ARG ANTIGRAVITY_VERSION=1.6.4
ARG ANTIGRAVITY_SHA256_AMD64=67034c90fbd89a50bf474a1031c2aef8a4af9233ee9bab085a103636cd417ff0
ARG ANTIGRAVITY_SHA256_ARM64=eeade1b2b4f13bb950c1eceea202ba3ed3476ddc09a356ee442c711293361564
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

RUN case "${TARGETARCH}" in \
    amd64) arch=x64; sha="${CLAUDE_CODE_SHA256_AMD64}" ;; \
    arm64) arch=arm64; sha="${CLAUDE_CODE_SHA256_ARM64}" ;; \
    *) echo "Unsupported: ${TARGETARCH}" >&2; exit 1 ;; \
  esac \
  && curl -fsSL "https://downloads.claude.ai/claude-code-releases/${CLAUDE_CODE_VERSION}/linux-${arch}/claude" -o /usr/local/bin/claude \
  && echo "${sha}  /usr/local/bin/claude" | sha256sum -c - \
  && chmod 0755 /usr/local/bin/claude \
  && export HOME=/tmp/claude-check && mkdir "$HOME" \
  && claude --version \
  && rm -rf "$HOME"

RUN case "${TARGETARCH}" in \
    amd64) arch=x64; sha="${ANTIGRAVITY_SHA256_AMD64}" ;; \
    arm64) arch=arm64; sha="${ANTIGRAVITY_SHA256_ARM64}" ;; \
    *) echo "Unsupported: ${TARGETARCH}" >&2; exit 1 ;; \
  esac \
  && export HOME=/tmp/agy-install && mkdir "$HOME" \
  && curl -fsSL "https://github.com/google-antigravity/antigravity-cli/releases/download/${ANTIGRAVITY_VERSION}/agy_cli_linux_${arch}.tar.gz" -o "$HOME/agy.tgz" \
  && echo "${sha}  $HOME/agy.tgz" | sha256sum -c - \
  && tar -xzf "$HOME/agy.tgz" -C "$HOME" antigravity \
  && install -m 0755 "$HOME/antigravity" /usr/local/bin/agy \
  && AGY_CLI_DISABLE_AUTO_UPDATE=true agy --version \
  && rm -rf "$HOME"

# The Ubuntu image already has a user with UID 1000.
RUN userdel --remove ubuntu 2>/dev/null || true; \
  groupadd --gid 1000 dev \
  && useradd --uid 1000 --gid 1000 --create-home --shell /bin/bash dev \
  && install -d -o dev -g dev /workspace \
  && install -d /opt/opencode/context/base /opt/opencode/context/workflow /opt/opencode/watchdog.d

COPY context/ /opt/opencode/context/base/
COPY images/base/opencode.json /opt/opencode/default-opencode.json
COPY images/base/agent-aliases.sh /opt/opencode/agent-aliases.sh
COPY images/base/watchdog.conf /opt/opencode/watchdog.conf
COPY --chmod=0755 images/base/entrypoint.sh /usr/local/bin/sandbox-entrypoint
COPY --chmod=0755 images/base/scripts/cb-docker-build.sh /usr/local/bin/cb-docker-build
COPY --chmod=0755 images/base/scripts/idle-watchdog.sh /usr/local/bin/idle-watchdog
COPY --chmod=0755 images/base/scripts/keepalive.sh /usr/local/bin/keepalive
COPY --chmod=0755 images/base/scripts/refresh-github-token.sh /usr/local/bin/refresh-github-token

RUN echo '. /opt/opencode/agent-aliases.sh' >> /etc/bash.bashrc

# There is no desktop keyring, so logins are kept in files on the ephemeral disk.
ENV VSCODE_CLI_USE_FILE_KEYCHAIN=1 AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true
# Versions are pinned above. Antigravity only accepts "true", not "1".
ENV DISABLE_UPDATES=1 AGY_CLI_DISABLE_AUTO_UPDATE=true

USER dev
WORKDIR /workspace
ENTRYPOINT ["/usr/local/bin/sandbox-entrypoint"]
