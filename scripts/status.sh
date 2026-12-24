#!/usr/bin/env bash
# Состояние стенда: юниты, контейнеры, опубликованные порты, объём данных.
#
# Отдельная задача — показать, что контейнер запущен именно с теми аргументами и сетями,
# которые описаны в репозитории. Юниты в ~/.config/containers/systemd — рендер из
# deploy/podman, и после git pull без scripts/render.sh они устаревают молча: контейнер
# живёт, юнит active, а сети и ретеншен — прошлые. Отсюда разделы «сети», «ретеншен»
# и «расхождение с репозиторием» ниже: они сравнивают факт с репозиторием, а не с ожиданиями.
set -uo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
QUADLET_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/containers/systemd"
CONTAINERS=(victoria-metrics victorialogs grafana blackbox)

echo "=== systemd --user ==="
for u in "${UNITS[@]}"; do
  printf '  %-20s %s\n' "$u" "$(systemctl --user is-active "$u" 2>&1)"
done

echo "=== контейнеры в сети monitoring ==="
# {{.Size}} не используем: podman требует к нему --size и печатает ERRO без него.
podman ps --filter network=monitoring \
  --format '  {{.Names}}\t{{.Status}}' 2>&1

echo "=== сети контейнеров (фактически подключённые) ==="
# Ожидание: у blackbox — monitoring и probe-egress (внешние пробы), у остальных — только
# monitoring. Одна сеть у blackbox = probe-egress не применилась (устаревший рендер юнита).
for c in "${CONTAINERS[@]}"; do
  nets="$(podman inspect "$c" --format '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' 2>/dev/null)"
  printf '  %-18s %s\n' "$c" "${nets:-(контейнер не найден)}"
done

echo "=== опубликованные порты (Grafana, приём метрик VM, запрос логов VL; адреса — из host.env) ==="
# {{.Ports}} показывает и EXPOSE образа («8428/tcp» без стрелки) — это не публикация.
# Фактическая привязка к хосту узнаётся по «->».
podman ps --filter network=monitoring --format '{{.Names}} {{.Ports}}' 2>&1 | grep -- '->' || echo "  (наружу не опубликовано ничего)"

echo "=== ретеншен так, как его реально запустили ==="
# Аргументы запущенного контейнера, а не flags API: grep по «"retentionPeriod":» в
# /api/v1/status/flags на хосте 2026-12-23 вернул пусто (ключ там именуется не так, или
# его нет — не проверяли), и этот пустой вывод легко прочитать как «ретеншен не применился».
# Здесь вывод не зависит от формата ключей API.
for c in "${CONTAINERS[@]}"; do
  args="$(podman inspect "$c" --format '{{join .Args " "}}' 2>/dev/null)"
  [ -n "$args" ] || continue
  r="$(printf '%s' "$args" | tr ' ' '\n' | grep -i 'retention' | tr '\n' ' ')"
  printf '  %-18s %s\n' "$c" "${r:-(аргументов ретеншена нет — дефолт образа)}"
done

echo "=== объём данных ==="
for v in vm-data vlogs-data grafana-data; do
  mp="$(podman volume inspect --format '{{.Mountpoint}}' "$v" 2>/dev/null)"
  [ -n "$mp" ] && printf '  %-14s %s\n' "$v" "$(du -sh "$mp" 2>/dev/null | cut -f1)"
done

echo "=== расхождение репозитория и установленных юнитов ==="
# Юниты в $QUADLET_DIR — рендер из deploy/podman. Если после git pull их не пересобирали,
# контейнеры работают со старыми сетями, лимитами и ретеншеном, оставаясь active:
# systemd не знает, что в репозитории что-то изменилось.
tmp="$(mktemp -d)"
if bash "$REPO_DIR/scripts/render.sh" "$tmp" >/dev/null 2>&1; then
  drift=0
  for f in "$tmp"/*.network "$tmp"/*.container; do
    b="$(basename "$f")"
    if [ ! -f "$QUADLET_DIR/$b" ]; then
      printf '  не установлен: %s\n' "$b"; drift=1
    elif ! cmp -s "$f" "$QUADLET_DIR/$b"; then
      printf '  устарел: %s\n' "$b"; drift=1
    fi
  done
  for f in "$QUADLET_DIR"/*.network "$QUADLET_DIR"/*.container; do
    [ -e "$f" ] || continue
    b="$(basename "$f")"
    [ -f "$tmp/$b" ] || { printf '  лишний (нет в репозитории): %s\n' "$b"; drift=1; }
  done
  if [ "$drift" -eq 0 ]; then
    echo "  (расхождений нет)"
  else
    echo "  → bash scripts/render.sh $QUADLET_DIR && systemctl --user daemon-reload && рестарт изменённых юнитов"
  fi
else
  echo "  не проверено: render.sh не завершился (deploy/host.env на месте?)"
fi
[ -n "$tmp" ] && [ -d "$tmp" ] && rm -r -- "$tmp"
