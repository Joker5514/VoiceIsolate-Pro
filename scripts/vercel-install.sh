#!/usr/bin/env bash
# Vercel install hook — always use pnpm (never npm).
# Bare npm fails on this repo: pnpm-only lockfile, no package-lock.json.
# --no-frozen-lockfile: frozen install has failed on Vercel since PR #1008
# (pnpm overrides + patchedDependencies); let pnpm reconcile in the build
# container instead of hard-failing the deploy. Lockfile in git is unchanged.
# --ignore-scripts: --no-frozen-lockfile alone still failed preview on
# PR #1014; skip dependency build scripts in the Vercel container (the
# static build does not need them) to rule out fresh-install script failures.
set -euo pipefail

HAD_NODE=1
NODE_BIN="node"
if ! command -v "${NODE_BIN}" >/dev/null 2>&1 && command -v node.exe >/dev/null 2>&1; then
  HAD_NODE=0
  NODE_SHIM_DIR="$(mktemp -d)"
  printf '#!/usr/bin/env sh\nexec node.exe "$@"\n' > "${NODE_SHIM_DIR}/node"
  chmod +x "${NODE_SHIM_DIR}/node"
  export PATH="${NODE_SHIM_DIR}:${PATH}"
fi

PNPM_VERSION="$("${NODE_BIN}" -p "require('./package.json').packageManager.split('@')[1]")"

if command -v corepack >/dev/null 2>&1; then
  corepack enable
  corepack prepare "pnpm@${PNPM_VERSION}" --activate
elif command -v corepack.cmd >/dev/null 2>&1; then
  corepack.cmd enable
  corepack.cmd prepare "pnpm@${PNPM_VERSION}" --activate
else
  echo "corepack not found; using pinned pnpm fallback"
fi

if [ "${HAD_NODE}" = "1" ] && command -v pnpm >/dev/null 2>&1; then
  pnpm install --no-frozen-lockfile --ignore-scripts
elif command -v npx >/dev/null 2>&1; then
  npx --yes "pnpm@${PNPM_VERSION}" install --no-frozen-lockfile --ignore-scripts
else
  echo "pnpm fallback unavailable" >&2
  exit 1
fi
