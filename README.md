# Стенд мониторинга: VictoriaMetrics + VictoriaLogs + Grafana + Blackbox

Развёртывание на rootless podman, Quadlet-юниты, принцип минимальных прав.
Устав агента и правила окружения — в [CLAUDE.md](CLAUDE.md).

Репозиторий публичный, и он **не привязан к конкретному железу**: ни имён устройств,
ни UUID дисков, ни hostname'ов, ни IP целевой машины. Всё, что зависит от хоста, —
в `deploy/host.env` (см. «Конфигурация хоста»). Если вам попался экземпляр, где эти
правила нарушены, это баг.

## Состав

| Компонент | Роль | Порт внутри сети | Наружу |
|---|---|---|---|
| VictoriaMetrics | метрики, хранит и скрейпит | `victoria-metrics:8428` | не публикуется |
| VictoriaLogs | логи | `victorialogs:9428` | не публикуется |
| Grafana | интерфейс | `grafana:3000` | `0.0.0.0:3000` (адрес — `GRAFANA_BIND_ADDR`) |
| Blackbox Exporter | пробы tcp/http | `blackbox:9115` | не публикуется |

```
        LAN: браузер по DNS-имени сервера
   браузер ────────► :3000 ──► grafana ──► VictoriaMetrics (datasource)
                                        grafana ──► VictoriaLogs   (нужен плагин)
   ┌────────────────────── сеть monitoring, Internal=true ─────────────────────┐
   │  victoria-metrics ──scrape──► blackbox ──probe──► цели из scrape.yml      │
   │        ▲                                            (пока только свои)    │
   └────────┴──────────────────────────────────────────────────────────────────┘
```

Сеть `Internal=true`: ни один контейнер не имеет маршрута наружу. Наружу смотрит только
Grafana — порт на адресе из `GRAFANA_BIND_ADDR` (по умолчанию `0.0.0.0`, то есть доступна
из локальной сети по DNS-имени сервера; доступа из интернета нет).

## Профиль безопасности

Одинаков для всех контейнеров, отличия — в таблице ниже.

| Мера | Значение | Зачем |
|---|---|---|
| Запуск | rootless podman, systemd `--user` | ни одного root-процесса на хосте |
| `User=` | `65534` (VM, VL, blackbox), `472` (Grafana) | процесс в контейнере не root |
| `--cap-drop=ALL` | везде, `CapAdd` нет ни у кого | нет ICMP, нет монтирования, нет смены uid |
| `NoNewPrivileges=true` | везде | ни setuid, ни execve с правами |
| `ReadOnly=true` | везде | бинарники и конфиг неизменяемы во время работы |
| `Tmpfs=/tmp:noexec,nosuid` | везде | единственное место для записи, без исполнения |
| `--memory-swap=0` + `--memory=` | везде | нет swap-обхода лимита, нет забоя памяти хоста |
| `--pids-limit=` | 128…512 | fork-bomb упрётся в лимит, а не в хост |
| `AutoUpdate=disabled` | везде | образ подменяется только руками человека |
| `Secret=` (файл), не `Environment=` | Grafana | пароль не виден в `podman inspect` и в `/proc/*/environ` |
| `PublishPort` | адрес из `GRAFANA_BIND_ADDR` (по умолчанию `0.0.0.0`), один порт | наружу смотрит единственный порт; сервер в LAN, доступа из интернета нет (решение владельца 2026-12-13) |

Флаги `--cap-drop`, `--memory`, `--memory-swap`, `--pids-limit` передаются через
`PodmanArgs`, а не ключами `[Container]`: quadlet podman 5.4.2 этих ключей не знает, а при
неизвестном ключе генератор молча пропускает манифест — сервис потом «not found». Если
поменяете podman на версию, где ключи есть, `scripts/check-quadlet-keys.sh` это подтвердит.

Отдельно про blackbox-exporter: это готовый SSRF-усилитель (по своей природе ходит по
произвольным адресам). Поэтому у него нет опубликованного порта, он сидит в изолированной
сети, а список целей задаёт не он, а `config/vm/scrape.yml`.

## Требования к хосту

