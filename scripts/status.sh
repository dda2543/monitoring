#!/usr/bin/env bash
# Состояние стенда: юниты, контейнеры, опубликованные порты, объём данных.
set -uo pipefail

UNITS=(victoria-metrics victoria-logs grafana blackbox-exporter)

echo "=== systemd --user ==="
for u in "${UNITS[@]}"; do
  printf '  %-20s %s\n' "$u" "$(systemctl --user is-active "$u" 2>&1)"
done

echo "=== контейнеры в сети monitoring ==="
# {{.Size}} не используем: podman требует к нему --size и печатает ERRO без него.
podman ps --filter network=monitoring \
  --format '  {{.Names}}\t{{.Status}}' 2>&1

echo "=== опубликованные порты (должна быть только Grafana на 127.0.0.1) ==="
# {{.Ports}} показывает и EXPOSE образа («8428/tcp» без стрелки) — это не публикация.
# Фактическая привязка к хосту узнаётся по «->».
podman ps --filter network=monitoring --format '{{.Names}} {{.Ports}}' 2>&1 | grep -- '->' || echo "  (наружу не опубликовано ничего)"

echo "=== объём данных ==="
for v in vm-data vlogs-data grafana-data; do
  mp="$(podman volume inspect --format '{{.Mountpoint}}' "$v" 2>/dev/null)"
  [ -n "$mp" ] && printf '  %-14s %s\n' "$v" "$(du -sh "$mp" 2>/dev/null | cut -f1)"
done
