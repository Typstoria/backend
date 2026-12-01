#!/usr/bin/env bash
set -euo pipefail

socket=unix:///run/typstoria-sandbox/docker.sock
docker=/usr/local/bin/docker
unset DOCKER_CONTEXT DOCKER_TLS DOCKER_TLS_VERIFY DOCKER_CERT_PATH
args=("$@")
case "${args[0]:-}" in
  run|create)
    # In the separate rootless daemon, UID 0 maps to the dedicated host
    # account so the sandbox can read the private, read-only input mount.
    "$docker" --host "$socket" info --format '{{range .SecurityOptions}}{{println .}}{{end}}' |
      grep -Fxq 'name=rootless'
    mapped=0
    for ((i=1; i<${#args[@]}; i++)); do
      case "${args[i]}" in
        --user)
          [[ ${args[i+1]:-} =~ ^[1-9][0-9]*:[1-9][0-9]*$ ]]
          args[i+1]=0:0
          mapped=1
          break
          ;;
        --user=*)
          [[ ${args[i]#--user=} =~ ^[1-9][0-9]*:[1-9][0-9]*$ ]]
          args[i]=--user=0:0
          mapped=1
          break
          ;;
      esac
    done
    [[ $mapped == 1 ]]
    ;;
esac
exec "$docker" --host "$socket" "${args[@]}"
