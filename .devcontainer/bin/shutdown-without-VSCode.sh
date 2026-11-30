#!/usr/bin/env bash
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
PROJECT_NAME="$(basename "$PROJECT_DIR")"
CONFIG_FILE="${PROJECT_DIR}/.devcontainer/devcontainer.json"
MANUAL_NAME="${PROJECT_NAME}-manual-dev"

CONTAINER="$(
  docker ps -a \
    --filter "label=devcontainer.config_file=${CONFIG_FILE}" \
    --format '{{.Names}}' \
    | head -n1
)"

if [ -z "$CONTAINER" ] && docker container inspect "$MANUAL_NAME" >/dev/null 2>&1; then
  CONTAINER="$MANUAL_NAME"
fi

if [ -z "$CONTAINER" ]; then
  echo "No matching container found."
  exit 0
fi

docker stop "$CONTAINER" >/dev/null
echo "Stopped $CONTAINER"
