#!/usr/bin/env bash
# Run in the repository/install root, before any dependency installation.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib/deploy-safety.sh"
[[ $# -eq 1 ]] || { deploy_error 'Expected package manager: npm, pnpm or yarn'; exit 2; }
check_deploy_lockfiles "$1"
