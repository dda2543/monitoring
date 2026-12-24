#!/usr/bin/env bash
# Рендер Quadlet-манифестов: подставляет путь репозитория и значения из deploy/host.env.
#
#   bash scripts/render.sh <каталог-назначения>
#
# Вызывается из install.sh, но полезен и сам по себе — посмотреть, что реально уедет
# в ~/.config/containers/systemd, не запуская установку. Проверка «не осталось ли
# @PLACEHOLDER@» здесь, а не в install.sh: так она работает и в ручном прогоне.
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="${1:?usage: render.sh <каталог-назначения>}"
HOST_ENV="$REPO_DIR/deploy/host.env"
HOST_ENV_LOCAL="$REPO_DIR/deploy/host.env.local"

[ -f "$HOST_ENV" ] || { printf 'ОШИБКА: нет %s\n' "$HOST_ENV" >&2; exit 1; }
set -a
# shellcheck disable=SC1090
. "$HOST_ENV"
if [ -f "$HOST_ENV_LOCAL" ]; then . "$HOST_ENV_LOCAL"; fi
set +a

SUBST=( -e "s|@REPO_DIR@|$REPO_DIR|g"
        -e "s|@GRAFANA_BIND_ADDR@|${GRAFANA_BIND_ADDR:?host.env: нет GRAFANA_BIND_ADDR}|g"
        -e "s|@GRAFANA_HOST_PORT@|${GRAFANA_HOST_PORT:?host.env: нет GRAFANA_HOST_PORT}|g"
        -e "s|@VM_WRITE_ADDR@|${VM_WRITE_ADDR:-}|g"
        -e "s|@VM_WRITE_PORT@|${VM_WRITE_PORT:?host.env: нет VM_WRITE_PORT}|g"
        -e "s|@VLOGS_QUERY_ADDR@|${VLOGS_QUERY_ADDR:-}|g"
        -e "s|@VLOGS_QUERY_PORT@|${VLOGS_QUERY_PORT:?host.env: нет VLOGS_QUERY_PORT}|g"
        -e "s|@VLOGS_SYSLOG_ADDR@|${VLOGS_SYSLOG_ADDR:-}|g"
        -e "s|@VLOGS_SYSLOG_PORT@|${VLOGS_SYSLOG_PORT:?host.env: нет VLOGS_SYSLOG_PORT}|g"
        -e "s|@VLOGS_SYSLOG_TZ@|${VLOGS_SYSLOG_TZ:-}|g"
        -e "s|@MONITORING_SUBNET@|${MONITORING_SUBNET:?host.env: нет MONITORING_SUBNET}|g"
        -e "s|@MONITORING_GATEWAY@|${MONITORING_GATEWAY:?host.env: нет MONITORING_GATEWAY}|g"
        -e "s|@PROBE_EGRESS_SUBNET@|${PROBE_EGRESS_SUBNET:?host.env: нет PROBE_EGRESS_SUBNET}|g"
        -e "s|@PROBE_EGRESS_GATEWAY@|${PROBE_EGRESS_GATEWAY:?host.env: нет PROBE_EGRESS_GATEWAY}|g"
        -e "s|@LAN_ACCESS_SUBNET@|${LAN_ACCESS_SUBNET:?host.env: нет LAN_ACCESS_SUBNET}|g"
        -e "s|@LAN_ACCESS_GATEWAY@|${LAN_ACCESS_GATEWAY:?host.env: нет LAN_ACCESS_GATEWAY}|g"
        -e "s|@VM_MEMORY_LIMIT@|${VM_MEMORY_LIMIT:?host.env: нет VM_MEMORY_LIMIT}|g"
        -e "s|@VLOGS_MEMORY_LIMIT@|${VLOGS_MEMORY_LIMIT:?host.env: нет VLOGS_MEMORY_LIMIT}|g"
        -e "s|@GRAFANA_MEMORY_LIMIT@|${GRAFANA_MEMORY_LIMIT:?host.env: нет GRAFANA_MEMORY_LIMIT}|g"
        -e "s|@BLACKBOX_MEMORY_LIMIT@|${BLACKBOX_MEMORY_LIMIT:?host.env: нет BLACKBOX_MEMORY_LIMIT}|g"
        -e "s|@SNMP_EXPORTER_MEMORY_LIMIT@|${SNMP_EXPORTER_MEMORY_LIMIT:?host.env: нет SNMP_EXPORTER_MEMORY_LIMIT}|g"
        -e "s|@VM_RETENTION@|${VM_RETENTION:?host.env: нет VM_RETENTION}|g"
        -e "s|@VLOGS_RETENTION@|${VLOGS_RETENTION:?host.env: нет VLOGS_RETENTION}|g" )

