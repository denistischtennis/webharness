FROM node:24-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
   ca-certificates chromium chromium-driver fonts-liberation fonts-noto-color-emoji git \
   curl file gdb iproute2 iptables iputils-ping jq less net-tools openvpn openssh-client procps \
   rsync strace sudo unzip vim-tiny wget zip zstd \
   imagemagick libreoffice-calc libreoffice-impress libreoffice-writer \
   make pandoc poppler-utils python3 python3-defusedxml python3-lxml python3-openpyxl \
   python3-pandas python3-pip python3-pypdf python3-reportlab qpdf tesseract-ocr g++ \
 && rm -rf /var/lib/apt/lists/* \
 && npm install --global \
    bun@1.4.5 \
    @oh-my-pi/pi-coding-agent@19.2.1 \
    @openai/codex@0.172.0 \
    @anthropic-ai/claude-code@2.1.332 \
    @cyanheads/pubmed-mcp-server@2.12.4 \
    docx@9.5.1 \
    pdf-lib@1.17.1 \
    pdfjs-dist@5.4.624 \
    pptxgenjs@4.0.1 \
    react-icons@5.5.0 \
    react@19.2.0 \
    react-dom@19.2.0 \
    sharp@0.34.5 \
 && pip3 install --break-system-packages --no-cache-dir \
    markitdown==0.1.4 \
    pdf2image==1.17.0 \
    pdfplumber==0.11.8 \
    pillow==12.0.0 \
    pypdfium2==5.1.0 \
    python-pptx==1.0.2 \
    pytesseract==0.3.13

ARG GROK_VERSION=1.0.106
RUN curl -fsSL "https://x.ai/cli/grok-${GROK_VERSION}-linux-x86_64.zst" \
    -o /tmp/grok.zst \
 && zstd -dc /tmp/grok.zst > /usr/local/bin/grok \
 && chmod 755 /usr/local/bin/grok \
 && rm /tmp/grok.zst

RUN for name in chromium-browser chrome google-chrome google-chrome-stable; do \
    printf '#!/bin/sh\n# Workspace containers drop all capabilities, so the Chromium setuid/userns\n# sandbox cannot work and the Docker 64 MiB /dev/shm default is too small:\n# always pass both flags.\nexec /usr/bin/chromium --no-sandbox --disable-dev-shm-usage "$@"\n' > "/usr/local/bin/$name"; \
    chmod 755 "/usr/local/bin/$name"; \
  done

ARG DOCKER_CLI_VERSION=27.5.1
RUN curl -fsSL "https://download.docker.com/linux/static/stable/x86_64/docker-${DOCKER_CLI_VERSION}.tgz" \
    | tar -xzO docker/docker > /usr/local/bin/docker \
  && chmod 755 /usr/local/bin/docker

RUN git config --system --add safe.directory '*'

WORKDIR /opt/workspace-harness
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN corepack pnpm install --frozen-lockfile --prod
COPY src/runner ./src/runner
COPY src/shared ./src/shared
COPY src/runtime ./src/runtime
ARG WH_DEFAULT_BUNDLE_VERSION=v2
COPY defaults/${WH_DEFAULT_BUNDLE_VERSION} /opt/workspace-harness/defaults/${WH_DEFAULT_BUNDLE_VERSION}
COPY defaults/${WH_DEFAULT_BUNDLE_VERSION}/skills /opt/workspace-harness/global-skills
COPY defaults/${WH_DEFAULT_BUNDLE_VERSION}/mcps /opt/workspace-harness/global-mcps
RUN chmod -R a+rX /opt/workspace-harness/defaults/${WH_DEFAULT_BUNDLE_VERSION}
RUN install -d -o node -g node /home/node/workspace /home/node/.omp \
 && install -d -m 0700 -o node -g node /home/node/.workspace-harness

ENV HOME=/home/node \
    CHROME_PATH=/usr/local/bin/chromium-browser \
    PUPPETEER_EXECUTABLE_PATH=/usr/local/bin/chromium-browser \
    NODE_PATH=/usr/local/lib/node_modules \
    PATH=/home/node/.workspace-harness/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    WH_WORKSPACE=/home/node/workspace \
    WH_STATE_DIR=/home/node/.workspace-harness \
    WH_DEFAULT_BUNDLE=/opt/workspace-harness/defaults/${WH_DEFAULT_BUNDLE_VERSION} \
    PI_CODING_AGENT_DIR=/home/node/.omp/agent \
    WH_OMP_BIN=omp
WORKDIR /home/node/workspace
USER node
ENTRYPOINT ["node", "--experimental-strip-types", "/opt/workspace-harness/src/runner/main.ts"]
