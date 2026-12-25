#!/usr/bin/env bash
# Установка стенда мониторинга в rootless podman (Quadlet + systemd --user).
#
# Идемпотентна: повторный запуск не трогает данные и не пересоздаёт существующие секреты.
# Запускать от обычного пользователя, НЕ от root.
#
# Значения, зависящие от хоста, берутся из deploy/host.env (и, если есть, host.env.local) —
# в манифестах их значений нет.
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
QUADLET_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/containers/systemd"
IMAGES_FILE="$REPO_DIR/deploy/podman/images.txt"
HOST_ENV="$REPO_DIR/deploy/host.env"
HOST_ENV_LOCAL="$REPO_DIR/deploy/host.env.local"
UNITS=(victoria-metrics victoria-logs grafana blackbox-exporter snmp-exporter)

log() { printf '%s\n' "$*"; }
warn() { printf 'ПРЕДУПРЕЖДЕНИЕ: %s\n' "$*" >&2; }
die() { printf 'ОШИБКА: %s\n' "$*" >&2; exit 1; }

# --- предпроверки -------------------------------------------------------
command -v podman    >/dev/null 2>&1 || die "podman не установлен"
command -v systemctl >/dev/null 2>&1 || die "нужен systemd (юниты запускаются через --user)"
command -v node      >/dev/null 2>&1 || die "нужен node — на нём валидация и smoke-тесты"
[ "$(id -u)" -ne 0 ] || die "не запускайте от root: всё рассчитано на rootless"
podman info >/dev/null 2>&1 || die "podman не отвечает (rootless требует newuidmap/newgidmap и user namespaces)"
[ -n "${XDG_RUNTIME_DIR:-}" ] || die "нет XDG_RUNTIME_DIR: нужен вход через systemd-сессию (не raw su)"

[ "$(stat -fc %T /sys/fs/cgroup 2>/dev/null)" = "cgroup2fs" ] || die "нужен cgroup v2"

# Без контроллера memory поданы быть не могут: лимиты из манифестов
# (--memory/--memory-swap в PodmanArgs) в этом случае podman не примет. Часто встречается
# на Raspberry Pi OS, где memory-контроллер выключён параметром ядра по умолчанию.
if ! grep -qw memory /sys/fs/cgroup/cgroup.controllers 2>/dev/null; then
  warn "в cgroup нет контроллера memory — лимиты памяти применены не будут"
  die "лимиты памяти заданы в deploy/host.env, но контроллер memory отключён ($(tr ' ' '\n' < /proc/cmdline | grep '^cgroup_disable=' || echo 'причина не в cmdline')). Включите его (уберите cgroup_disable=memory из параметров загрузки и перезагрузитесь) — иначе контейнеры останутся без ограничения памяти."
fi

PODMAN_VER="$(podman info --format '{{.Version.Version}}' 2>/dev/null || echo 0.0)"
[ "$(printf '%s\n4.4\n' "$PODMAN_VER" | sort -V | head -1)" = "4.4" ] ||
  die "podman $PODMAN_VER слишком старый: Quadlet требует >= 4.4"

log "хост: $(uname -s) $(uname -m), podman $PODMAN_VER"

# Ревизия checkout'а на хосте. Устаревший checkout выглядит как сломанный скрипт: прогон
# 2026-12-25 дал «Cannot find module scripts/snmp-config.mjs» на хосте, который стоял на
# коммит до появления этого скрипта, — по этой строке это видно сразу, до разбора.
if command -v git >/dev/null 2>&1 && git -C "$REPO_DIR" rev-parse --short HEAD >/dev/null 2>&1; then
  REV="$(git -C "$REPO_DIR" rev-parse --short HEAD)"
  [ -z "$(git -C "$REPO_DIR" status --porcelain)" ] || REV="$REV, есть незакоммиченные правки"
  log "репозиторий: $REV"
fi

node "$REPO_DIR/scripts/validate.mjs" || die "валидация манифестов не прошла — сначала исправьте ошибки"

# --- конфигурация хоста -------------------------------------------------
[ -f "$HOST_ENV" ] || die "нет $HOST_ENV"
set -a
# shellcheck disable=SC1090
. "$HOST_ENV"
if [ -f "$HOST_ENV_LOCAL" ]; then . "$HOST_ENV_LOCAL"; fi
set +a

