#!/usr/bin/env bash

set -euo pipefail
source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"

[[ $# -ge 2 && $# -le 3 ]] || fail 'Usage: restore-check.sh ARCHIVE_DIR KEY [LOCAL_POSTGRES_IMAGE]'
archive=$(realpath -e -- "$1")
key=$(realpath -e -- "$2")
check_key "$2"
image=${3:-postgres:16-alpine}

cd -- "$archive"
files=(database.dump.enc fingerprints.tsv.enc site.tar.gz.enc config.tar.gz.enc)
for file in "${files[@]}" SHA256SUMS; do
  [[ -f $file && ! -L $file ]] || fail 'Archive is incomplete'
done
cmp -s SHA256SUMS <(sha256sum "${files[@]}") || fail 'SHA256SUMS mismatch'
sha256sum -c --strict SHA256SUMS
list_dump() {
  local status=0
  docker run --rm -i --pull never --network none "$image" pg_restore --list >/dev/null 2>&1 || status=$?
  cat >/dev/null
  return "$status"
}
crypt -d <database.dump.enc | list_dump || fail 'Could not list PostgreSQL archive'
for file in site.tar.gz.enc config.tar.gz.enc; do
  crypt -d <"$file" | tar -tzf - >/dev/null 2>&1 || fail "Could not list $file"
done

container=''
cleanup() {
  if [[ -n $container ]]; then
    docker rm -fv "$container" >/dev/null || return 1
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
container=$(POSTGRES_PASSWORD="$(openssl rand -hex 32)" docker run -d --pull never --network none \
  -e POSTGRES_PASSWORD -e POSTGRES_DB=selfhub_restore "$image") || fail 'Could not start isolated PostgreSQL'
[[ $container =~ ^[a-f0-9]{64}$ ]] || fail 'Invalid temporary container ID'

for ((attempt = 0; attempt < 60; attempt++)); do
  docker exec "$container" pg_isready -h 127.0.0.1 -U postgres -d selfhub_restore >/dev/null && break
  sleep 1
done
((attempt < 60)) || fail 'Isolated PostgreSQL did not start'
db_psql() {
  docker exec -i "$container" psql -XqAt -v ON_ERROR_STOP=1 -U postgres -d selfhub_restore
}
crypt -d <database.dump.enc | docker exec -i "$container" pg_restore -U postgres -d selfhub_restore \
  --exit-on-error --single-transaction --no-owner --no-acl 2>/dev/null || fail 'Database restore failed'

expected=$(crypt -d <fingerprints.tsv.enc) || fail 'Could not decrypt database fingerprints'
actual=$(fingerprint 2>/dev/null) || fail 'Could not fingerprint the isolated database'
[[ $actual == "$expected" ]] || fail 'Restored database rows or fingerprints differ'
printf '%s\n' "$actual" | cut -f1,2
cleanup
container=''
printf '%s restore=verified duration_seconds=%s\n' "$(date -u +%FT%TZ)" "$SECONDS"
