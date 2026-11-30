#!/usr/bin/env bash

source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/devcontainer-common.sh"

CID=$(docker ps -aq --latest \
	  --filter "label=$DEVCONTAINER_LABEL")

if [ -n "$CID" ]; then
	  echo "Existing devcontainer found ($CID) - nothing to build."
	    echo "Use .devcontainer/scripts/devcontainer-start.sh"
	      exit 0
fi

echo
echo "################################################################################"
echo "#                                                                              #"
echo "#   WARNING: NO EXISTING DEVCONTAINER FOUND FOR THIS PROJECT                   #"
echo "#                                                                              #"
echo "#   This will create a NON-CURSOR, NON-VSCODE container.                       #"
echo "#   Cursor and VSCode will NOT reuse this container.                           #"
echo "#                                                                              #"
echo "#   If you need interop with Cursor or VSCode: CANCEL NOW (Ctrl+C) and open    #"
echo "#   this project in Cursor or VSCode first, so that it creates the container.  #"
echo "#                                                                              #"
echo "################################################################################"
echo

read -n 1 -s -r -p "Press any key to continue, or Ctrl+C to cancel..."
echo

docker build \
	  -t "$IMAGE_NAME" \
	    "$PROJECT_DIR/.devcontainer" ||
	      exit 1

docker create \
	  --label "$DEVCONTAINER_LABEL" \
	    --add-host=host.docker.internal:host-gateway \
	      -v "$PROJECT_DIR:$WORKSPACE_DIR" \
	        -w "$WORKSPACE_DIR" \
		  "$IMAGE_NAME" \
		    sleep infinity