to_mb() { case "$1" in
  *g) echo $(( ${1%g} * 1024 )) ;;
  *m) echo "${1%m}" ;;
  *)  echo 0 ;;
esac; }
NEED_MB=$(( $(to_mb "$VM_MEMORY_LIMIT") + $(to_mb "$VLOGS_MEMORY_LIMIT") +
             $(to_mb "$GRAFANA_MEMORY_LIMIT") + $(to_mb "$BLACKBOX_MEMORY_LIMIT") +
             $(to_mb "${SNMP_EXPORTER_MEMORY_LIMIT:-0}") ))
AVAIL_MB=$(awk '/MemTotal/ {printf "%d", $2/1024}' /proc/meminfo)
[ "$NEED_MB" -le "$AVAIL_MB" ] ||
  die "лимиты памяти в host.env ($NEED_MB MB) не помещаются в RAM хоста ($AVAIL_MB MB) — уменьшите их в deploy/host.env"
log "память: лимиты стенда ${NEED_MB} MB из ${AVAIL_MB} MB доступных"

# --- образы -------------------------------------------------------------
# Сверяем пин, а не только тег. Решает при запуске именно пин: в `Image=` он стоит как
# `repo:tag@digest`, и podman разрешает такую ссылку по digest'у, так что inspect по тегу
# может показать одну архитектуру, а `run` взять другую (проверено 2026-12-20 при переезде:
# inspect по тегу дал amd64 про образ, который run запустил как arm64).
#
# Проверка по пину реальна, а не «на видимость» — замер на хосте 2026-12-24 (podman 5.7.0,
# все четыре образа): после штатной доставки ссылка `repo@digest` в хранилище есть, inspect
# по тегу и по пину даёт один и тот же Id, а испорченный digest отвергается, то есть
# `podman image exists repo@digest` строгий и не резолвит digest-форму по имени репозитория.
# Оговорка одна: `podman load` из tar (офлайн-поставка) digest-ссылку может не дать — тогда
# пин сверить нечем, и это предупреждение, а не отказ.
log "Проверка образов (сверяем пин repo@digest из images.txt)..."
ARCH_WANT="$(uname -m)"; case "$ARCH_WANT" in x86_64) ARCH_WANT=amd64 ;; aarch64) ARCH_WANT=arm64 ;; esac
while read -r img digest; do
  [ -n "$img" ] || continue
  # Строка без второй колонки: digest мог быть приписан прямо к имени через «@».
  if [ -z "$digest" ] && [ "${img#*@}" != "$img" ]; then digest="${img#*@}"; img="${img%@*}"; fi
  podman image exists "$img" 2>/dev/null || die "нет образа $img — выполните scripts/pull-images.sh или scripts/pull-images.sh --offline"
  # Тег отделяем только если «:» стоит правее последнего «/»: левее — это порт реестра.
  repo="$img"; case "${img##*/}" in *:*) repo="${img%:*}" ;; esac

  pin_ref="${repo}@${digest}"
  pin_checked=1
  if [ -z "$digest" ]; then
    pin_checked=0; warn "для $img в images.txt нет digest'а — пин не сверен"
  elif ! podman image exists "$pin_ref" 2>/dev/null; then
    pin_checked=0
    warn "образа по пину $pin_ref в хранилище нет — пин не сверен (так ведёт себя офлайн-load); при старте юнита podman потянет digest из реестра, а без сети юнит не поднимется"
  fi

  # Архитектуру сверяем под пин, если он нашёлся: под тегом это только подсказка, потому что
  # запуск всё равно идёт по digest'у.
  ref="$img"; [ "$pin_checked" = 1 ] && ref="$pin_ref"
  img_arch="$(podman image inspect --format '{{.Architecture}}' "$ref" 2>/dev/null | head -1)"
  if [ "$img_arch" != "$ARCH_WANT" ]; then
    if [ -z "$img_arch" ] || [ "$img_arch" = "unknown" ]; then
      warn "архитектуру образа $ref определить не удалось (хост — $ARCH_WANT)"
    elif [ "$pin_checked" = 1 ]; then
      die "образ под пином $pin_ref — архитектуры $img_arch, а хост — $ARCH_WANT: на старте юнита будет «Exec format error» (авария 2026-12-20). Обновите digest в images.txt и в Image= манифестов: scripts/pull-images.sh"
    else
      warn "образ $img имеет архитектуру $img_arch, а хост — $ARCH_WANT"
    fi
  fi

  if [ "$pin_checked" = 1 ]; then
    id_pin="$(podman image inspect --format '{{.Id}}' "$pin_ref" 2>/dev/null | head -1)"
    id_tag="$(podman image inspect --format '{{.Id}}' "$img" 2>/dev/null | head -1)"
    if [ -n "$id_pin" ] && [ "$id_pin" != "$id_tag" ]; then
      warn "images.txt устарел: под тегом $img образ ${id_tag:0:19}…, а под пином ${id_pin:0:19}…; запустится образ по пину"
    fi
    log "  есть: $img @ ${digest:0:19}… ($img_arch)"
  else
    log "  есть: $img ($img_arch, пин не сверен)"
  fi
