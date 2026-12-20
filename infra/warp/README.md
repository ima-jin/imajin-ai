# Warp development image

`ghcr.io/ima-jin/warp-dev` contains the minimal Warp base, exact Node version
from root `package.json` `engines.node`, exact `packageManager` pnpm version,
and the dependencies from `pnpm-lock.yaml` (development dependencies included).
Node was previously unpinned in the root manifest; 22.24.0 follows CI's Node 22.
Both upstream image indexes are digest-pinned; no third-party agent CLI bundle
is added. The final image defaults to non-root `agent` with passwordless sudo
for environment setup, matching Warp's normal non-root setup capabilities.

## Publish and select

The **Warp Dev Image** workflow validates PRs without registry credentials.
On matching main pushes (or a manual main dispatch) it verifies, then publishes
`:<full commit SHA>` and `:main`. Only the publish job has `packages: write`.
This run must not manually dispatch CI.

On the first publish, Ryan must open the `ima-jin/warp-dev` GitHub package
settings and change visibility to **Public**. GHCR creates new packages private;
the workflow cannot set package visibility with `GITHUB_TOKEN`. The final
anonymous-manifest check deliberately fails while the package is private.
Do not call an authenticated pull proof of public access. From a clean client:

```sh
docker --config "$(mktemp -d)" pull ghcr.io/ima-jin/warp-dev:<full commit SHA>
```

Ryan edits the **image field** of Warp environment
`L2DO7swtN7Ku3G7gVPwziI` to
`ghcr.io/ima-jin/warp-dev:<full commit SHA>` after that image is public.
Prefer the immutable SHA over `:main`; the latter is a convenience tag.
Keep the setup install as
`pnpm install --frozen-lockfile --prefer-offline --loglevel=error`.
Do not override `npm_config_store_dir` or mount an empty volume at
`/opt/pnpm/store`: the warm content lives there and is writable by `agent`.
The image sets `npm_config_package_import_method=copy` to avoid hardlinking
lower image-layer files and triggering overlay copy-up on each new checkout.
Other checked-out repositories or a newer lockfile can download their missing
packages normally; the image does not promise an offline store for those repos.

## Bump and verify

Resolve `docker buildx imagetools inspect warpdotdev/dev-base:latest`, review
its platforms/config, and replace only the Warp `FROM` digest in `Dockerfile`.
Never use a floating base in the committed Dockerfile. For Node updates, edit
`engines.node`, resolve the corresponding official
`node:<version>-bookworm-slim` digest, update its `FROM`, and run a frozen
install, committing any lockfile change. pnpm follows `packageManager` directly.
No credential files or source enter the allowlisted build context, and fetch
uses `--ignore-scripts`. The store is an image layer, not an ephemeral cache mount.

```sh
docker build --target toolchain -t warp-dev:toolchain -f infra/warp/Dockerfile .
docker build -t warp-dev:verify -f infra/warp/Dockerfile .
bash infra/warp/verify.sh warp-dev:verify
```

The verification runs exactly one cold install in the toolchain-only image
and one warm install in the final image; the latter has `--network=none` and
`--offline`. It reports milliseconds for both in the workflow summary.
Both use `--ignore-scripts` to isolate dependency retrieval from lifecycle
scripts; these are **not** end-to-end Warp environment setup timings.
Runtime tool versions, the non-root user, and store permissions are checked too.
The normal repo CI executes `scripts/__tests__/warp-dev-image.test.mjs`.

Post-merge operator check: record one complete setup run on the previous Warp
image, change the image field as above, then record one setup run on the new
image at the same repository SHA. Compare the setup durations and pnpm's
downloaded/reused counts; run the normal frozen install with lifecycle scripts.
Do not report the isolated Docker benchmark as this environment-level proof.
