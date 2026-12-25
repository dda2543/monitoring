#!/usr/bin/env bash
# Проверка, что в репозитории нет привязки к конкретному железу и личных значений.
# Смысл: репозиторий публичный и переживает замену оборудования, поэтому литералы
# конкретного хоста в нём — баг. Запускать перед каждым push.
#
#   bash scripts/check-portable.sh
set -uo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
status=0

# Что сканируем: только то, что физически может уехать наружу, — отслеженные файлы и
# новые неотслеженные, но НЕ из .gitignore. Сканировать всё дерево рекурсивно было
# ошибкой: на боевом хосте там лежат `config/vm/targets/*.json` с адресами устройств и
# `.env` с адресами привязки (оба в `.gitignore` намеренно), и проверка каждый раз
# ловила их — то есть шумела ровно там, где ничего не публикуется, а шум, который
# приходится каждый раз отменять глазами, глушит настоящую утечку. Проверено 2026-12-25:
# на хосте проверка ругалась на собственные цели SNMP и на `.env`.
#
# Вне git-репозитория (проверка сама по себе, дерево без истории) — как раньше, рекурсивно.
SCAN_RECURSIVE=0
mapfile -t SCAN < <(git ls-files --cached --others --exclude-standard 2>/dev/null)
if [ "${#SCAN[@]}" -eq 0 ]; then
  SCAN_RECURSIVE=1
  SCAN=(.)
fi

check() {
  local title="$1" pattern="$2"; shift 2
  local -a globs=(check-portable.sh "$@")
  local -a files=()
  local f b g skip
  for f in "${SCAN[@]}"; do
    if [ "$SCAN_RECURSIVE" -eq 1 ]; then files=(.); break; fi
    b="${f##*/}"
    skip=0
    for g in "${globs[@]}"; do
      # --exclude у grep работал по имени файла, сохраняем то же семантику
      [[ "$b" == $g ]] && { skip=1; break; }
    done
    [ "$skip" -eq 0 ] && files+=("$f")
  done
  local hits=""
  [ "${#files[@]}" -gt 0 ] || { printf 'чисто  — %s\n' "$title"; return; }
  if [ "$SCAN_RECURSIVE" -eq 1 ]; then
    hits="$(grep -rniE "$pattern" . --exclude-dir=.git --exclude-dir=node_modules \
              --exclude-dir=data --exclude-dir=images --exclude='check-portable.sh' \
              "${globs[@]/#/--exclude=}" 2>/dev/null)"
  else
    # -I: бинарные (если однажды приедут) не печатать
    hits="$(grep -IniE "$pattern" "${files[@]}" 2>/dev/null)"
  fi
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
# Адрес конкретной машины (а не подсети) из нашей сети: адрес хоста в LAN в комментарии или
# пример цели в документации — тот же класс, что hostname и имя диска (§5). Форма /NN,
# кроме /32, не трогается: «10.88.0.0/16» в комментарии про сеть podman описывает чужое
# значение по умолчанию, а не нашу сеть, а /32 — это как раз «вот этот конкретный узел».
check "адрес хоста или устройства литералом" \
  '(^|[^0-9])10\.[0-9]+\.[0-9]+\.[0-9]+(([^0-9/]|$)|/32([^0-9]|$))' 'host.env'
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