done < <(grep -vE '^[[:space:]]*(#|$)' "$IMAGES_FILE")

# --- проверка конфига blackbox -------------------------------------------
# blackbox читает blackbox.yml строгим YAML: опечатка в имени ключа для него фатальна —
# контейнер выходит с кодом 1, юнит краш-циклит, а журнал пользовательского systemd
# читается не всегда. --config.check («validate the config file and then exit») подтверждён
# в v0.30.0 выводом --help на хосте 2026-12-11. Сеть --network=none — проба ни с чем
# не конфликтует, даже когда сервис уже работает.
BB_IMAGE="$(grep -m1 '^Image=' "$REPO_DIR/deploy/podman/blackbox-exporter.container" | cut -d= -f2-)"
if [ -n "$BB_IMAGE" ]; then
  if bb_out="$(podman run --rm --network=none \
      -v "$REPO_DIR/config/blackbox/blackbox.yml:/etc/blackbox/blackbox.yml:ro" \
      "$BB_IMAGE" --config.check --config.file=/etc/blackbox/blackbox.yml 2>&1)"; then
    log "blackbox: конфиг принят (--config.check)"
  elif printf '%s' "$bb_out" | grep -qi 'unknown long flag'; then
    warn "этот образ blackbox не знает --config.check — проверку конфига пропускаем"
  else
    die "blackbox отверг config/blackbox/blackbox.yml: $(printf '%s\n' "$bb_out" | tail -n 3)"
  fi
fi

# --- секреты ------------------------------------------------------------
# Существующие не перетираем: перетирание secret_key разлогинивает Grafana,
# а перетирание пароля молча ломает доступ.
ensure_secret() {
  local name="$1" value=""
  if podman secret ls --format '{{.Name}}' 2>/dev/null | grep -qx "$name"; then
    log "секрет $name уже существует — не трогаем"
    return
  fi
  case "$name" in
    grafana_admin_password)
      value="${GRAFANA_ADMIN_PASSWORD:-}"
      if [ -z "$value" ]; then
        read -rs -p "Пароль администратора Grafana: " value; printf '\n'
      fi ;;
    grafana_secret_key)
      value="$(node -e 'console.log(require("crypto").randomBytes(32).toString("base64url"))')" ;;
  esac
  [ -n "$value" ] || die "не задан $name: передайте GRAFANA_ADMIN_PASSWORD или запустите из терминала"
  printf '%s' "$value" | podman secret create "$name" -
  value=""
  log "секрет $name создан"
}
ensure_secret grafana_secret_key
ensure_secret grafana_admin_password

# --- секрет SNMP-коллектора ---------------------------------------------
# В отличие от grafana_* этот нельзя сгенерировать молча: community обязана совпадать с
# той, что настроена на устройстве, а знать её должен человек. Поэтому install.sh только
# проверяет наличие — значения не печатает и не создаёт.
#
# И НЕ умирает здесь (замер 2026-12-24: умер — и унёс с собой весь стенд). Проверка
# стояла до рендера и старта, поэтому отсутствующий секрет коллектора оставлял хост без
# метрик вообще, да ещё с рассинхроном: свежая scrape.yml уже висит в контейнере VM
# через bind-mount, а юнит отрендерен старый. Отсутствие одного секрета — это «нет одного
# контейнера», а не «нет мониторинга»: помечаем, стартуем остальное, коллектор поднимем
# отдельно, когда секрет появится.
SNMP_READY=1
if ! podman secret ls --format '{{.Name}}' 2>/dev/null | grep -qx snmp_config; then
  SNMP_READY=0
