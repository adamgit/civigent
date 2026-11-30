#!/usr/bin/env bash

source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/devcontainer-common.sh"

CID=$(docker ps -aq --latest \
	  --filter "label=$DEVCONTAINER_LABEL")

docker exec \
	  -it \
	    -u node \
	      -w "$WORKSPACE_DIR" \
	        "$CID" \
		  sh -c 'PATH="/home/node/.local/bin:$PATH"; export PATH; exec "$@"' \
		    _ "$@"
