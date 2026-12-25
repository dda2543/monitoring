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
CONTAINERS=(victoria-metrics victorialogs grafana blackbox snmp-exporter)
# Имена юнитов — по ИМЕНАМ ФАЙЛОВ манифестов, а не по ContainerName=:
# victoria-logs.container → victoria-logs.service, хотя контейнер внутри — victorialogs.
# Раньше здесь стоял неопределённый UNITS, и цикл по нему в bash 5.2 не падал под set -u,
# а молча не выполнялся — раздел «systemd --user» пустовал (замечено 2026-12-24).
UNITS=()
for f in "$REPO_DIR"/deploy/podman/*.container; do
  UNITS+=("$(basename "$f" .container)")
done

echo "=== systemd --user ==="
if [ "${#UNITS[@]}" -eq 0 ]; then
  echo "  манифесты не найдены в $REPO_DIR/deploy/podman — из чего брать имена юнитов?"
fi
for u in "${UNITS[@]}"; do
  printf '  %-24s %s\n' "$u.service" "$(systemctl --user is-active "$u.service" 2>&1)"
done

echo "=== контейнеры в сети monitoring ==="
# {{.Size}} не используем: podman требует к нему --size и печатает ERRO без него.
podman ps --filter network=monitoring \
  --format '  {{.Names}}\t{{.Status}}' 2>&1

echo "=== сети контейнеров (фактически подключённые) ==="
# Ожидание: у blackbox — monitoring и probe-egress (внешние пробы), у snmp-exporter —
# monitoring и lan-access (SNMP-устройства), у остальных — только monitoring. Одна сеть
# у blackbox или у коллектора = вторая сеть не применилась (устаревший рендер юнита):
# install.sh делает start, а не restart, и правку манифеста видно только после restart.
for c in "${CONTAINERS[@]}"; do
  nets="$(podman inspect "$c" --format '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' 2>/dev/null)"
  printf '  %-18s %s\n' "$c" "${nets:-(контейнер не найден)}"
done

echo "=== опубликованные порты (Grafana, приём метрик VM, запрос логов и syslog VL; адреса — из host.env) ==="
# {{.Ports}} показывает и EXPOSE образа («8428/tcp» без стрелки) — это не публикация.
# Фактическая привязка к хосту узнаётся по «->». Снимок один: им же печатаем факт, им же
# сравниваем с установленными юнитами ниже — иначе две разные выборки podman могли бы
# разойтись между собой, и «ВНИМАНИЕ» стало бы про выборку, а не про контейнер.
have_ps=0
if published="$(podman ps --filter network=monitoring --format '{{.Names}} {{.Ports}}' 2>&1)"; then
  have_ps=1
fi
printf '%s\n' "$published" | grep -- '->' || echo "  (наружу не опубликовано ничего)"

# Юнит новее контейнера: рендер уже содержит PublishPort, а запущенный контейнер — нет
# (`install.sh` делает start, а не restart, новый порт появляется только после рестарта
# юнита). Раздел «расхождение репозитория и установленных юнитов» этого не видит — там
# репозиторий с рендером совпадает, а разошёлся рендер с фактом. Замечено 2026-12-24
# на порту VL: статус молчал, а 9428 был не опубликован.
if [ "$have_ps" -eq 1 ]; then
  for unit_file in "$QUADLET_DIR"/*.container; do
    [ -f "$unit_file" ] || continue
    cname="$(sed -n 's/^ContainerName=//p' "$unit_file" | head -n 1)"
    [ -n "$cname" ] || continue
    for pub in $(grep '^PublishPort=' "$unit_file" | sed 's/^PublishPort=//'); do
      cport="${pub##*:}"; cport="${cport%%/*}"
      if ! printf '%s\n' "$published" | grep -q "^${cname} .*->${cport}/"; then
        echo "  ВНИМАНИЕ ${cname}: установленный юнит публикует :${cport}, запущенный контейнер — нет."
        echo "           лечение: systemctl --user restart $(basename "$unit_file" .container).service"
      fi
    done
  done
fi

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

echo "=== метрики хоста стенда (приходят push'ем, в scrape.yml их нет) ==="
# Отдельный раздел, потому что у этих метрик другой путь: node_exporter и vmagent стоят на
# самом хосте (проект host-metrics, роль monitoring-host) и сами пишут в VM. Значит «цели
# нет в scrape.yml» — не поломка, а норма, а «серий нет в базе» означает либо не поставленную
# роль, либо вставший vmagent. Спрашиваем VM изнутри сети стенда: маршрута с хоста на VM нет,
# и в образе VM нет шелла — тот же приём, что у smoke.mjs и metrics-inventory.mjs.
if podman ps --format '{{.Names}}' 2>/dev/null | grep -qx grafana; then
  up="$(podman exec grafana wget -q -O - --timeout 10 \
    'http://victoria-metrics:8428/api/v1/query?query=up%7Brole%3D%22monitoring-host%22%7D' 2>&1)"
  case "$up" in
    *'"value"'*) printf '  up{role="monitoring-host"} есть — экспортёр хоста отвечает\n';;
    *) printf '  up{role="monitoring-host"} НЕТ — роль monitoring-host не поставлена или vmagent лежит.\n'
       printf '       проверить: bash <host-metrics>/scripts/check.sh --role monitoring-host\n';;
  esac
  # Число серий — второй, независимый признак: up есть и когда экспортёр отдаёт одну метрику,
  # а дашборд json/stand/host.json строится на всём наборе коллекторов.
  n="$(podman exec grafana wget -q -O - --timeout 10 \
    'http://victoria-metrics:8428/api/v1/query?query=count%28%7Brole%3D%22monitoring-host%22%7D%29' 2>&1 \
    | sed -n 's/.*"value":\[[^,]*,\("[0-9.]*\)"\].*/\1/p')"
  printf '  серий хоста в базе: %s\n' "${n:-0}"
