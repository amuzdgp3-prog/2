#!/usr/bin/env bash
# Independent archive of the production snapshot and all photos; never restores the local DB.
set -euo pipefail
umask 077

project_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
test "$project_dir" != /opt/sites/2
: "${SITE2_PROD_INTERFACE:?нужен физический сетевой интерфейс до прода}"
remote="${SITE2_PROD_SSH:-root@185.147.82.69}"
key="${SITE2_PROD_SYNC_KEY:-$HOME/.ssh/apixspb_sync}"
[[ "$SITE2_PROD_INTERFACE" =~ ^[[:alnum:]_.-]+$ && "$key" =~ ^/[[:alnum:]_./-]+$ ]]
ssh_command="ssh -B $SITE2_PROD_INTERFACE -i $key -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=20 -o ServerAliveInterval=15 -o ServerAliveCountMax=3"

backup_dir="$project_dir/backups/from-prod/daily"
mkdir -p "$backup_dir/db" "$backup_dir/photos"
exec 9>"$backup_dir/.backup.lock"
flock -n 9

log() { printf '%s %s\n' "$(date -Is)" "$*"; }
snapshot="$(mktemp "$backup_dir/db/.snapshot.XXXXXXXX")"
control_dir="$(mktemp -d "$backup_dir/.ssh.XXXXXXXX")"
# Reuse the authenticated, restricted connection for photos after downloading the dump.
ssh_command="$ssh_command -o ControlMaster=auto -o ControlPersist=60 -o ControlPath=$control_dir/control"
cleanup() {
  result=$?
  if [[ -S "$control_dir/control" ]]; then
    ssh -S "$control_dir/control" -O exit "$remote" > /dev/null 2>&1 || true
  fi
  rm -f -- "$control_dir/control"
  rmdir -- "$control_dir"
  rm -f -- "$snapshot"
  if (( result != 0 )); then log "ОШИБКА: резервное копирование не завершено (код $result)" >&2; fi
}
trap cleanup EXIT

transfer() {
  local attempt
  for attempt in 1 2 3; do
    if timeout 30m rsync -rt --chmod=Du=rwx,Dgo=,Fu=rw,Fgo= -e "$ssh_command" "$@"; then
      return 0
    fi
    log "Сбой передачи (попытка $attempt/3)" >&2
    if (( attempt < 3 )); then sleep 5; fi
  done
  return 1
}

log "Начато резервное копирование прода на этот ПК"
transfer "$remote:backups/hourly/site2-latest.dump" "$snapshot"
test -s "$snapshot"
# A stale hourly export must never be recorded as a new successful backup.
snapshot_age=$(( $(date +%s) - $(stat -c %Y "$snapshot") ))
if (( snapshot_age < -300 || snapshot_age > 10800 )); then
  log "ОШИБКА: снимок прода не свежий (возраст $snapshot_age секунд)" >&2
  exit 1
fi
test "$(head -c 5 "$snapshot")" = PGDMP
test -z "${DOCKER_HOST:-}${DOCKER_CONTEXT:-}"
test "$(docker context show)" = default
docker exec -i site2-db pg_restore --list < "$snapshot" > /dev/null
dump="$backup_dir/db/site2-$(TZ=Europe/Moscow date +%Y-%m-%d_%H-%M-%S).dump"
mv -- "$snapshot" "$dump"
(cd "$backup_dir/db" && sha256sum "$(basename "$dump")" > "$(basename "$dump").sha256")
log "Дамп сохранён и проверен: $(basename "$dump")"

# No --delete: a missing source photo must not erase the independent backup.
transfer "$remote:data/photos/" "$backup_dir/photos/"
log "Все каталоги фотографий скопированы без удаления предыдущих копий"

# Rotate only our timestamped archives, and only after all transfers succeeded.
find "$backup_dir/db" -maxdepth 1 -type f \
  \( -name 'site2-????-??-??_??-??-??.dump' -o -name 'site2-????-??-??_??-??-??.dump.sha256' \) \
  -mtime +30 -delete
date -Is > "$backup_dir/.last-success.tmp"
mv -f -- "$backup_dir/.last-success.tmp" "$backup_dir/last-success"
log "Бэкап завершён успешно"
