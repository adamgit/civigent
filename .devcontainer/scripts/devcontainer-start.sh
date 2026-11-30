#!/usr/bin/env bash

source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/devcontainer-common.sh"

CID=$(docker ps -aq --latest \
	  --filter "label=$DEVCONTAINER_LABEL")

docker start "$CID"
