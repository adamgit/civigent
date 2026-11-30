#!/usr/bin/env bash
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
PROJECT_NAME="$(basename "$PROJECT_DIR")"
CONFIG_FILE="${PROJECT_DIR}/.devcontainer/devcontainer.json"

MANUAL_NAME="${PROJECT_NAME}-manual-dev"
REMOTE_USER="node"

find_existing_container() {
  docker ps -a \
    --filter "label=devcontainer.config_file=${CONFIG_FILE}" \
    --format '{{.Names}}' \
    | head -n1
}

find_by_mount() {
  for C in $(docker ps -aq); do
    docker inspect --format '{{.Name}} {{json .Mounts}} {{json .Config.Labels}}' "$C" \
      | grep -F "$PROJECT_DIR" >/dev/null \
      && docker ps -a --filter "id=$C" --format '{{.Names}}'
  done | head -n1
}

container_workspace() {
  local c="$1"
  docker inspect --format '{{range .Mounts}}{{if eq .Source "'"${PROJECT_DIR}"'"}}{{.Destination}}{{end}}{{end}}' "$c"
}

CONTAINER="$(find_existing_container)"

if [ -z "$CONTAINER" ]; then
  CONTAINER="$(find_by_mount)"
fi

if [ -n "$CONTAINER" ]; then
  WORKSPACE="$(container_workspace "$CONTAINER")"
  if [ -z "$WORKSPACE" ]; then
    WORKSPACE="/workspaces/${PROJECT_NAME}"
  fi

  docker start "$CONTAINER" >/dev/null

  exec docker exec -it \
    --user "$REMOTE_USER" \
    -w "$WORKSPACE" \
    "$CONTAINER" \
    bash
fi

# No existing VS Code container found.
# Recreate using the known VS Code-generated image if available.
IMAGE="$(
  docker image ls --format '{{.Repository}}:{{.Tag}}' \
    | grep -E "^vsc-${PROJECT_NAME}-.*-uid:latest$" \
    | head -n1
)"

if [ -z "$IMAGE" ]; then
  IMAGE="mcr.microsoft.com/devcontainers/javascript-node:24-bookworm"
fi

WORKSPACE="/workspaces/${PROJECT_NAME}"

if ! docker container inspect "$MANUAL_NAME" >/dev/null 2>&1; then
  docker run -d \
    --name "$MANUAL_NAME" \
    --add-host=host.docker.internal:host-gateway \
    --mount "type=bind,source=${PROJECT_DIR},target=${WORKSPACE}" \
    --mount "type=volume,source=vscode,target=/vscode" \
    -w "$WORKSPACE" \
    "$IMAGE" \
    sleep infinity >/dev/null
else
  docker start "$MANUAL_NAME" >/dev/null
fi

exec docker exec -it \
  --user "$REMOTE_USER" \
  -w "$WORKSPACE" \
  "$MANUAL_NAME" \
  bash
