#!/usr/bin/env bash
set -euo pipefail

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
repo_root=$(CDPATH= cd -- "$script_dir/.." && pwd)
cd "$repo_root"

project="discoseerr-recovery-$$"
scratch=$(mktemp -d "${TMPDIR:-/tmp}/discoseerr-recovery.XXXXXX")
export COMPOSE_PROJECT_NAME="$project"
export APP_PORT=0

cleanup() {
  docker compose down -v --remove-orphans
  rm -rf "$scratch"
}
trap cleanup EXIT

wait_for_status() {
  local attempt
  for ((attempt = 0; attempt < 60; attempt += 1)); do
    if docker compose exec -T discoseerr node -e \
      "fetch('http://127.0.0.1:3000/api/status').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" \
      >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  echo "Discoseerr did not become healthy in the disposable Compose project" >&2
  return 1
}

docker compose up -d --build
wait_for_status

# Seed a row through the real runtime database, then prove that restore brings
# back the backup contents rather than merely replacing the database file.
docker compose exec -T discoseerr node --input-type=module -e \
  'import { DatabaseSync } from "node:sqlite"; const db = new DatabaseSync(process.env.DATABASE_URL.slice(5)); db.prepare("INSERT INTO Setting (key, value) VALUES (?, ?)").run("recovery-test", "original"); db.close();'

backup="$scratch/discoseerr-backup.db"
bash scripts/sqlite-recovery.sh backup "$backup"

docker compose exec -T discoseerr node --input-type=module -e \
  'import { DatabaseSync } from "node:sqlite"; const db = new DatabaseSync(process.env.DATABASE_URL.slice(5)); db.prepare("UPDATE Setting SET value = ? WHERE key = ?").run("changed", "recovery-test"); db.close();'

docker compose stop discoseerr
bash scripts/sqlite-recovery.sh restore "$backup"
docker compose start discoseerr
wait_for_status

restored_value=$(docker compose exec -T discoseerr node --input-type=module -e \
  'import { DatabaseSync } from "node:sqlite"; const db = new DatabaseSync(process.env.DATABASE_URL.slice(5)); console.log(db.prepare("SELECT value FROM Setting WHERE key = ?").get("recovery-test").value); db.close();' \
  2>/dev/null)
if [ "$restored_value" != original ]; then
  echo "Restore verification failed: expected original, got $restored_value" >&2
  exit 1
fi

echo "SQLite Compose backup/restore recovery check passed"
