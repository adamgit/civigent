#!/usr/bin/env bash

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd -- "$SCRIPT_DIR/../.." && pwd -P)"
PROJECT_NAME="${PROJECT_DIR##*/}"
WORKSPACE_DIR="/workspaces/$PROJECT_NAME"
IMAGE_NAME="${PROJECT_NAME,,}-dev"
DEVCONTAINER_LABEL="devcontainer.local_folder=$PROJECT_DIR"

readonly SCRIPT_DIR
readonly PROJECT_DIR
readonly PROJECT_NAME
readonly WORKSPACE_DIR
readonly IMAGE_NAME
readonly DEVCONTAINER_LABEL
