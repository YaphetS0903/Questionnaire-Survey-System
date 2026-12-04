#!/usr/bin/env bash
set -euo pipefail
umask 077
project_dir="$(cd "$(dirname "$0")/.." && pwd)"
backup_dir="${1:-$project_dir/backups}"
mkdir -p "$backup_dir"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
cd "$project_dir"
docker compose exec -T database pg_dump -U survey -d survey -Fc > "$backup_dir/database-$stamp.dump"
docker compose exec -T app tar -C /app/data -czf - exports > "$backup_dir/files-$stamp.tar.gz"
printf 'Backup created: %s\n' "$stamp"
