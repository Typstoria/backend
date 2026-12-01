#!/usr/bin/env bash
set -euo pipefail

digest=${1:?Pass a backend image digest}
registry_user=${2:?Pass the registry username}
[[ "$digest" =~ ^sha256:[0-9a-f]{64}$ && "$registry_user" =~ ^[A-Za-z0-9_-]+$ ]]
root=/srv/typstoria/backend
image="ghcr.io/typstoria/backend@$digest"
pending="$root/.migration-in-progress"
workers=(api compile history extract backup)
umask 077
exec 9>"$root/deploy.lock"
flock -x 9

DOCKER_CONFIG=$(mktemp -d)
export DOCKER_CONFIG
trap 'rm -rf -- "$DOCKER_CONFIG"; rm -f -- "$root/.image-next"' EXIT
docker login ghcr.io --username "$registry_user" --password-stdin

compose() {
  TYPSTORIA_BACKEND_IMAGE=$1 docker compose --project-name typstoria-backend \
    --project-directory "$root" --env-file "$root/secrets.env" --file "$root/compose.yaml" "${@:2}"
}

previous=''
if [[ -s "$root/image" ]]; then
  previous=$(cat "$root/image")
  [[ "$previous" =~ ^ghcr\.io/typstoria/backend@sha256:[0-9a-f]{64}$ ]]
fi
if [[ -e "$pending" && $(cat "$pending") != "$image" ]]; then
  echo 'Another image has an unfinished release. Inspect its database migration before proceeding.' >&2
  exit 1
fi

compose "$image" config --quiet
compose "$image" pull db api
compose "$image" run --rm --no-deps api /usr/local/bin/typstoria-rootless-docker \
  info --format '{{range .SecurityOptions}}{{println .}}{{end}}' | grep -Fx 'name=rootless'
compose "$image" up -d --wait --wait-timeout 80 db
compose "$image" run --rm --no-deps storage
if [[ ! -e "$pending" ]]; then
  compose "$image" stop "${workers[@]}"
  if [[ -n "$previous" && "$previous" != "$image" ]]; then
    backup="/backups/releases/pre-$(date -u +%Y%m%dT%H%M%SZ)-${digest:7:12}"
    if ! compose "$previous" run --rm --no-deps backup node dist/cli/system-backup.js "$backup"; then
      compose "$previous" up -d "${workers[@]}"
      exit 1
    fi
  fi
  printf '%s\n' "$image" > "$pending"
fi
compose "$image" run --rm --no-deps migrate
compose "$image" up -d --wait --wait-timeout 90 "${workers[@]}"
printf '%s\n' "$image" > "$root/.image-next"
mv -f -- "$root/.image-next" "$root/image"
rm -f -- "$pending"
