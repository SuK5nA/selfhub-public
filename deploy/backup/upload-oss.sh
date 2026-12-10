#!/usr/bin/env bash

set -euo pipefail
source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"

[[ $# == 1 ]] || fail 'Usage: upload-oss.sh BACKUP_ROOT'
[[ ${OSS_BUCKET:-} =~ ^[a-z0-9][a-z0-9-]+[a-z0-9]$ &&
   ${OSS_REGION:-} =~ ^[a-z0-9]+(-[a-z0-9]+)+$ &&
   -n ${OSS_ACCESS_KEY_ID:-} && -n ${OSS_ACCESS_KEY_SECRET:-} ]] || fail 'Missing OSS configuration'

root=$1
prefix="oss://$OSS_BUCKET/selfhub/daily"
files=(database.dump.enc fingerprints.tsv.enc site.tar.gz.enc config.tar.gz.enc SHA256SUMS)
oss=(/usr/local/bin/ossutil --config-file /dev/null --region "$OSS_REGION" --loglevel off --log-file /dev/null)
scratch=$(mktemp -d)
trap 'rm -r -- "$scratch"' EXIT
failed=0
for archive in "$root"/selfhub-backup-????????T??????Z-????????; do
  [[ -d $archive && ! -L $archive && ! -e $archive/.oss-uploaded ]] || continue
  for name in "${files[@]}"; do
    [[ -f $archive/$name && ! -L $archive/$name ]] || fail 'Invalid backup file'
  done
  (
    cd -- "$archive"
    cmp -s SHA256SUMS <(sha256sum "${files[@]:0:4}")
  ) || fail 'Local backup checksum mismatch'

  target="$prefix/${archive##*/}"
  # Publish SHA256SUMS last so it marks a complete upload.
  if (
    cd -- "$scratch"
    for name in "${files[@]}"; do
      "${oss[@]}" cp "$archive/$name" "$target/$name" --force --no-progress \
        --checkpoint-dir "$scratch" --retry-times 3 >"$scratch/oss.log" 2>&1 || exit 1
    done
  ); then
    touch -- "$archive/.oss-uploaded"
    printf '%s oss_upload=ok archive=%s objects=%s\n' "$(date -u +%FT%TZ)" "${archive##*/}" "${#files[@]}"
  else
    code=$(grep -oE 'AccessDenied|InvalidAccessKeyId|SignatureDoesNotMatch|NoSuchBucket|InvalidArgument|RequestTimeTooSkewed' \
      "$scratch/oss.log" | head -n 1 || true)
    printf '%s oss_upload=failed archive=%s code=%s\n' "$(date -u +%FT%TZ)" "${archive##*/}" "${code:-unclassified}" >&2
    failed=1
  fi
done
exit "$failed"