fi

# --- размещение данных --------------------------------------------------
# Два режима: named volumes (по умолчанию) или каталог из MONITORING_DATA_DIR.
# Второй нужен, когда корень хоста на флеш-носителе: тогда каталог указывают на внешний
# диск, и износ носителя от записи метрик уходит с SD-карты.
DATA_MODE="named volumes"
mount_device_of() { stat -c %d "$1" 2>/dev/null || echo none; }
ROOT_DEV="$(mount_device_of /)"

ensure_volume() {
  local name="$1" uid="$2" mp
  podman volume inspect "$name" >/dev/null 2>&1 || podman volume create "$name" >/dev/null
  mp="$(podman volume inspect --format '{{.Mountpoint}}' "$name")"
  podman unshare chown "$uid:$uid" "$mp"
}

if [ -n "${MONITORING_DATA_DIR:-}" ]; then
  DATA_MODE="каталог $MONITORING_DATA_DIR"
  mkdir -p "$MONITORING_DATA_DIR"/{vm,vlogs,grafana} || die "не удалось создать $MONITORING_DATA_DIR"
  [ "$(mount_device_of "$MONITORING_DATA_DIR")" != "$ROOT_DEV" ] ||
    warn "каталог данных на том же разделе, что и /; для флеш-носителя в корне это износ — см. README"
  podman unshare chown 65534:65534 "$MONITORING_DATA_DIR/vm" "$MONITORING_DATA_DIR/vlogs"
  podman unshare chown 472:472 "$MONITORING_DATA_DIR/grafana"
  log "данные: $DATA_MODE"
else
  ensure_volume vm-data 65534
  ensure_volume vlogs-data 65534
  ensure_volume grafana-data 472
  GRAPH_ROOT="$(podman info --format '{{.Store.GraphRoot}}' 2>/dev/null || echo)"
  if [ -n "$GRAPH_ROOT" ] && [ "$(mount_device_of "$GRAPH_ROOT")" = "$ROOT_DEV" ]; then
    warn "хранилище podman ($GRAPH_ROOT) на том же разделе, что и /. Если корень на SD/eMMC —"
    warn "метрики и логи пишутся на флеш-носитель. Выход: MONITORING_DATA_DIR в host.env"
    warn "или перенос хранилища podman (см. README, «Износ носителя»)."
  fi
  log "данные: $DATA_MODE"
fi

# --- установка Quadlet ---------------------------------------------------
# Подстановка плейсхолдеров живёт в render.sh — он же проверяет, что не осталось ничего
# неподставленного.
mkdir -p "$QUADLET_DIR"
bash "$REPO_DIR/scripts/render.sh" "$QUADLET_DIR" || die "рендер манифестов не удался"
log "манифесты установлены в $QUADLET_DIR (данные: $DATA_MODE)"

systemctl --user daemon-reload

# Сгенерировались ли юниты? Если генератор quadlet отверг манифест (например, ключ,
# которого не знает версия quadlet на хосте — аудит: scripts/check-quadlet-keys.sh),
# сервисов просто не существует, и «Failed to start: Unit not found» от start —
# запутанная формулировка. Проверяем до start и печатаем настоящую причину.
missing=()
for u in "${UNITS[@]}"; do
  systemctl --user show -p LoadState "${u}.service" 2>/dev/null | grep -q '^LoadState=loaded' ||
    missing+=("${u}.service")
done
if [ "${#missing[@]}" -gt 0 ]; then
  warn "systemd не видит юниты: ${missing[*]} — похоже, генератор quadlet отверг манифесты"
  warn "истинная причина — в журнале пользовательского systemd (последние строки):"
  journalctl --user -b --no-pager 2>/dev/null | grep -i quadlet | tail -n 8 >&2 ||
    warn "в журнале quadlet-строк нет — вручную: journalctl --user -b | grep -i quadlet"
  die "юниты не сгенерированы; аудит ключей: bash scripts/check-quadlet-keys.sh"
fi

