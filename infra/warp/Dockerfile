# Node's official release supplies the pinned binary; the runtime stays Warp's
# minimal base (not latest-agents). Update both digests deliberately; see README.
# Node 22.24.0 (bookworm-slim).
FROM node@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS node

FROM warpdotdev/dev-base@sha256:22b70e92fb14215545eb64bedac50acdd31d6a88661c0e30fbd03411428eaba5 AS toolchain
COPY --from=node /usr/local/ /usr/local/
COPY package.json /tmp/warp-package.json
RUN node -e 'const p = require("/tmp/warp-package.json"); \
    const validPnpm = /^pnpm@\d+\.\d+\.\d+$/.test(p.packageManager); \
    if (process.versions.node !== p.engines.node || !validPnpm) process.exit(1)' \
    && npm install --global --ignore-scripts --force "$(node -p 'require("/tmp/warp-package.json").packageManager')" \
    && npm cache clean --force \
    && apt-get update \
    && apt-get install -y --no-install-recommends sudo \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --create-home --shell /bin/bash agent \
    && printf 'agent ALL=(ALL) NOPASSWD:ALL\nDefaults:agent !secure_path\n' > /etc/sudoers.d/agent \
    && chmod 0440 /etc/sudoers.d/agent \
    && mkdir -p /opt/pnpm/store /opt/warp-lockfile \
    && chown -R agent:agent /opt/pnpm /opt/warp-lockfile \
    && rm /tmp/warp-package.json

# One path for root and the runtime user; never a BuildKit cache mount, whose
# contents would disappear from the exported image. No credentials or repo source.
ENV npm_config_store_dir=/opt/pnpm/store
# Hardlinking lower image-layer files can trigger costly overlay copy-up.
# Copy directly into the checkout instead; keep cold/warm settings identical.
ENV npm_config_package_import_method=copy
USER agent
WORKDIR /home/agent

FROM toolchain AS warm
WORKDIR /opt/warp-lockfile
COPY --chown=agent:agent package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm fetch --frozen-lockfile --ignore-scripts \
    && rm -rf node_modules
WORKDIR /home/agent
CMD ["bash"]
