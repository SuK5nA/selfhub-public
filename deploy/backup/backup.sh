#!/usr/bin/env bash

set -euo pipefail
source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"

[[ $# -ge 7 ]] || fail 'Usage: backup.sh ROOT KEY COMPOSE_FILE ENV_FILE SITE DB NGINX_FILE [NGINX_FILE...]'
backup_root=$1 key=$2 compose_file=$3 env_file=$4 site=$5 db=$6
shift 6
retain_days=${SELFHUB_BACKUP_RETENTION_DAYS:-7}
[[ $retain_days =~ ^[1-9][0-9]{0,3}$ ]] || fail 'Retention must be a positive number of days'
check_key "$key"
[[ -f $env_file && ! -L $env_file && $(stat -c %a -- "$env_file") == 600 ]] ||
  fail 'The Compose environment file must have mode 600'

compose=(docker compose --env-file "$env_file" -f "$compose_file")
db_user=${SELFHUB_BACKUP_DB_USER:-selfhub}
db_psql() {
  "${compose[@]}" exec -T postgres psql -XqAt -v ON_ERROR_STOP=1 -U "$db_user" -d "$db"
}

site_target=$(realpath -e -- "$site") || fail 'Cannot resolve site'
[[ $site == /* && $site_target != / && -d $site_target ]] || fail 'Specify the absolute site directory or link'
key=$(realpath -e -- "$key")
case "$key" in "$site_target/"*) fail 'Keep the encryption key outside the archived site' ;; esac
config_names=()
for path in "$compose_file" "$env_file" "$@"; do
  [[ $path == /* && -f $path ]] || fail 'Specify absolute paths to the Compose, environment and nginx files'
  target=$(realpath -e -- "$path") || fail 'Cannot resolve configuration file'
  [[ $target != "$key" ]] || fail 'Keep the encryption key outside the configuration archive'
  config_names+=("${path#/}")
  [[ $path == "$target" ]] || config_names+=("${target#/}")
done
if [[ -L $site ]]; then
  config_names+=("${site#/}")
fi

mkdir -p -m 700 -- "$backup_root"
backup_root=$(realpath -e -- "$backup_root")
[[ $backup_root != / && $(stat -c %a -- "$backup_root") == 700 ]] || fail 'Backup root must have mode 700'
case "$backup_root/" in "$site_target/"*) fail 'Backup root must be outside the archived site' ;; esac

exec {lock_fd}>"$backup_root/.selfhub-backup.lock"
flock -n "$lock_fd" || fail 'A backup is already running'
staging=$(mktemp -d "$backup_root/.selfhub-backup-XXXXXXXX")
trap '[[ ! -d $staging ]] || rm -r -- "$staging"' EXIT
stamp=$(date -u +%Y%m%dT%H%M%SZ)
archive="$backup_root/selfhub-backup-$stamp-${staging##*-}"

coproc SNAPSHOT { db_psql 2>/dev/null; }
snapshot_pid=$SNAPSHOT_PID
printf '%s\n' 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;' 'SELECT pg_export_snapshot();' >&"${SNAPSHOT[1]}"
IFS= read -r -t 30 snapshot <&"${SNAPSHOT[0]}" || fail 'Could not export a PostgreSQL snapshot'
[[ $snapshot =~ ^[0-9a-fA-F-]+$ ]] || fail 'Invalid PostgreSQL snapshot'

"${compose[@]}" exec -T postgres pg_dump -Fc -U "$db_user" -d "$db" --snapshot="$snapshot" \
  </dev/null 2>/dev/null | crypt -e >"$staging/database.dump.enc" || fail 'Database dump failed'
fingerprint "$snapshot" 2>/dev/null | crypt -e >"$staging/fingerprints.tsv.enc" || fail 'Database fingerprint failed'
printf '%s\n' 'COMMIT;' '\q' >&"${SNAPSHOT[1]}"
wait "$snapshot_pid" || fail 'Snapshot session failed'

tar -czf - -C / -- "${site_target#/}" 2>/dev/null | crypt -e >"$staging/site.tar.gz.enc" || fail 'Site archive failed'
tar -czf - -C / -- "${config_names[@]}" 2>/dev/null | crypt -e >"$staging/config.tar.gz.enc" || fail 'Configuration archive failed'
(
  cd -- "$staging"
  sha256sum database.dump.enc fingerprints.tsv.enc site.tar.gz.enc config.tar.gz.enc >SHA256SUMS
  sha256sum -c --strict SHA256SUMS
)
mv -T -- "$staging" "$archive"
printf '%s backup=%s duration_seconds=%s retention_days=%s\n' "$(date -u +%FT%TZ)" "$archive" "$SECONDS" "$retain_days"

while IFS= read -r -d '' expired; do
  rm -r -- "$expired"
  printf '%s pruned=%s\n' "$(date -u +%FT%TZ)" "$expired"
done < <(find "$backup_root" -mindepth 1 -maxdepth 1 -type d \
  -name 'selfhub-backup-????????T??????Z-????????' -mtime "+$((retain_days - 1))" -print0)

if [[ -n ${OSS_BUCKET:-} ]]; then
  bash "$(dirname -- "${BASH_SOURCE[0]}")/upload-oss.sh" "$backup_root"
fi