else
  echo "  (grafana не запущена — спросить нечем)"
fi

echo "=== примонтированные файлы новее контейнера ==="
# Раздел про то, чего раздел ниже не видит: репозиторий с рендером совпадает, а контейнер
# всё равно старый. Конфиг, примонтированный ОТДЕЛЬНЫМ ФАЙЛОМ (scrape.yml, blackbox.yml),
# git pull не перезаписывает, а заменяет — новый inode, а bind-mount продолжает показывать
# старый. Hot-reload тут не помощник: VM честно перечитывает старое содержимое
# (configCheckInterval=60s), и job из нового scrape.yml не появляется вовсе. Лечится
# рестартом юнита — он пересоздаёт контейнер; `podman restart` не пересоздаёт и не лечит.
# Замечено 2026-12-25: приехавший git pull'ом job не было в VM до рестарта её юнита.
stale=0
for unit_file in "$QUADLET_DIR"/*.container; do
  [ -f "$unit_file" ] || continue
  cname="$(sed -n 's/^ContainerName=//p' "$unit_file" | head -n 1)"
  [ -n "$cname" ] || continue
  # .Created — момент СОЗДАНИЯ контейнера: именно тогда разрешились его монтирования.
  created="$(podman inspect "$cname" --format '{{.Created}}' 2>/dev/null)"
  [ -n "$created" ] || continue
  created_s="$(date -d "$created" +%s 2>/dev/null)" || continue
  while IFS= read -r src; do
    # named volume (vm-data), каталог (config/vm/targets) и tmpfs сюда не попадают:
    # у каталога новый файл внутри виден сразу, он не «заменяется» при pull.
    [ -f "$src" ] || continue
    mtime="$(stat -c %Y "$src" 2>/dev/null)" || continue
    if [ "$mtime" -gt "$created_s" ]; then
      printf '  ВНИМАНИЕ %s: %s изменён позже, чем создан контейнер\n' "$cname" "$src"
      printf '           лечение: systemctl --user restart %s.service (не podman restart)\n' \
        "$(basename "$unit_file" .container)"
      stale=1
    fi
  done < <(sed -n 's/^Volume=\([^:]*\):.*/\1/p' "$unit_file")
done
[ "$stale" -eq 0 ] && echo "  (все примонтированные файлы старше контейнеров, которые их читают)"

