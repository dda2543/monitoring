#!/usr/bin/env bash
# Загрузка образов стенда и фиксация digest'ов.
#
#   scripts/pull-images.sh              # pull из реестров + печать digest'ов
#   scripts/pull-images.sh --offline    # загрузка tar-архивов из ./images/ (podman save)
#
# Из контейнера агента реестры недоступны (CONNECT → 403), поэтому скрипт предназначен
# хосту с доступом к docker.io. Digest'ы нужно перенести в deploy/podman/images.txt и
# в .container-файлы — иначе «стабильный тег» не даёт никакой воспроизводимости.
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IMAGES_FILE="$REPO_DIR/deploy/podman/images.txt"
IMAGES=$(grep -vE '^[[:space:]]*(#|$)' "$IMAGES_FILE" | awk '{print $1}')

if [ "${1:-}" = "--offline" ]; then
  shopt -s nullglob
  archives=("$REPO_DIR"/images/*.tar)
  [ "${#archives[@]}" -gt 0 ] || { echo "в $REPO_DIR/images нет .tar архивов"; exit 1; }
  for t in "${archives[@]}"; do
    echo "load: $t"
    podman load -i "$t"
  done
  echo "Готово. Digest'ы у офлайн-образов могут быть пустыми — это ограничение podman load."
  exit 0
fi

for img in $IMAGES; do
  echo "pull: $img"
  podman pull "$img"
done

echo
echo "digest'ы для фиксации в deploy/podman/images.txt:"
for img in $IMAGES; do
  printf '%s  %s\n' "$img" "$(podman inspect --format '{{.Digest}}' "$img" 2>/dev/null)"
done
echo
echo "Проверка после фиксации: node scripts/validate.mjs && scripts/install.sh"
