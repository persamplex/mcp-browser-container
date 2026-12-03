FROM mcr.microsoft.com/playwright/mcp@sha256:2dfc17e08e8db54678ec965ce9ffb4100be0aa68135774d761bac9035ceb6668
USER root
ARG UBUNTU_MIRROR=
RUN set -eux; if [ -n "$UBUNTU_MIRROR" ]; then sed -i "s@http://archive.ubuntu.com/ubuntu/@${UBUNTU_MIRROR%/}/@g; s@http://security.ubuntu.com/ubuntu/@${UBUNTU_MIRROR%/}/@g" /etc/apt/sources.list.d/ubuntu.sources; fi; apt-get update; DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends x11vnc novnc websockify xauth; rm -rf /var/lib/apt/lists/*; install -d -m 700 -o node -g node /profiles
COPY --chown=node:node server.mjs /app/pool.mjs
RUN node --check /app/pool.mjs
USER node
ENV NODE_ENV=production PROFILE_DIR=/profiles
EXPOSE 8933
ENTRYPOINT ["/usr/local/bin/node","/app/pool.mjs"]