echo "=== провижининг Grafana: что перечиткой не берётся ==="
# Отдельный случай, не похожий на раздел выше. У Grafana смонтирован КАТАЛОГ
# provisioning, и новый дашборд внутри уже зарегистрированного пути провайдер и правда
# подхватывает сам (updateIntervalSeconds=60). Но сам список провайдеров, datasource'ы и
# правила алертов Grafana читает ОДИН РАЗ при старте контейнера: правка dashboards.yml
# (новая папка-провайдер) или datasources/*.yml без рестарта юнита не применяется
# никогда — «подождём минуту» здесь не работает в принципе.
# Проверить и именованные файлы: .yml — это конфиг провижининга, .json — дашборды, они
# применяются на ходу и ругани не стоят.
prov_stale=0
gcreated="$(podman inspect grafana --format '{{.Created}}' 2>/dev/null)"
gcreated_s="$(date -d "$gcreated" +%s 2>/dev/null || echo 0)"
if [ "$gcreated_s" -gt 0 ]; then
  while IFS= read -r pf; do
    pm="$(stat -c %Y "$pf" 2>/dev/null)" || continue
    if [ "$pm" -gt "$gcreated_s" ]; then
      printf '  ВНИМАНИЕ grafana: %s изменён позже, чем создан контейнер\n' "${pf#"$REPO_DIR"/}"
      printf '           лечение: systemctl --user restart grafana.service (провижининг читается при старте)\n'
      prov_stale=1
    fi
  done < <(find "$REPO_DIR/config/grafana/provisioning" -name '*.yml' -type f 2>/dev/null | sort)
else
  echo "  (контейнер grafana не виден — сравнение пропущено)"
fi
[ "$prov_stale" -eq 0 ] && [ "$gcreated_s" -gt 0 ] \
  && echo "  (конфиги провижининга старше контейнера grafana)"

echo "=== расхождение репозитория и установленных юнитов ==="
# Юниты в $QUADLET_DIR — рендер из deploy/podman. Если после git pull их не пересобирали,
# контейнеры работают со старыми сетями, лимитами и ретеншеном, оставаясь active:
# systemd не знает, что в репозитории что-то изменилось.
tmp="$(mktemp -d)"
# «Суть» манифеста — строки без комментариев и пустых строк. Различие только в комментариях
# (так было с lan-access.network после 38dbd43: правка убирала адрес хоста из текста
# объяснения, а не из [Network]) юнит не меняет, и рестартить из-за него контейнер или
# пересоздавать сеть — значит гонять стенд впустую. Такой случай печатается отдельно.
strip_manifest() { sed -e '/^[[:space:]]*#/d' -e '/^[[:space:]]*$/d' "$1"; }
if bash "$REPO_DIR/scripts/render.sh" "$tmp" >/dev/null 2>&1; then
  drift=0; real_drift=0
  for f in "$tmp"/*.network "$tmp"/*.container; do
    b="$(basename "$f")"
    if [ ! -f "$QUADLET_DIR/$b" ]; then
      printf '  не установлен: %s\n' "$b"; drift=1; real_drift=1
    elif ! cmp -s "$f" "$QUADLET_DIR/$b"; then
      # точки в начале имени не ловятся глобами выше — служебные файлы сравнения
      strip_manifest "$f" > "$tmp/.new"; strip_manifest "$QUADLET_DIR/$b" > "$tmp/.old"
      if cmp -s "$tmp/.new" "$tmp/.old"; then
        printf '  устарел комментариями: %s — содержимое юнита то же\n' "$b"; drift=1
      else
        printf '  устарел: %s\n' "$b"; drift=1; real_drift=1
      fi
    fi
  done
  for f in "$QUADLET_DIR"/*.network "$QUADLET_DIR"/*.container; do
    [ -e "$f" ] || continue
    b="$(basename "$f")"
    [ -f "$tmp/$b" ] || { printf '  лишний (нет в репозитории): %s\n' "$b"; drift=1; real_drift=1; }
  done
  if [ "$drift" -eq 0 ]; then
    echo "  (расхождений нет)"
  elif [ "$real_drift" -eq 0 ]; then
    echo "  → bash scripts/render.sh $QUADLET_DIR && systemctl --user daemon-reload"
    echo "    рестарт юнитов не нужен: в манифестах изменились только комментарии,"
    echo "    под [Container]/[Network] подставлено то же самое"
  else
    echo "  → bash scripts/render.sh $QUADLET_DIR && systemctl --user daemon-reload && рестарт изменённых юнитов"
  fi
else
  echo "  не проверено: render.sh не завершился (deploy/host.env на месте?)"
fi
[ -n "$tmp" ] && [ -d "$tmp" ] && rm -r -- "$tmp"