# Пустой адрес публикации = порт не публикуем вовсе (доступ только изнутри сети стенда).
# Строку PublishPort убираем целиком, иначе sed оставил бы невалидное «PublishPort=:8428:8428».
# Правило общее для двух портов: VM_WRITE_ADDR (приём метрик) и VLOGS_QUERY_ADDR (запрос
# логов) — оба публикуются одинаково и одинаково «гасятся» пустым значением.
# Косвенная подстановка ${!name} намеренная: правило не должно разъезжаться при новом порту.
for name in VM_WRITE_ADDR VLOGS_QUERY_ADDR VLOGS_SYSLOG_ADDR; do
  if [ -z "${!name:-}" ]; then
    SUBST=( -e "/^PublishPort=@${name}@/d" "${SUBST[@]}" )
  fi
done

# Пустой VLOGS_SYSLOG_TZ = флаг не передаём вовсе (VL разбирает RFC3164 в локальной
# таймзоне контейнера). Строку убираем целиком, вместе с продолжением «\», иначе в Exec
# осталась бы строка «--syslog.timezone= \» с пустым значением.
if [ -z "${VLOGS_SYSLOG_TZ:-}" ]; then
  SUBST=( -e "/--syslog\.timezone=@VLOGS_SYSLOG_TZ@/d" "${SUBST[@]}" )
fi

# Каталог данных вместо named volumes — для хостов, где корень на флеш-носителе.
if [ -n "${MONITORING_DATA_DIR:-}" ]; then
  SUBST+=( -e "s|^Volume=vm-data:/storage.*|Volume=${MONITORING_DATA_DIR}/vm:/storage:z|"
           -e "s|^Volume=vlogs-data:/storage.*|Volume=${MONITORING_DATA_DIR}/vlogs:/storage:z|"
           -e "s|^Volume=grafana-data:/var/lib/grafana.*|Volume=${MONITORING_DATA_DIR}/grafana:/var/lib/grafana:z|" )
fi

mkdir -p "$OUT"
for f in "$REPO_DIR"/deploy/podman/*.network "$REPO_DIR"/deploy/podman/*.container; do
  sed "${SUBST[@]}" "$f" > "$OUT/$(basename "$f")"
done

if grep -lE '@[A-Z0-9_]+@' "$OUT"/*.network "$OUT"/*.container >/dev/null 2>&1; then
  echo "ОШИБКА: остались неподставленные плейсхолдеры:" >&2
  grep -nE '@[A-Z0-9_]+@' "$OUT"/*.network "$OUT"/*.container >&2
  exit 1
fi

# Как порты увидит хост: «не публикуется» = строка PublishPort удалена из рендера.
published() { [ -n "$1" ] && printf '%s:%s' "$1" "$2" || printf 'не публикуется'; }

echo "рендер в $OUT готов; данные: ${MONITORING_DATA_DIR:-named volumes}"
echo "  Grafana: ${GRAFANA_BIND_ADDR}:${GRAFANA_HOST_PORT}"
echo "  приём метрик (VM):   $(published "${VM_WRITE_ADDR:-}" "$VM_WRITE_PORT")"
echo "  запрос логов (VL):   $(published "${VLOGS_QUERY_ADDR:-}" "$VLOGS_QUERY_PORT")"
echo "  syslog-приём (VL):   $(published "${VLOGS_SYSLOG_ADDR:-}" "$VLOGS_SYSLOG_PORT")$( [ -n "${VLOGS_SYSLOG_TZ:-}" ] && echo "; tz ${VLOGS_SYSLOG_TZ}" )"
