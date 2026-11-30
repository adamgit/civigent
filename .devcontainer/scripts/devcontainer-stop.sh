#!/usr/bin/env bash

source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/devcontainer-common.sh"

CID=$(docker ps -q --latest \
	  --filter "label=$DEVCONTAINER_LABEL")

if [ -n "$CID" ]; then
	  docker stop "$CID"
fi
