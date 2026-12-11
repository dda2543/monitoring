#!/usr/bin/env bash
# Состояние стенда: юниты, контейнеры, опубликованные порты, объём данных.
set -uo pipefail

UNITS=(victoria-metrics victoria-logs grafana blackbox-exporter)

echo "=== systemd --user ==="
for u in "${UNITS[@]}"; do
  printf '  %-20s %s\n' "$u" "$(systemctl --user is-active "$u" 2>&1)"
done

echo "=== контейнеры в сети monitoring ==="
podman ps --filter network=monitoring \
  --format '  {{.Names}}\t{{.Status}}\t{{.Size}}' 2>&1

echo "=== опубликованные порты (должна быть только Grafana на 127.0.0.1) ==="
podman ps --filter network=monitoring --format '{{.Names}} {{.Ports}}' 2>&1 | grep -v ' $' || echo "  (пусто)"

echo "=== объём данных ==="
for v in vm-data vlogs-data grafana-data; do
  mp="$(podman volume inspect --format '{{.Mountpoint}}' "$v" 2>/dev/null)"
  [ -n "$mp" ] && printf '  %-14s %s\n' "$v" "$(du -sh "$mp" 2>/dev/null | cut -f1)"
done
