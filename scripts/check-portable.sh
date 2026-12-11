#!/usr/bin/env bash
# Проверка, что в репозитории нет привязки к конкретному железу и личных значений.
# Смысл: репозиторий публичный и переживает замену оборудования, поэтому литералы
# конкретного хоста в нём — баг. Запускать перед каждым push.
#
#   bash scripts/check-portable.sh
set -uo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
status=0

check() {
  local title="$1" pattern="$2"; shift 2
  local -a extra=()
  local e; for e in "$@"; do extra+=(--exclude="$e"); done
  local hits
  hits="$(grep -rniE "$pattern" . \
            --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=data \
            --exclude-dir=images --exclude='check-portable.sh' "${extra[@]}" 2>/dev/null)"
  if [ -n "$hits" ]; then
    printf 'НАЙДЕНО — %s:\n' "$title"
    printf '%s\n' "$hits" | sed 's/^/  /'
    status=1
  else
    printf 'чисто  — %s\n' "$title"
  fi
}

# Имена устройств, разделы, UUID, домашние пути конкретного пользователя.
check "имена устройств и UUID" '/dev/(sd[a-z]|mmcblk|nvme)|mmcblk[0-9]|by-uuid|uuid=[0-9a-f]{4}'
# validate.mjs исключён из этой проверки по той же причине, по какой исключён сам скрипт:
# он хранит эти паттерны как данные (DASH_FORBIDDEN), и иначе проверка ловит саму себя.
check "hostname целевого хоста" 'raspberrypi|localhost\.local' 'validate.mjs'
# Подсеть сети стенда — легальное значение по умолчанию в host.env, поэтому этот файл
# из проверки исключён: host.env и есть отведённое место для значений хоста.
check "приватные подсети как данные" '(^|[^0-9])(192\.168\.[0-9]+\.|10\.[0-9]+\.[0-9]+\.[0-9]+/24)' 'host.env'
check "домашние пути" '/home/[a-z0-9][a-z0-9_-]*'
# Секрет, записанный литералом: ключевое слово, «=» и конкретное значение.
check "секреты литералом" '(api[_-]?key|passw(or)?d|token|secret[_-]?key)[[:space:]]*=[[:space:]]*["'"'"']?[A-Za-z0-9+/_-]{6,}'

if [ "$status" -ne 0 ]; then
  cat <<'EOF'

Значения, зависящие от хоста, живут в deploy/host.env (личные — в deploy/host.env.local,
он в .gitignore). Если срабатывание ложное и совпадение случайно — не глушите проверку
целиком: уточните паттерн и объясните почему в комментарии к нему.
EOF
fi
exit "$status"
