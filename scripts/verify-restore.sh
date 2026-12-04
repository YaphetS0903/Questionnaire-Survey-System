#!/usr/bin/env bash
set -euo pipefail
umask 077
project_dir="$(cd "$(dirname "$0")/.." && pwd)"
database_dump="${1:?provide database dump path}"
files_archive="${2:?provide files archive path}"
restore_db="survey_restore_check_$(date -u +%Y%m%d%H%M%S)"
restored_files="$(mktemp -d)"
cd "$project_dir"
docker compose exec -T database createdb -U survey "$restore_db"
cleanup() { docker compose exec -T database dropdb -U survey "$restore_db"; rm -rf "$restored_files"; }
trap cleanup EXIT
docker compose exec -T database pg_restore -U survey -d "$restore_db" --exit-on-error < "$database_dump"
docker compose exec -T database psql -U survey -d "$restore_db" -Atc "SELECT json_build_object('employees',(SELECT COUNT(*) FROM employees),'campaigns',(SELECT COUNT(*) FROM campaigns),'participants',(SELECT COUNT(*) FROM participants),'responses',(SELECT COUNT(*) FROM responses),'signatures',(SELECT COUNT(*) FROM responses WHERE signature IS NOT NULL),'corrections',(SELECT COUNT(*) FROM corrections));"
tar -tzf "$files_archive" | while IFS= read -r entry; do
  case "$entry" in exports|exports/|exports/*) ;; *) printf 'Unexpected archive entry\n' >&2; exit 1;; esac
  case "/$entry/" in *'/../'*) printf 'Unsafe archive path\n' >&2; exit 1;; esac
done
tar -xzf "$files_archive" -C "$restored_files" --no-same-owner --no-same-permissions
printf 'Database and private files restored into isolated temporary locations and verified.\n'
