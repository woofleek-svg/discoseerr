#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -ne 2 ]; then
  echo "Usage: $0 <backup|restore> <absolute-or-relative-backup-file>" >&2
  exit 2
fi

command=$1
backup_path=$2
case "$backup_path" in
  /*) ;;
  *) backup_path="$PWD/$backup_path" ;;
esac

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
repo_root=$(CDPATH= cd -- "$script_dir/.." && pwd)
cd "$repo_root"

backup_dir=$(dirname -- "$backup_path")
backup_name=$(basename -- "$backup_path")
if [ "$command" = backup ]; then
  mkdir -p "$backup_dir"
elif [ "$command" = restore ]; then
  if [ ! -f "$backup_path" ]; then
    echo "Backup does not exist: $backup_path" >&2
    exit 1
  fi
  if docker compose ps --status running --services | grep -qx discoseerr; then
    echo "Stop the discoseerr service before restoring: docker compose stop discoseerr" >&2
    exit 1
  fi
else
  echo "Usage: $0 <backup|restore> <backup-file>" >&2
  exit 2
fi

# Run inside the application image so no Prisma CLI or sqlite3 binary is needed.
# The one-off container uses the same Compose named volume as the application.
if [ "$command" = backup ]; then
  volume="$backup_dir:/backups"
else
  volume="$backup_dir:/backups:ro"
fi

docker compose run --rm --no-deps --user root -v "$volume" discoseerr \
  sh -c 'node /app/scripts/sqlite-recovery.mjs "$1" "$2" && chown -R node:node /app/data' \
  sh "$command" "/backups/$backup_name"
