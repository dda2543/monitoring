#!/usr/bin/env bash
# Загрузка образов стенда и фиксация digest'ов.
#
#   scripts/pull-images.sh              # pull из реестров + печать digest'ов
#   scripts/pull-images.sh --offline    # загрузка tar-архивов из ./images/ (podman save)
#
# Из контейнера агента реестры недоступны (CONNECT → 403), поэтому скрипт предназначен
# хосту с доступом к docker.io. Digest'ы нужно перенести в deploy/podman/images.txt и
# в .container-файлы — иначе «стабильный тег» не даёт никакой воспроизводимости.
#
# Печатаем digest манифеста-ИНДЕКСА, а не образа. `podman inspect --format '{{.Digest}}'`
# даёт digest образа конкретной архитектуры: пропиненный, он ломает запуск на другой
# архитектуре (`Exec format error`, проверено 2026-12-20 при переезде с arm64 на x86_64).
# Индексный digest берётся из заголовка Docker-Content-Digest и разрешается в образ той
# архитектуры, где запускают.
#
# Pull сознательно идёт по тегу (пин снимаем): pull по устаревшему пину скачал бы образ
# чужой архитектуры и ровно то молча проигнорировал бы, что мы чиним.
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IMAGES_FILE="$REPO_DIR/deploy/podman/images.txt"
IMAGES=$(grep -vE '^[[:space:]]*(#|$)' "$IMAGES_FILE" | awk '{print $1}')
ACCEPT='application/vnd.oci.image.index.v1+json,application/vnd.docker.distribution.manifest.list.v2+json'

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

command -v curl >/dev/null 2>&1 || {
  echo "нужен curl: индексный digest из podman не взять (см. шапку этого скрипта)" >&2; exit 1; }

# index_digest <docker.io/путь:тег> — digest манифеста-индекса из реестра.
index_digest() {
  local ref="$1" path tag tok hdr dig
  case "$ref" in docker.io/*) path="${ref#docker.io/}" ;; *) return 1 ;; esac
  tag="${path##*:}"; path="${path%:$tag}"
  tok="$(curl -fsS --max-time 20 \
          "https://auth.docker.io/token?service=registry.docker.io&scope=repository:${path}:pull" \
          | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')" || return 1
  [ -n "$tok" ] || return 1
  hdr="$(curl -sS --max-time 30 -o /dev/null -D - \
          -H "Authorization: Bearer $tok" -H "Accept: $ACCEPT" \
          "https://registry-1.docker.io/v2/${path}/manifests/${tag}")" || return 1
  dig="$(printf '%s' "$hdr" | tr -d '\r' | awk 'tolower($1)=="docker-content-digest:"{print $2}')"
  [ -n "$dig" ] || return 1
  printf '%s\n' "$dig"
}

ARCH_HOST="$(uname -m)"; case "$ARCH_HOST" in x86_64) ARCH_HOST=amd64 ;; aarch64) ARCH_HOST=arm64 ;; esac
missing=0

for img in $IMAGES; do
  ref="${img%@*}"
  echo "pull: $ref"
  podman pull "$ref"
  arch="$(podman image inspect --format '{{.Architecture}}' "$ref" 2>/dev/null || echo неизвестно)"
  # Молча скачанный образ чужой архитектуры — то, из-за чего стенд потом падает на старте.
  if [ "$arch" != "$ARCH_HOST" ]; then
    echo "  ВНИМАНИЕ: образ $arch, а хост $ARCH_HOST" >&2
    missing=1
  else
    echo "  архитектура: $arch"
  fi
done

echo
echo "индексные digest'ы — перенести в deploy/podman/images.txt и в Image= манифестов:"
for img in $IMAGES; do
  ref="${img%@*}"
  if d="$(index_digest "$ref")"; then
    printf '%s  %s\n' "$ref" "$d"
  else
    printf '%s  НЕ ПОЛУЧЕН (нужен docker.io и доступ к реестру)\n' "$ref" >&2
    missing=1
  fi
done

if [ "$missing" -ne 0 ]; then
  echo
  echo "Есть предупреждения — не фиксировать эти значения, пока причина не ясна." >&2
  exit 1
fi

echo
echo "Проверка после фиксации: node scripts/validate.mjs && scripts/install.sh"
