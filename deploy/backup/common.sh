#!/usr/bin/env bash

export LC_ALL=C
umask 077

fail() {
  printf '%s %s\n' "$(date -u +%FT%TZ)" "$*" >&2
  exit 1
}

check_key() {
  [[ -f $1 && ! -L $1 && -s $1 && $(stat -c %a -- "$1") == 600 ]] ||
    fail 'A nonempty encryption key file with mode 600 is required'
}

crypt() {
  openssl enc "$1" -aes-256-cbc -pbkdf2 -iter 200000 -pass "file:$key"
}

fingerprint() {
  local snapshot=${1:-} import='' tables table
  if [[ -n $snapshot ]]; then
    [[ $snapshot =~ ^[0-9a-fA-F-]+$ ]] || return 1
    import="SET TRANSACTION SNAPSHOT '$snapshot';"
  fi

  tables=$(db_psql <<SQL
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
$import
SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename COLLATE "C";
COMMIT;
SQL
  ) || return 1
  [[ -n $tables ]] || return 1

  while IFS= read -r table; do
    [[ $table =~ ^[a-zA-Z_][a-zA-Z0-9_]*$ ]] || return 1
    db_psql <<SQL | {
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
$import
SET LOCAL TIME ZONE 'UTC';
SET LOCAL DateStyle TO 'ISO, YMD';
SET LOCAL bytea_output TO 'hex';
SELECT count(*) FROM public."$table";
SELECT row_data FROM (SELECT to_jsonb(t)::text AS row_data FROM public."$table" AS t) AS rows
ORDER BY row_data COLLATE "C";
COMMIT;
SQL
      local count digest
      IFS= read -r count && [[ $count =~ ^[0-9]+$ ]] || return 1
      digest=$(sha256sum) || return 1
      printf '%s\t%s\t%s\n' "$table" "$count" "${digest%% *}"
    } || return 1
  done <<< "$tables"
}
