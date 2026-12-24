#!/usr/bin/env bash
# Аудит: все ли ключи [Container] из deploy/podman/*.container известны quadlet этого podman.
#
# Зачем: при неизвестном ключе генератор quadlet пишет только ПЕРВУЮ найденную ошибку
# (порядок ключей случайный) и пропускает файл целиком — юнит не появляется, а
# install.sh получает невнятное «Unit not found». Один ключ = один probe-файл, поэтому
# за один прогон видно ВСЕ неподдерживаемые ключи сразу, а не по одному за цикл
# pull/install.
#
# Реальный ~/.config/containers/systemd не трогается: генератор запускается с
# изолированным XDG_CONFIG_HOME и временным каталогом вывода.
#
# Запуск на хосте: bash scripts/check-quadlet-keys.sh
# Код возврата: 0 — все ключи известны; 1 — есть неподдерживаемые; 2 — сам аудит не состоялся.
set -uo pipefail   # без -e: генератор штатно возвращает 1, если ключ неизвестен

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
GEN="${QUADLET_GENERATOR:-/usr/lib/systemd/user-generators/podman-user-generator}"
[ -x "$GEN" ] || {
  printf 'ОШИБКА: нет генератора quadlet: %s\n' "$GEN" >&2
  printf 'Найдите его (ls /usr/lib/systemd/user-generators/) и передайте: QUADLET_GENERATOR=/путь bash %s\n' "$0" >&2
  exit 2
}

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/containers/systemd" "$tmp/out"

# Уникальные ключи секции [Container] из наших манифестов: неизвестный ключ — ошибка,
# из-за которой генератор пропускает манифест целиком.
mapfile -t keys < <(awk '
  /^\[Container\]/          { f = 1; next }
  /^\[/                     { f = 0 }
  f && /^[A-Za-z][A-Za-z0-9]*=/ { sub(/=.*/, ""); print }
' "$REPO_DIR"/deploy/podman/*.container | sort -u)
[ "${#keys[@]}" -gt 0 ] || {
  echo "ОШИБКА: не нашёл ключей [Container] в $REPO_DIR/deploy/podman/*.container" >&2
  exit 2
}

# Ключи, которых в манифестах нет намеренно: лимиты и capabilities подаются через
# PodmanArgs (--cap-drop=ALL --memory=… --memory-swap=0 --pids-limit=…), потому что
# quadlet 5.4.2 не знал этих ключей [Container] и молча пропускал манифест. Хост с тех
# пор на другой версии, и вопрос «можно ли уже ключом» решает не этот скрипт, а генератор
# на хосте — поэтому спрашиваем его прямо. Это справка: на код возврата раздел не влияет,
# переход на нативные ключи — решение владельца, а не правка линта.
EXTRA_KEYS=(CapDrop MemoryLimit MemorySwapLimit PidsLimit)

# Один probe-файл на ключ: значение-заглушка допустимо — нас интересует только судьба
# имени ключа («unsupported key» — это про имя, к значению генератор до него не доходил).
for k in "${keys[@]}" "${EXTRA_KEYS[@]}"; do
  printf '[Container]\nImage=docker.io/library/busybox:latest\n%s=dummy\n' "$k" \
    > "$tmp/containers/systemd/probe-${k}.container"
done

err="$(XDG_CONFIG_HOME="$tmp" "$GEN" "$tmp/out" 2>&1 || true)"

# Sanity: генератор обязан был увидеть probe-файлы (сгенерировать юнит либо пожаловаться
# на имя/значение). Если не увидел — XDG_CONFIG_HOME не подхвачен и тест бессмысленен.
if ! ls "$tmp"/out/probe-*.service >/dev/null 2>&1 && ! printf '%s\n' "$err" | grep -q 'probe-'; then
  printf 'ОШИБКА: генератор не увидел probe-файлы — XDG_CONFIG_HOME=%s он не подхватил.\n' "$tmp" >&2
  printf 'Вывод генератора:\n%s\n' "$err" >&2
  exit 2
fi

bad=0
for k in "${keys[@]}"; do
  if printf '%s\n' "$err" | grep -q "unsupported key '$k'.*probe-${k}\.container"; then
    printf 'НЕ поддерживается: %s\n' "$k"
    bad=$((bad + 1))
  else
    printf 'ok: %s\n' "$k"
  fi
done

printf '\nСправочно — ключи, которые мы подаём через PodmanArgs, а не ключами [Container]:\n'
for k in "${EXTRA_KEYS[@]}"; do
  if printf '%s\n' "$err" | grep -q "unsupported key '$k'.*probe-${k}\.container"; then
    printf '  %s — по-прежнему неизвестен: PodmanArgs остаётся единственным способом\n' "$k"
  else
    printf '  %s — ИЗВЕСТЕН этому quadlet: его можно выражать ключом, обоснование PodmanArgs устарело\n' "$k"
  fi
done

if [ "$bad" -gt 0 ]; then
  printf '\nИтог: %s ключ(ей) этому quadlet неизвестен — в манифестах их нужно выражать\n' "$bad" >&2
  printf 'через PodmanArgs (как --cap-drop=ALL) или убрать, и повторить аудит.\n' >&2
  exit 1
fi
printf '\nИтог: все %s ключей [Container] из манифестов известны этому quadlet.\n' "${#keys[@]}"