podman ≥ 4.4 (Quadlet), systemd ≥ 248, user namespaces + `newuidmap`/`newgidmap`,
node ≥ 18 (валидация и smoke-тесты). SELinux-хосты поддерживаются: bind-монтирования
конфигов размечены `:z`.

Отдельно — **контроллер памяти cgroup**. Манифесты задают `--memory=` и `--memory-swap=0`
(в `PodmanArgs`), и без контроллера memory их применить нельзя: podman такой контейнер
не запустит. Проверить одной строкой:

```bash
grep -qw memory /sys/fs/cgroup/cgroup.controllers && echo ок || echo "memory выключен"
```

Если «выключен» — ищите `cgroup_disable=memory` в параметрах загрузки
(на Raspberry Pi OS он стоит в `/boot/firmware/cmdline.txt` по умолчанию), убирайте токен
и перезагружайтесь. `install.sh` проверяет это до установки и объясняет причину отказом,
а не падением на середине.

## Конфигурация хоста

Единственная точка настройки — `deploy/host.env`. Там порты, подсеть внутренней сети,
лимиты памяти, ретеншен и размещение данных. Свои значения кладите в
`deploy/host.env.local` (он в `.gitignore`), чтобы не конфликтовать с апстримом:

```bash
# deploy/host.env.local
MONITORING_DATA_DIR=/mnt/extdisk/monitoring
VM_MEMORY_LIMIT=512m
VLOGS_MEMORY_LIMIT=512m
```

После любой правки — `bash scripts/render.sh /tmp/render`, чтобы увидеть, что реально
уедет в `~/.config/containers/systemd` (подстановка плейсхолдеров проверяется там же).

Ключ `MONITORING_DATA_DIR` переключает размещение данных с named volumes на обычный
каталог — см. следующий раздел.

## Хост с корнем на флеш-носителе (SD/eMMC)

Если корень живёт на SD-карте или eMMC, у стенда есть две точки деградации, и обе —
про износ, а не про место:

1. **Данные стенда.** VictoriaMetrics и VictoriaLogs пишут непрерывно. Ресурс SD-карты
   измеряется сотнями гигабайт перезаписи, стенд съедает его за месяцы.
   Решение: `MONITORING_DATA_DIR` на внешний носитель (USB-диск, SATA SSD). Точку
   монтирования задаёт администратор вне репозитория — в проекте её нет.
2. **Хранилище образов podman** (`~/.local/share/containers`) и **журнал systemd**.
   `install.sh` предупреждает, если хранилище podman оказалось на разделе с `/`.
   Переносится `storage.conf` (`graphroot`) и `journald.conf` (`Storage=volatile` —
   журнал в RAM, что для такого хоста обычно и нужно).

На хосте с обычным диском ничего из этого не требуется: по умолчанию всё лежит
в named volumes podman, и это корректный вариант.

## Установка

```bash
node scripts/validate.mjs        # офлайн-проверка манифестов, перед любым запуском
bash scripts/pull-images.sh      # только на хосте с доступом к реестру
bash scripts/install.sh          # секреты, volumes, юниты, запуск
node scripts/smoke.mjs           # health + сквозная проба
bash scripts/status.sh
```

`install.sh` идемпотентен: существующие секреты и данные не трогает. Проверяет по ходу
cgroup v2, версию podman (≥ 4.4), наличие systemd-сессии, сумму лимитов памяти против
RAM хоста и архитектуру скачанных образов.
Пароль Grafana — из `GRAFANA_ADMIN_PASSWORD` или интерактивно; в истории shell не остаётся.

Grafana публикует порт на адресе из `GRAFANA_BIND_ADDR` (по умолчанию `0.0.0.0`), поэтому
из локальной сети дашборд открыт по DNS-имени сервера:

```bash
http://monitoring.<ваша-зона>:3000        # адрес наружу из LAN не публикуется
```

Если в `host.env` вернуть `GRAFANA_BIND_ADDR=127.0.0.1` (доступ только туннелем):

```bash
ssh -L 3000:127.0.0.1:3000 <user>@<хост>   # затем открыть http://localhost:3000
```

Исполняемые биты на скрипты не выставлены (сборка ведётся из окружения без права на
`chmod`), поэтому запуск через `bash …` / `node …`.

