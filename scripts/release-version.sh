#!/usr/bin/env bash
# Only an exact production tag may enable publishing. Rehearsals use the
# same application version so the installers and Store metadata agree.
set -euo pipefail
version=$(cargo metadata --locked --no-deps --format-version 1 --manifest-path src-tauri/Cargo.toml |
  jq -er '.packages[] | select(.name == "canvaz") | .version')
case "$GITHUB_REF" in
  refs/tags/v-test-?*) publish=false ;;
  "refs/tags/v$version") publish=true ;;
  *) echo "Expected v$version or a v-test-<name> tag" >&2; exit 1 ;;
esac
echo "version=v$version"
echo "publish=$publish"