# Что запускаем: всё, кроме коллектора без секрета. Не запускаем — и не включаем в
# автозапуск: включённый юнит без секрета на следующем старте хоста устроит краш-цикл
# (у нас явный --config.file, контейнер не поднимется), а «включится потом» — это ровно то,
# что делает человек после `podman secret create`.
START=()
for u in "${UNITS[@]}"; do
  if [ "$u" = snmp-exporter ] && [ "$SNMP_READY" = 0 ]; then continue; fi
  START+=("$u")
done
if [ "${#START[@]}" -ne "${#UNITS[@]}" ]; then
  warn "секрета snmp_config нет — snmp-exporter НЕ запущен и НЕ включён в автозапуск; остальной стенд поднят"
  warn "поднять его: собрать конфиг (README, «Метрики устройств по SNMP»), podman secret create snmp_config <файл>,"
  warn "затем systemctl --user start snmp-exporter.service && systemctl --user enable snmp-exporter.service"
else
  log "секрет snmp_config существует (содержимое не проверяем и не печатаем)"
fi

systemctl --user start "${START[@]}"
systemctl --user enable "${START[@]}" >/dev/null 2>&1 || true

# «Готово» должно означать «контейнеры работают», а не «start-заказ поставлен в очередь».
# Прогон 2026-12-25: install.sh напечатал «Готово», а victoria-metrics и snmp-exporter не
# существовали как контейнеры вообще — заказ systemd выполнил, контейнер умер сразу после
# старта, а Restart=always пересоздаёт его по кругу. set -e тут помочь не мог: start не
# завершился с ошибкой. Правду показал только smoke.mjs, и то по косвенному признаку.
# Ждём, а не спим одной цифрой: первый старт Grafana на медленном носителе бывает долгим.
deadline=$((SECONDS + 90))
while :; do
  bad=()
  for u in "${START[@]}"; do
    st="$(systemctl --user is-active "${u}.service" 2>&1 || true)"
    [ "$st" = "active" ] || bad+=("${u} (${st})")
  done
  [ "${#bad[@]}" -eq 0 ] && break
  [ "$SECONDS" -lt "$deadline" ] || break
  sleep 3
done
if [ "${#bad[@]}" -gt 0 ]; then
  warn "не в состоянии active: ${bad[*]} — последние строки журнала по каждому:"
  for u in "${START[@]}"; do
    st="$(systemctl --user is-active "${u}.service" 2>&1 || true)"
    [ "$st" = "active" ] && continue
    printf '  %s.service — %s\n' "$u" "$st" >&2
    # || true: нет журнала (нет systemd-сессии с journald) — не повод терять остальной вывод.
    journalctl --user -u "${u}.service" --no-pager -n 6 2>/dev/null | sed 's/^/    /' >&2 || true
  done
  die "стенд поднялся не полностью — причина в журнале выше, подробно: bash scripts/status.sh"
fi
log "юниты active: ${START[*]}"

log ""
BIND="${GRAFANA_BIND_ADDR:-127.0.0.1}"
log "Готово. Наружу опубликованы:"
log "  Grafana (дашборд): $BIND:$GRAFANA_HOST_PORT"
if [ "$BIND" = "127.0.0.1" ]; then
  log "    доступ только туннелем: ssh -L $GRAFANA_HOST_PORT:127.0.0.1:$GRAFANA_HOST_PORT $(id -un)@<хост>"
else
  log "    из локальной сети: http://<DNS-имя-сервера>:$GRAFANA_HOST_PORT"
fi
if [ -n "${VM_WRITE_ADDR:-}" ]; then
  log "  VictoriaMetrics (приём /api/v1/write): ${VM_WRITE_ADDR}:${VM_WRITE_PORT} — без аутентификации, см. README «Приём метрик»"
else
  log "  VictoriaMetrics: порт приёма не опубликован (VM_WRITE_ADDR пуст)"
fi
if [ -n "${VLOGS_QUERY_ADDR:-}" ]; then
  log "  VictoriaLogs (запрос логов, select/…): ${VLOGS_QUERY_ADDR}:${VLOGS_QUERY_PORT} — без аутентификации, см. README «Запрос логов»"
else
  log "  VictoriaLogs: порт запросов не опубликован (VLOGS_QUERY_ADDR пуст)"
fi
log "  проверка:   bash scripts/status.sh && node scripts/smoke.mjs"
log "  логи:       journalctl --user -u grafana.service -f"
log "  пережить logout: loginctl enable-linger $(id -un)"