## Дашборды

Дашборды — часть репозитория, а не результат кликов в UI: `allowUiUpdates=false` не даст
правки в браузере уехать от файла, `disableDeletion=true` — удалить дашборд в обход git.
Каталог `config/grafana/provisioning/dashboards/` примонтирован в контейнер только для
чтения, Grafana перечитывает его раз в минуту — рестарт не нужен.

| Дашборд | uid | Что показывает |
|---|---|---|
| Стенд: обзор | `monitoring-overview` | живость четырёх компонентов, результаты TCP-проб, RAM компонентов и диск глазами VM |
| Стенд: VictoriaMetrics | `component-victoriametrics` | `up`, пробы до порта VM, память процесса и диск |
| Стенд: VictoriaLogs | `component-victorialogs` | то же для VictoriaLogs |
| Стенд: Grafana | `component-grafana` | то же для Grafana |
| Стенд: Blackbox Exporter | `component-blackbox` | прощик и сводка по целям |

Правила, за которыми следит `scripts/validate.mjs`:

- **uid дашборда равен имени файла** — на uid заведутся алерт-правила и ссылки;
- панель ссылается на datasource по uid (`victoriametrics`), а не «на тот, что по умолчанию»;
- в запросах панелей — только метрики, чьё присутствие в базе подтверждено.

Последний пункт объясняет пустые ряды. Панель, которая ссылается на метрику, которой в базе
нет, не является ошибкой: она показывает «No data» и выглядит исправной. Поэтому ряды
заполняют по выводу `scripts/metrics-inventory.mjs`, который снимает список имён метрик
с живой базы: ряд «Память и хранение» заполнен по инвентаризации 2026-12-11, пустым
осознанно остаётся только «Проекты» — его цели ждут решения о маршрутах («Внешние пробы»):

```bash
node scripts/metrics-inventory.mjs   # на хосте со стендом; вывод короткий, его пересылают целиком
```

Дашборды проектов кладутся в `json/projects/` — один файл на проект. Шаблон лежит рядом с
расширением `.example`: Grafana грузит только `*.json`, а валидный шаблон в провижининге
был бы лишним дашбордом.

## Как добавить цель мониторинга

1. В `config/vm/scrape.yml` — добавить `host:port` в нужный job (или завести новый job с `module`).
2. Убедиться, что модуль существует в `config/blackbox/blackbox.yml`.
3. Хост цели вписать в `deploy/allowed-targets.local.txt` (он в `.gitignore`) — иначе
   `validate.mjs` считает цель чужой.
4. `node scripts/validate.mjs` — он ловит несуществующие модули и цели вне сети.
5. VM перечитывает конфиг сама (`--promscrape.configCheckInterval=60s`), перезапуск не нужен.

Для проекта целиком — два job'а (доступность через blackbox и собственные метрики) с общей
меткой `project`; оба закомментированных шаблона лежат в конце `config/vm/scrape.yml`,
дашборд — из `json/projects/_template.json.example`.

## Внешние пробы — не включены, ждёт решения

Сейчас blackbox видит только соседей по сети, то есть сам стенд. Чтобы мониторить что-то
снаружи, нужно одно из двух (оба — решение владельца):

- **проброс цели внутрь сети** — для сервисов хоста: добавить в blackbox второй сетью
  без `Internal` и прописать цели в `scrape.yml`;
- **маршрут наружу** — снимает изоляцию и превращает blackbox в потенциальный SSRF-вектор;
  тогда обязателен firewall-allowlist на хосте по списку из `scrape.yml`.

Флажок `Internal=true` в `deploy/podman/monitoring.network` — то место, где это решение
записано физически.

Одно уточнение, которое легко проглядеть: **второй сети только на blackbox хватает ровно на
доступность**. Собственные метрики проекта скрейпит `victoria-metrics`, а не прощик, поэтому
для `job`'а `<проект>_metrics` маршрут нужен и ей. Минимальный по поверхности вариант —
вторая сеть у `blackbox` и `victoria-metrics`, а `monitoring` остаётся `Internal=true`:
Grafana и VictoriaLogs наружу не смотрят вообще.

