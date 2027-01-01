#!/usr/bin/env bash
set -euo pipefail
# Called only on ephemeral Linux runners. Discard the environment and drop
# privileges before executing the probe or any plugin code.
probe="$1"
/usr/bin/sudo -n /usr/bin/unshare --net /bin/sh -ec '
  /usr/sbin/ip link set lo up
  exec /usr/bin/setpriv --reuid="$1" --regid="$2" --init-groups --no-new-privs \
    /usr/bin/env -i PATH="$3" HOME="$4" DSH_HEAD_SHA="$5" DSH_RUN_DIR="$6" \
    node "$7" smoke
' sh "$(id -u)" "$(id -g)" "$PATH" "$HOME" "$DSH_HEAD_SHA" "$DSH_RUN_DIR" "$probe"