## VictoriaLogs в Grafana

Нужен плагин `victorialogs-datasource`. Он не ставится автоматически: `download.grafana.com`
закрыт, а скачивание плагинов в рантайме — ещё и канал доставки кода в контейнер.
Порядок: скачать zip на машине с доступом, положить в `grafana-data/plugins/victorialogs-datasource/`,
раскомментировать datasource в `config/grafana/provisioning/datasources/datasources.yml`,
перезапустить Grafana.

## Хранение

Значения по умолчанию из `deploy/host.env` — их менять там же:

| Что | Ретеншен | Лимит памяти |
|---|---|---|
| метрики (VM) | `VM_RETENTION` = 90 суток | `VM_MEMORY_LIMIT` = 1g |
| логи (VL) | `VLOGS_RETENTION` = 14 суток | `VLOGS_MEMORY_LIMIT` = 1g |
| Grafana | — | `GRAFANA_MEMORY_LIMIT` = 512m |
| blackbox | — | `BLACKBOX_MEMORY_LIMIT` = 128m |

Сумма лимитов — это то, сколько стенд попросит у хоста; `install.sh` сверяет её с RAM
и отказывается ставиться, если не помещается. На машине с 1–2 GB памяти начинайте с 512m/512m/256m/64m.

Данные — в named volumes `vm-data`, `vlogs-data`, `grafana-data`, либо в каталоге из
`MONITORING_DATA_DIR`. Логи контейнеров идут в journald (`journalctl --user -u grafana.service`),
файловых логов стенд не плодит.

## Что пока не подтверждено

Честный список: манифесты ни разу не выполнялись. Собрать их можно было и без podman,
а вот проверить — нет.

1. **Версии образов.** Подтверждено 2026-12-11 на хосте: теги проверены против реестра,
   все четыре образа скачаны, digest'ы зафиксированы в `deploy/podman/images.txt` и в
   `Image=` манифестов (вид `tag@sha256:…`). Снимается при переносе на другую
   архитектуру: digest'ы сняты на arm64, для иного железа digest сверяют заново.
2. **Флаги VictoriaLogs.** Набор ключей `-retentionPeriod`, `-httpListenAddr` и health-путь
   `/health` нужно сверить с `victorialogs --help`.
3. **Quadlet-синтаксис** (`RequiresMountsFor=%h/containers`, `Secret=`, `AutoUpdate=`) —
   проверяется только реальным `systemctl --user daemon-reload` и запуском.
4. **Поведение на конкретном хосте**: cgroup-делегирование rootless, SELinux-разметка.
   Проверено на хосте: сеть `monitoring` — `Internal=true`, маршрута хоста на IP контейнеров
   **нет** — поэтому `smoke.mjs` бьёт health-эндпоинты изнутри сети через
   `podman exec grafana wget` (других образов с shell в стенде нет, они scratch).

`scripts/validate.mjs` проверяет согласованность манифестов, профиль прав и подстановку
плейсхолдеров, но не то, что их примет podman.

## Структура

```
CLAUDE.md                     устав агента
deploy/host.env               всё, что зависит от хоста (единственная точка настройки)
deploy/allowed-targets.txt    хосты, которым разрешено быть целями проб (рабочий список — .local.txt)
deploy/podman/                Quadlet: сеть, 4 контейнера, images.txt
config/vm/scrape.yml          что мониторим (единственный источник правды)
config/blackbox/blackbox.yml  модули проб (tcp/http, без ICMP)
config/grafana/provisioning/  datasource'ы и провайдеры дашбордов
  dashboards/json/stand/      дашборды стенда (uid = имя файла)
  dashboards/json/projects/   дашборды проектов: один файл на проект
scripts/validate.mjs          офлайн-линт манифестов, конфигов и дашбордов
scripts/render.sh             подстановка плейсхолдеров (можно запускать вручную)
scripts/install.sh            предпроверки хоста, секреты, volumes, запуск
scripts/pull-images.sh        образы: pull или офлайн-load
scripts/smoke.mjs             health-проверки + сквозная проба
scripts/metrics-inventory.mjs что реально лежит в VM (откуда брать имена для панелей)
scripts/status.sh             состояние стенда
```
