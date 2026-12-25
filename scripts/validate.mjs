#!/usr/bin/env node
// validate.mjs — офлайн-линт манифестов стенда.
//
// Что он честно проверяет: согласованность файлов между собой и соответствие базовому
// профилю «минимальных прав». Чего он НЕ проверяет: что podman примет эти файлы и что
// образы существуют. Это может подтвердить только хост с podman (см. README).
//
// Запуск: node scripts/validate.mjs   (внешних зависимостей нет)

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import path from 'node:path';

import { parseImageRef } from './image-ref.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const PODMAN_DIR = path.join(ROOT, 'deploy', 'podman');
const REPO_TOKEN = '@REPO_DIR@';

// Цели, которые имеют право встречаться в scrape.yml: контейнеры стенда + localhost.
// Всё остальное — списком в deploy/allowed-targets.txt (файл администратора, не репозитория:
// в проекте не должно быть адресов конкретной инфраструктуры).
// allowed-targets.local.txt — парная пара по образцу host.env / host.env.local: в нём
// реальные адреса хоста и в .gitignore не попадает в историю. Трекаемый файл остаётся
// документацией формата, локальный — рабочим списком.
const KNOWN_CONTAINERS = new Set(['victoria-metrics', 'victorialogs', 'grafana', 'blackbox', 'snmp-exporter']);
const KNOWN_OTHER = new Set(['localhost', '127.0.0.1']);
for (const name of ['allowed-targets.txt', 'allowed-targets.local.txt']) {
  const file = path.join(ROOT, 'deploy', name);
  if (!existsSync(file)) continue;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const host = line.trim();
    if (host && !host.startsWith('#')) KNOWN_OTHER.add(host);
  }
}

// Плейсхолдеры, которые подставляет scripts/install.sh из deploy/host.env.
// Неизвестный плейсхолдер = опечатка, и в установленный юнит уедет литерал «@FOO@».
const PLACEHOLDERS = new Set([
  'REPO_DIR', 'GRAFANA_BIND_ADDR', 'GRAFANA_HOST_PORT', 'VM_WRITE_ADDR', 'VM_WRITE_PORT',
  'VLOGS_QUERY_ADDR', 'VLOGS_QUERY_PORT',
  'VLOGS_SYSLOG_ADDR', 'VLOGS_SYSLOG_PORT', 'VLOGS_SYSLOG_TZ',
  'MONITORING_SUBNET', 'MONITORING_GATEWAY', 'PROBE_EGRESS_SUBNET', 'PROBE_EGRESS_GATEWAY',
  'LAN_ACCESS_SUBNET', 'LAN_ACCESS_GATEWAY',
  'VM_MEMORY_LIMIT', 'VLOGS_MEMORY_LIMIT', 'GRAFANA_MEMORY_LIMIT', 'BLACKBOX_MEMORY_LIMIT',
  'SNMP_EXPORTER_MEMORY_LIMIT',
  'VM_RETENTION', 'VLOGS_RETENTION',
]);
// Не-internal сети, разрешённые решением владельца, и кому из контейнеров в них быть.
//   probe-egress — 2026-12-23 (публичная проба halogen, письмо b), только blackbox;
//   lan-access   — 2026-12-24 (метрики роутера), только snmp-exporter.
// Связь «сеть → список контейнеров», а не два независимых множества: коллектор в
// probe-egress формально прошёл бы проверку «такой контейнер вообще имеет egress», хотя
// сеть предназначена другому. Смысл инварианта — «одна не-internal сеть под одну задачу и
// под один контейнер», поэтому и проверяется пара.
// monitoring.network обязана оставаться Internal=true: изоляция стенда — главная мера
// (§11), здесь она точечно снята ровно для двух контейнеров.
const EGRESS = new Map([
  ['probe-egress.network', new Set(['blackbox'])],
  ['lan-access.network', new Set(['snmp-exporter'])],
]);
// Плейсхолдеры, которым разрешено пустое значение в host.env: пустой адрес публикации —
// штатный способ «не публиковать порт» (render.sh убирает строку PublishPort целиком).
// Пустой VM_WRITE_ADDR = приём метрик только изнутри сети, пустой VLOGS_QUERY_ADDR = то же
// для запросов логов, пустой VLOGS_SYSLOG_ADDR = syslog не слушаем.
// VLOGS_SYSLOG_TZ пустой — не «не опубликовано», а «флаг не передаём»: VL разбирает
// RFC3164 в таймзоне контейнера; строка с флагом в рендере тоже исчезает.
const OPTIONAL_PLACEHOLDERS = new Set([
  'VM_WRITE_ADDR', 'VLOGS_QUERY_ADDR', 'VLOGS_SYSLOG_ADDR', 'VLOGS_SYSLOG_TZ',
]);
// Capabilities, которые вообще допускаются. Пусто = стенд работает без них.
const ALLOWED_CAPS = new Set(['net_raw']);
const NAMED_VOLUMES = new Set(['vm-data', 'vlogs-data', 'grafana-data']);

function readHostEnv() {
  const file = path.join(ROOT, 'deploy', 'host.env');
  const map = new Map();
  if (!existsSync(file)) return map;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
    if (m) map.set(m[1], m[2].trim());
  }
  return map;
}
const HOST_ENV = readHostEnv();
// Значение из манифеста с подставленным плейсхолдером — так честнее в отчёте.
const resolve = (v) => String(v).replace(/@([A-Z0-9_]+)@/g, (_, k) => HOST_ENV.get(k) ?? `@${k}@`);

const findings = [];
const err = (file, msg) => findings.push({ level: 'error', file, msg });
const warn = (file, msg) => findings.push({ level: 'warn', file, msg });
const rel = (p) => path.relative(ROOT, p);

// ---------- разбор quadlet (INI + продолжения строк через '\') ----------
function parseQuadlet(file) {
  const entries = [];
  let section = '';
  let pending = null;
  for (const [i, raw] of readFileSync(file, 'utf8').split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (pending !== null) {
      if (line.endsWith('\\')) { pending.value += ' ' + line.slice(0, -1).trim(); continue; }
      pending.value += ' ' + line;
      pending = null;
      continue;
    }
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    if (line.startsWith('[') && line.endsWith(']')) { section = line.slice(1, -1); continue; }
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const entry = {
      section,
      key: line.slice(0, eq).trim(),
      value: line.slice(eq + 1).trim(),
      line: i + 1,
    };
    if (entry.value.endsWith('\\')) {
      entry.value = entry.value.slice(0, -1).trim();
      pending = entry;
    }
    entries.push(entry);
  }
  return entries;
}

const allValues = (entries, key) =>
  entries.filter((e) => e.key === key).map((e) => e.value);
const has = (entries, key, value) =>
  entries.some((e) => e.key === key && e.value.toLowerCase() === value.toLowerCase());

// ---------- разбор YAML-лайтов (только нужные ключи) ----------
const stripComments = (text) =>
  text.split(/\r?\n/).filter((l) => !l.trim().startsWith('#'));

function blackboxModules(file) {
  const mods = new Set();
  let inModules = false;
  for (const line of stripComments(readFileSync(file, 'utf8'))) {
    if (/^modules:\s*$/.test(line)) { inModules = true; continue; }
    if (inModules && /^[^\s]/.test(line)) { inModules = false; continue; }
    if (inModules) {
      const m = line.match(/^ {2}([A-Za-z0-9_]+):\s*/);
      if (m) mods.add(m[1]);
    }
  }
  return mods;
}

// Известные ключи blackbox.yml (по README blackbox-exporter). Список может отставать от
// версии образа, поэтому неизвестный ключ — предупреждение, а не ошибка. Смысл — ловить
// опечатки в именах: blackbox читает конфиг strict-YAML, неизвестное поле для него
// фатально (exit 1, краш-цикл юнита), а видно это только на хосте.
const BB_MODULE_KEYS = new Set(['prober', 'timeout', 'http', 'tcp', 'icmp', 'dns', 'ssh', 'snmp', 'grpc']);
const BB_SUBBLOCK_KEYS = {
  http: new Set([
    'auth_version', 'basic_auth', 'bearer_token', 'bearer_token_file', 'headers', 'body', 'body_file',
    'follow_redirects', 'enable_http2', 'tls_config', 'ip_protocol_fallback', 'preferred_ip_protocol',
    'method', 'no_proxy', 'proxy_url', 'fail_if_not_ssl', 'fail_if_ssl', 'fail_if_body_not_matches_regexp',
    'fail_if_header_not_matches', 'skip_resolve_phase', 'valid_status_codes', 'valid_http_versions',
    'compression', 'target_server_name', 'metrics_status_codes',
  ]),
  tcp: new Set(['tls_config', 'start_tls', 'query_response', 'ip_protocol_fallback', 'preferred_ip_protocol']),
};

function checkBlackboxKeys(file) {
  let inModules = false;
  let block = null; // текущий блок пробора внутри модуля: http, tcp, ...
  for (const [i, raw] of readFileSync(file, 'utf8').split(/\r?\n/).entries()) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    const indent = raw.match(/^\s*/)[0].length;
    if (indent === 0) { inModules = /^modules:\s*$/.test(raw); block = null; continue; }
    if (!inModules) continue;
    const m = raw.match(/^\s*([a-z_]+):/);
    if (!m) continue;
    const key = m[1];
    if (indent === 2) { block = null; continue; } // имя модуля
    if (indent === 4) {
      if (!BB_MODULE_KEYS.has(key)) {
        warn(rel(file), `строка ${i + 1}: неизвестный ключ модуля «${key}» — blackbox отвергнет конфиг`);
      }
      block = BB_SUBBLOCK_KEYS[key] ? key : null;
    } else if (indent >= 6 && block && !BB_SUBBLOCK_KEYS[block].has(key)) {
      warn(rel(file), `строка ${i + 1}: blackbox не знает ключ «${key}» в блоке «${block}» — проверьте написание`);
      block = null; // потомки этого ключа — уже не наши подсказки
    }
  }
}

function scrapeTargets(file) {
  const lines = stripComments(readFileSync(file, 'utf8'));
  const targets = [];
  const modules = [];
  // Хост из цели: «host:port» и «scheme://host/path» (blackbox-цели пишутся URL).
  const hostOf = (v) => v.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, '').split(/[/:]/)[0];
  // Параметр module= в scrape.yml значит разное в зависимости от того, КТО его читает:
  // у blackbox-проб (metrics_path: /probe) это модуль blackbox.yml, у SNMP-обхода
  // (/snmp) — модуль snmp.yml коллектора. Сверять с blackbox.yml можно только первые,
  // иначе job snmp_mikrotik получает «module=if_mib нет в blackbox.yml» за чужой модуль.
  let job = { metricsPath: null };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*-\s*job_name:/.test(line)) job = { metricsPath: null };
    const mp = line.match(/metrics_path:\s*["']?([^\s"']+)/);
    if (mp) job.metricsPath = mp[1];
    const inline = line.match(/targets:\s*\[(.*)\]/);
    if (inline) {
      for (const t of inline[1].split(',')) {
        const v = t.trim().replace(/^["']|["']$/g, '');
        if (v) targets.push({ host: hostOf(v), raw: v, line: i + 1 });
      }
      continue;
    }
    if (/targets:\s*$/.test(line)) {
      const indent = line.match(/^\s*/)[0].length;
      for (let j = i + 1; j < lines.length; j++) {
        const next = lines[j];
        const nextIndent = next.match(/^\s*/)[0].length;
        if (!next.trim() || nextIndent <= indent) break;
        const item = next.match(/^\s*-\s*["']?([^"'\s]+)["']?\s*$/);
        if (item) targets.push({ host: hostOf(item[1]), raw: item[1], line: j + 1 });
      }
    }
    const mod = line.match(/module:\s*\[(.*)\]/);
    if (mod) for (const m of mod[1].split(',')) {
      const v = m.trim().replace(/^["']|["']$/g, '');
      if (v) modules.push({ name: v, line: i + 1, viaBlackbox: job.metricsPath === '/probe' });
    }
  }
  return { targets, modules };
}

// Ключи scrape.yml, которых в схеме VM нет. Это не придирка к стилю: VM разбирает свой
// promscrape-конфиг строго и на неизвестном ключе падает fatal при старте, а не игнорирует
// поле. Выглядит это как «контейнер таинственно исчезает через секунду после старта», и
// без журнала не понять, что виноват конфиг.
// Подтверждено 2026-12-25 на v1.158.0: refresh_interval в file_sd_configs (синтаксис
// Prometheus, не VM) → «field refresh_interval not found in type promscrape.FileSDConfig».
const VM_REJECTED_KEYS = [
  {
    key: 'refresh_interval',
    under: 'file_sd_configs',
    why: 'у VM интервал перечитки file_sd глобальный — -promscrape.fileSDCheckInterval, по умолчанию 30 с',
  },
];

function checkVmScrapeKeys(file) {
  // Номера строк нужны настоящие, поэтому файл читается как есть, а комментарии
  // пропускаются точечно: stripComments сдвигает нумерацию, и подсказка «строка 116»
  // привела бы в другое место.
  const lines = readFileSync(file, 'utf8').split(/\r?\n/);
  const indentOf = (l) => l.match(/^\s*/)[0].length;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim().startsWith('#')) continue;
    const m = lines[i].match(/^(\s*)([A-Za-z_]\w*):/);
    if (!m) continue;
    const rule = VM_REJECTED_KEYS.find((r) => r.key === m[2]);
    if (!rule) continue;
    // Родитель — первая строка выше с меньшим отступом, которая не элемент списка:
    // refresh_interval стоит соседом к `- files:` внутри того же элемента, и «родитель по
    // отступу» без этой оговорки оказался бы списком файлов, а не блоком file_sd_configs.
    // Именно блок-родитель отличает наш случай от законного refresh_interval чужого SD.
    let parent = null;
    for (let j = i - 1; j >= 0; j--) {
      const t = lines[j].trim();
      if (!t || t.startsWith('#') || t.startsWith('- ')) continue;
      if (indentOf(lines[j]) < m[1].length) {
        parent = (lines[j].match(/([A-Za-z_]\w*):/) || [])[1] ?? null;
        break;
      }
    }
    if (parent === rule.under) {
      err(rel(file), `строка ${i + 1}: ${rule.key} внутри ${rule.under} — ${rule.why}; VM на неизвестном ключе не стартует (проверено 2026-12-25)`);
    }
  }
}

function grafanaDatasources(file) {
  const out = [];
  let current = null;
  for (const line of stripComments(readFileSync(file, 'utf8'))) {
    const name = line.match(/^\s*-\s+name:\s*(.+)$/);
    if (name) { current = { name: name[1].trim() }; out.push(current); continue; }
    if (!current) continue;
    const type = line.match(/^\s+type:\s*(.+)$/);
    if (type) current.type = type[1].trim();
    const uid = line.match(/^\s+uid:\s*(.+)$/);
    if (uid) current.uid = uid[1].trim();
    const url = line.match(/^\s+url:\s*(.+)$/);
    if (url) current.url = url[1].trim();
  }
  return out;
}

// Провайдеры дашбордов: имя, папка, каталог с JSON. Разбор построчный, как везде здесь:
// YAML-парсера в stdlib нет, а нужны ровно четыре ключа.
function grafanaProviders(file) {
  const out = [];
  let current = null;
  for (const line of stripComments(readFileSync(file, 'utf8'))) {
    const name = line.match(/^\s*-\s+name:\s*(.+)$/);
    if (name) { current = { name: name[1].trim() }; out.push(current); continue; }
    if (!current) continue;
    const folder = line.match(/^\s+folder:\s*(.*)$/);
    if (folder) current.folder = folder[1].trim();
    const p = line.match(/^\s+path:\s*(.+)$/);
    if (p) current.path = p[1].trim();
    const ffs = line.match(/^\s+foldersFromFilesStructure:\s*(.+)$/);
    if (ffs) current.foldersFromFilesStructure = /^true$/i.test(ffs[1].trim());
  }
  return out;
}

// ---------- основной обход ----------
if (!existsSync(PODMAN_DIR)) {
  console.error(`нет каталога ${PODMAN_DIR}`);
  process.exit(2);
}

const quadletFiles = readdirSync(PODMAN_DIR).sort();
const containers = new Map();
const publishedPorts = new Map();
let networkOk = false;

for (const file of quadletFiles) {
  const full = path.join(PODMAN_DIR, file);
  const entries = parseQuadlet(full);
  const short = rel(full);

  // Неизвестный плейсхолдер install.sh не подставит — в юнит уедет литерал.
  for (const e of entries) {
    for (const m of e.value.matchAll(/@([A-Z0-9_]+)@/g)) {
      if (!PLACEHOLDERS.has(m[1])) err(short, `строка ${e.line}: неизвестный плейсхолдер @${m[1]}@`);
    }
  }

  if (file.endsWith('.network')) {
    if (!has(entries, 'Internal', 'true')) {
      if (EGRESS.has(file)) {
        warn(short, 'сеть не Internal=true — это разрешённый выход наружу, и только для: ' +
          `${[...EGRESS.get(file)].join(', ')}. Цели только из scrape.yml, на хосте обязателен firewall-allowlist`);
      } else {
        err(short, 'сеть не Internal=true: контейнеры получат выход наружу');
      }
    } else networkOk = true;
    continue;
  }
  if (!file.endsWith('.container')) continue;

  // 1. образ
  const images = allValues(entries, 'Image');
  if (images.length !== 1) err(short, `нужен ровно один Image= (найдено ${images.length})`);
  for (const img of images) {
    // Тег — разбором, а не `img.split(':').pop()`: для пина `tag@digest` так брали хвост
    // digest'а, и проверка «latest запрещён» не срабатывала ни на одном образе стенда.
    const { tag, digest } = parseImageRef(img);
    if (!tag && !digest) err(short, `Image без тега и без digest: ${img}`);
    else if (tag === 'latest') err(short, `тег latest запрещён: ${img}`);
    // Пин обязателен, и именно индексный (multiarch): теговый Image= разрешается в образ
    // той архитектуры, где запустили, а digest одного образа на другой даёт
    // «Exec format error» (проверено 2026-12-20 при переезде). Требование здесь затем,
    // чтобы новый манифест не уехал на хост без пина — digest берут из images.txt.
    if (tag && !digest) err(short, `Image=${img}: нет digest'а — пин по манифесту-индексу обязателен (deploy/podman/images.txt, README «Образы»)`);
  }

  // 2. базовый профиль минимальных прав
  const name = allValues(entries, 'ContainerName')[0] ?? file.replace(/\.container$/, '');
  containers.set(name, { file: short, entries });
  if (!has(entries, 'ReadOnly', 'true')) err(short, 'нет ReadOnly=true');
  if (!has(entries, 'NoNewPrivileges', 'true')) err(short, 'нет NoNewPrivileges=true');
  // CapDrop и лимиты ресурсов — ключами quadlet или флагами в PodmanArgs. В quadlet
  // podman 5.4.2 ключи CapDrop/MemoryLimit/MemorySwapLimit/PidsLimit неизвестны, и при
  // неизвестном ключе генератор молча пропускает файл (юнит потом «not found»).
  // Поэтому наша форма — PodmanArgs; ключевая тоже принимается (задел на апгрейд podman).
  const hasArg = (re) => allValues(entries, 'PodmanArgs').some((v) => re.test(v));
  if (!has(entries, 'CapDrop', 'ALL') && !hasArg(/(^|\s)--cap-drop=ALL(\s|$)/)) {
    err(short, 'нет CapDrop=ALL (ни ключом, ни PodmanArgs --cap-drop=ALL)');
  }
  if (!allValues(entries, 'MemoryLimit').length && !hasArg(/(^|\s)--memory=/)) {
    err(short, 'нет лимита памяти (ни MemoryLimit, ни PodmanArgs --memory=)');
  }
  if (!has(entries, 'MemorySwapLimit', '0') && !hasArg(/(^|\s)--memory-swap=0(\s|$)/)) {
    err(short, 'swap не выключен (нужен MemorySwapLimit=0 или PodmanArgs --memory-swap=0)');
  }
  if (!allValues(entries, 'PidsLimit').length && !hasArg(/(^|\s)--pids-limit=\d+/)) {
    err(short, 'нет PidsLimit (ни ключом, ни PodmanArgs --pids-limit=)');
  }
  const user = allValues(entries, 'User')[0];
  if (!user) err(short, 'нет User= — контейнер запустится от root');
  else if (user.startsWith('0:') || user === 'root') err(short, `User=${user}: root запрещён`);
  if (!allValues(entries, 'Tmpfs').length) warn(short, 'нет Tmpfs= — при read-only rootfs обычно нужен');
  if (!has(entries, 'AutoUpdate', 'disabled')) warn(short, 'нет AutoUpdate=disabled');

  // 3. прямые нарушения
  if (has(entries, 'Privileged', 'true')) err(short, 'Privileged=true');
  if (has(entries, 'SecurityLabelDisable', 'true')) err(short, 'SecurityLabelDisable=true снимает SELinux-разметку');
  for (const args of allValues(entries, 'PodmanArgs')) {
    if (/--privileged|--net=host|--network=host|--cap-add[= ]all/.test(args)) {
      err(short, `PodmanArgs содержит опасный флаг: ${args}`);
    }
  }
  for (const caps of allValues(entries, 'CapAdd')) {
    for (const c of caps.split(/[,\s]+/).filter(Boolean)) {
      if (!ALLOWED_CAPS.has(c.toLowerCase())) err(short, `CapAdd=${c} вне разрешённого списка`);
      else warn(short, `CapAdd=${c} выдаётся только под обоснование (см. config/blackbox/blackbox.yml)`);
    }
  }

  // 4. сеть и публикуемые порты
  const networks = allValues(entries, 'Network');
  if (!networks.some((n) => n.startsWith('monitoring.network'))) {
    err(short, 'контейнер не подключён к monitoring.network');
  }
  for (const n of networks) {
    const netFile = n.split(':')[0]; // Network= допускает опции через ':'
    const allowed = EGRESS.get(netFile);
    if (allowed && !allowed.has(name)) {
      err(short, `контейнер подключён к egress-сети ${netFile}: в этой сети вправе быть только ${[...allowed].join(', ')}`);
    }
  }
  for (const pub of allValues(entries, 'PublishPort')) {
    const bind = pub.split(':')[0];
    // Адрес привязки — либо loopback, либо плейсхолдер из host.env. Литерал 0.0.0.0 или
    // адрес хоста в трекаемом манифесте запрещён: решение «где слушать» — это настройка
    // хоста, оно живёт в host.env (@GRAFANA_BIND_ADDR@), а не вшит в публичный репо.
    const isLoopback = bind === '127.0.0.1';
    const isPlaceholder = /^@[A-Z0-9_]+@$/.test(bind);
    if (!isLoopback && !isPlaceholder) {
      err(short, `PublishPort=${pub}: адрес привязки должен быть 127.0.0.1 или плейсхолдером из host.env (напр. @GRAFANA_BIND_ADDR@), а не литералом`);
      continue;
    }
    // Значение из плейсхолдера — решение владельца. 0.0.0.0 допустим по явному решению
    // (сервер в LAN), но помечаем: это доступ со всей локальной сети, а не loopback.
    if (isPlaceholder && resolve(bind) === '0.0.0.0') {
      // Дату решения не указываем: у дашборда это 2026-12-13, у порта логов — 2026-12-24,
      // а сообщение общее для всех опубликованных портов.
      warn(short, `PublishPort=${pub}: адрес из host.env = 0.0.0.0 — опубликовано на всю LAN, не только loopback (решение владельца, см. §11)`);
    }
    // Ключ — порт И протокол: syslog у VL опубликован udp и tcp на одном порту, и без
    // протокола вторая строка выглядела бы конфликтом с первой.
    const parts = pub.split(':');
    const container = parts[parts.length - 1];
    const proto = container.includes('/') ? container.split('/')[1] : 'tcp';
    const portKey = `${parts.length > 2 ? parts[1] : container}/${proto}`;
    if (publishedPorts.has(portKey)) err(short, `порт ${portKey} уже опубликован в ${publishedPorts.get(portKey)}`);
    else publishedPorts.set(portKey, short);
  }

  // 5. монтирования
  for (const vol of allValues(entries, 'Volume')) {
    const src = vol.split(':')[0];
    if (src.startsWith('/')) err(short, `Volume=${vol}: абсолютный путь с хоста, используйте named volume или ${REPO_TOKEN}`);
    else if (src.startsWith(REPO_TOKEN)) {
      const local = src.replace(REPO_TOKEN, ROOT);
      if (!existsSync(local)) err(short, `Volume=${vol}: файла/каталога нет на диске`);
    } else if (!NAMED_VOLUMES.has(src)) warn(short, `Volume=${vol}: named volume не создан install.sh`);
  }

  // 6. секреты только через файл
  for (const env of allValues(entries, 'Environment')) {
    const m = env.match(/^([A-Z0-9_]*(PASSWORD|SECRET|TOKEN|KEY)[A-Z0-9_]*)=(.*)$/);
    if (!m) continue;
    if (m[1].endsWith('__FILE')) {
      if (!m[3].startsWith('/run/secrets/')) err(short, `${m[1]} должен указывать на /run/secrets/...`);
      continue;
    }
    err(short, `Environment=${m[1]}=... секрет в окружении; нужен ${m[1]}__FILE + Secret=`);
  }
}

if (!networkOk) err('deploy/podman', 'нет ни одного .network файла');

// ---------- согласованность конфигов ----------
const bbFile = path.join(ROOT, 'config/blackbox/blackbox.yml');
const modules = existsSync(bbFile) ? blackboxModules(bbFile) : new Set();
if (!modules.size) err('config/blackbox/blackbox.yml', 'не найдено ни одного модуля');
if (existsSync(bbFile)) checkBlackboxKeys(bbFile);

// Модули коллектора, чьё наличие в этой версии подтверждено на хосте: список печатает сам
// snmp-exporter — `node scripts/snmp-config.mjs --list /tmp/snmp-full.yml` (замер
// 2026-12-25, v0.31.0: if_mib и mikrotik есть, собранный конфиг — 34 549 байт). Офлайн их
// не увидеть: snmp.yml лежит внутри образа и дособирается на хосте.
//
// `system` добавлен тем же порядком, а не «по документации»: файл v0.31.0 (2 111 876 байт,
// он же источник сборки) прогнан тем же `--list` — среди 54 модулей `system` есть, и его
// walk = 1.3.6.1.2.1.1 содержит sysName (строка 61801). Это про наличие модуля у
// коллектора; отвечает ли на него конкретное устройство — другой вопрос и другая проверка
// (README, «Зачем в сборе третий модуль»).
const SNMP_MODULES_CONFIRMED = new Set(['if_mib', 'mikrotik', 'system']);

const scrapeFile = path.join(ROOT, 'config/vm/scrape.yml');
if (existsSync(scrapeFile)) {
  checkVmScrapeKeys(scrapeFile);
  const { targets, modules: used } = scrapeTargets(scrapeFile);
  for (const m of used) {
    if (m.viaBlackbox) {
      if (!modules.has(m.name)) err(rel(scrapeFile), `строка ${m.line}: module=${m.name} нет в blackbox.yml`);
      continue;
    }
    // Офлайн не проверить: snmp.yml лежит внутри образа коллектора и собирается на хосте.
    // Предупреждение здесь затем, чтобы «No data» по несуществующему модулю не выглядело
    // исправной панелью — список модулей печатает сам коллектор (README, «Метрики…»).
    if (SNMP_MODULES_CONFIRMED.has(m.name)) continue;
    warn(rel(scrapeFile), `строка ${m.line}: module=${m.name} относится не к blackbox (metrics_path не /probe) — есть ли такой модуль у коллектора сверяйте на хосте`);
  }
  for (const t of targets) {
    if (KNOWN_CONTAINERS.has(t.host) || KNOWN_OTHER.has(t.host)) continue;
    warn(rel(scrapeFile), `строка ${t.line}: цель «${t.raw}» вне сети monitoring — маршрут к ней нужно решить явно`);
  }
  if (!targets.length) warn(rel(scrapeFile), 'целей нет вообще');
  const bb = containers.get('blackbox');
  if (bb && modules.has('icmp') && !allValues(bb.entries, 'CapAdd').join(' ').match(/net_raw/i)) {
    err(bb.file, 'в blackbox.yml есть модуль icmp, но CAP_NET_RAW не выдан — пробы будут падать');
  }
}

const dsFile = path.join(ROOT, 'config/grafana/provisioning/datasources/datasources.yml');
const dsEntries = existsSync(dsFile) ? grafanaDatasources(dsFile) : [];
// Типы datasource, которые стенд знает: нативный prometheus и плагин логов, который
// человек кладёт в plugins/ офлайн. Проверяем «неизвестный тип», а не «это плагин логов»:
// поймать надо опечатку в "id" — репозиторий плагина называется victorialogs-datasource,
// а его "id" (его и писать в type) victoriametrics-logs-datasource, и перепутать их легко.
// Grafana на неизвестный тип не падает: datasource заводится и молча остаётся нездоровым.
const KNOWN_DS_TYPES = new Set(['prometheus', 'victoriametrics-logs-datasource']);
const LOGS_DS_TYPE = 'victoriametrics-logs-datasource';
// Типы запроса плагина логов, которыми вправе пользоваться панель: соответствие
// эндпоинтам и подписям редактора — README, «Какой queryType какой панели». `hits` тут
// нет намеренно: им плагин сам строит гистограмму объёма (supportingQueryType), а панель
// с ним не отправляет ни одного запроса и выглядит исправной, но пустой (проверено
// глазами 2026-12-25 на json/stand/logs.json).
const LOGS_QUERY_TYPES = new Set(['instant', 'stats', 'statsRange']);
for (const ds of dsEntries) {
  if (ds.type && !KNOWN_DS_TYPES.has(ds.type)) {
    warn(rel(dsFile), `datasource «${ds.name}»: тип «${ds.type}» Grafana знает, только если плагин с таким "id" лежит в plugins/ (офлайн-установка, см. README)`);
  }
  if (ds.url) {
    const host = ds.url.replace(/^\w+:\/\//, '').split(':')[0];
    if (!KNOWN_CONTAINERS.has(host)) err(rel(dsFile), `datasource «${ds.name}»: хост «${host}» — не контейнер стенда`);
  }
}
// uid'ы, на которые вправе ссылаться панели. Закоммеченный VictoriaLogs сюда не попадает
// (stripComments его отсекает) — так и задумано: ссылаться на неподключённый datasource нельзя.
const KNOWN_DS_UIDS = new Set(dsEntries.map((d) => d.uid).filter(Boolean));

// ---------- дашборды Grafana ----------

// Метрики, чьё присутствие в базе подтверждено: их эмтят VM и blackbox про самих себя, и
// именно их сверяет scripts/metrics-inventory.mjs. Ставка на неподтверждённую метрику
// выглядит как «No data», а не как ошибка, поэтому неизвестная метрика — предупреждение.
const CONFIRMED_METRICS = new Set([
  // probe_success_timestamp здесь нет намеренно: инвентаризация 2026-12-12 (секция ПРОБЫ)
  // показала, что blackbox его не эмтит — панели с ним убраны.
  'up', 'probe_success', 'probe_duration_seconds', 'probe_ip_protocol',
  // Подтверждены выводом scripts/metrics-inventory.mjs от 2026-12-11 — ровно те имена,
  // которые стоят в панелях, а не весь список из вывода.
  'process_resident_memory_bytes', 'go_memstats_alloc_bytes', 'go_goroutines',
  'vm_free_disk_space_bytes', 'vm_free_disk_space_limit_bytes',
  'vl_free_disk_space_bytes', 'vl_total_disk_space_bytes',
  // Наблюдаемые устройства (json/devices/). Сняты не из документации RouterOS и не из
  // snmp.yml, а из живой базы 2026-12-25: /api/v1/label/__name__/values?match[]
  // ={job="snmp_mikrotik"} дал 47 имён (обход модуля if_mib: 20 интерфейсов, 741 PDU),
  // и каждый запрос панели прогнан instant-запросом до правки. Здесь ровно те имена,
  // которые стоят в панелях, — как выше. snmp_scrape_success среди них нет: в
  // snmp-exporter v0.31 такой метрики не существует.
  'ifOperStatus', 'ifAdminStatus', 'ifType_info', 'ifHighSpeed', 'ifMtu',
  'ifHCInOctets', 'ifHCOutOctets', 'ifInErrors', 'ifInDiscards', 'ifOutErrors',
  'ifOutDiscards',
  'snmp_scrape_duration_seconds', 'snmp_scrape_pdus_returned', 'snmp_scrape_packets_retried',
  'scrape_response_size_bytes',
  // Системные метрики RouterOS (тот же router.json, ряд «Система роутера»). Сняты тем же
  // порядком 2026-12-25, но по job snmp_mikrotik_system: 186 имён из
  // /api/v1/label/__name__/values?match[]={job="snmp_mikrotik_system"} и instant-прогон
  // каждого запроса панели. Здесь снова только те имена, что стоят в панелях. Двух имён тут
  // нет намеренно: mtxrCtTotalEntries убран --drop при сборке секрета (дублирует себя именем,
  // экспортёр на нём отвечает 500), а mtxrWlRtabEntryCount отдаёт 0 при трёх ассоциированных
  // клиентах — панель «Клиентов Wi-Fi» построена на count() по таблице mtxrWifiRegistration*.
  'mtxrHlProcessorTemperature', 'mtxrHlActiveFan', 'mtxrBoardName', 'mtxrFirmwareVersion',
  'mtxrLicLevel', 'mtxrDHCPLeaseCount', 'mtxrWifiRegistrationSignal',
  'mtxrPartitionActive', 'mtxrPartitionRunning', 'mtxrPartitionVersion', 'mtxrPartitionSize',
  'mtxrInterfaceStatsLinkDowns',
  'snmp_scrape_walk_duration_seconds', 'scrape_timeout_seconds',
]);

// Метрики проекта halogen (файл json/projects/halogen.json). Подтверждены не каталогом,
// а запросом к живой VM 2026-12-14: каждое имя сверено с /api/v1/label/__name__/values,
// и каждый запрос панели прогнан instant-запросом — 102 запроса, 0 пустых, 0 ошибок.
// Каталог метрик halogen-стека при этом остаётся источником смысла метрик (его снимок c —
// 2026-12-13T23:47Z), но право панели даёт именно живая проверка. Имена с двоеточием —
// часть имени, кавычек не требуют. up, probe_success и probe_duration_seconds уже в
// множестве выше.
const HALOGEN_PROJECT_METRICS = [
  // движок: KV-пул, очереди, производительность (halogen:, llamacpp:)
  'halogen:busy_for_seconds', 'halogen:cache_bytes', 'halogen:cache_disk_budget_bytes',
  'halogen:cache_disk_bytes', 'halogen:cache_disk_cut_back_total', 'halogen:cache_disk_enabled',
  'halogen:cache_disk_hits_total', 'halogen:cache_entries', 'halogen:cache_evicted_total',
  'halogen:cache_hits_total', 'halogen:cache_last_message_rewrites_total', 'halogen:cache_misses_total',
  'halogen:cache_prompt_tokens_saved_total', 'halogen:cache_stats_age_seconds',
  'halogen:draft_tokens_accepted_total', 'halogen:draft_tokens_total', 'halogen:engine_up',
  'halogen:gpu_queues_evicted_seconds_total', 'halogen:kv_pool_positions',
  'halogen:kv_pool_reserved_tokens', 'halogen:kv_pool_waiting_for_room',
  'halogen:prompt_tokens_cached_total', 'halogen:queue_gave_up_total',
  'halogen:queue_wait_longest_seconds', 'halogen:queue_wait_seconds_total', 'halogen:queue_waited_total',
  'halogen:requests_total', 'halogen:strict_tools_unenforced_total', 'halogen:structured_requests_total',
  'llamacpp:kv_cache_tokens', 'llamacpp:kv_cache_usage_ratio', 'llamacpp:predicted_tokens_seconds',
  'llamacpp:prompt_seconds_total', 'llamacpp:prompt_tokens_seconds', 'llamacpp:prompt_tokens_total',
  'llamacpp:requests_deferred', 'llamacpp:requests_processing',
  'llamacpp:tokens_predicted_seconds_total', 'llamacpp:tokens_predicted_total',
  // хост: node-exporter. node_network_* подтверждены, но это netns контейнера экспортёра
  // (в базе eth0 и lo при шести устройствах хоста, каталог §10.13) — панели «про хост»
  // по ним не строятся, хостовая сеть — halogen_net_* ниже.
  'node_cpu_seconds_total', 'node_disk_io_time_seconds_total', 'node_disk_read_bytes_total',
  'node_disk_written_bytes_total', 'node_filesystem_avail_bytes', 'node_filesystem_size_bytes',
  'node_load1', 'node_load15', 'node_load5', 'node_memory_MemAvailable_bytes', 'node_memory_MemTotal_bytes',
  'node_network_carrier', 'node_network_receive_bytes_total', 'node_network_transmit_bytes_total',
  'node_network_up', 'node_pressure_cpu_waiting_seconds_total', 'node_pressure_io_stalled_seconds_total',
  'node_pressure_memory_waiting_seconds_total', 'node_textfile_scrape_error', 'node_vmstat_oom_kill',
  'node_vmstat_pswpout',
  // textfile-кроны и auth-provider (halogen_*)
  'halogen_authz_keys_active', 'halogen_authz_keys_reloads_total', 'halogen_authz_requests_total',
  'halogen_authz_uptime_seconds', 'halogen_container_up', 'halogen_gpu_busy_percent',
  'halogen_gpu_vram_total_bytes', 'halogen_gpu_vram_used_bytes', 'halogen_hwmon_temp_celsius',
  // Охлаждение: мощность пакета APU и тахометр it8622. Подтверждены живым запросом
  // 2026-12-23 (серии приехали тем же днём, лейблы chip/sensor на месте).
  'halogen_hwmon_power_watts', 'halogen_hwmon_fan_rpm',
  'halogen_net_carrier', 'halogen_net_receive_bytes_total', 'halogen_net_transmit_bytes_total',
  'halogen_nvme_smart_available_spare_percent', 'halogen_nvme_smart_media_errors_total',
  'halogen_nvme_smart_percentage_used', 'halogen_wg_oldest_handshake_seconds',
  'halogen_wg_peers_stale', 'halogen_wg_peers_total',
  // пробы blackbox и доставка remote_write
  'probe_dns_lookup_time_seconds', 'probe_http_redirects', 'probe_http_status_code',
  'probe_ssl_earliest_cert_expiry',
  'prometheus_config_last_reload_successful', 'prometheus_remote_storage_queue_highest_sent_timestamp_seconds',
  'prometheus_remote_storage_samples_failed_total', 'prometheus_remote_storage_samples_in_total',
  'prometheus_remote_storage_samples_pending', 'prometheus_remote_storage_samples_retried_total',
  'prometheus_remote_storage_samples_total',
];
for (const name of HALOGEN_PROJECT_METRICS) CONFIRMED_METRICS.add(name);

// Метрики хоста стенда (json/stand/host.json). Их приносит в ту же базу vmagent с самой
// машины (проект host-metrics, роль monitoring-host), поэтому «подтверждены» здесь значит
// «имя есть в живой приёмной VM» — снято 2026-12-25 запросами к /api/v1/label/__name__/values
// и instant-запросами. Оговорка: эти серии принёс node-exporter ДРУГОЙ машины (v1.13.1,
// halogen), то есть подтверждены имена коллекторов этой мажорной версии, а не то, что
// отдаёт наша сборка — состав коллекторов задаёт NODE_EXPORTER_COLLECTORS в host-metrics.
//
// node_hwmon_* (температуры и кулеры) — единственные, которых в базе нет вовсе: у того
// хоста коллектор hwmon выключен (замер 2026-12-25: 47 имён в node_scrape_collector_success,
// hwmon среди них). Эти два имени подтверждены только документацией коллектора и проверяются
// на хосте — host-metrics/scripts/check.sh печатает chip/sensor и отдельным списком
// коллекторы, отработавшие с ошибкой.
const HOST_NODE_METRICS = [
  'node_boot_time_seconds', 'node_cpu_scaling_frequency_hertz', 'node_dmi_info',
  'node_disk_reads_completed_total', 'node_disk_writes_completed_total',
  'node_entropy_available_bits', 'node_exporter_build_info', 'node_filefd_allocated',
  'node_filefd_maximum', 'node_hwmon_fan_rpm', 'node_hwmon_temp_celsius',
  'node_memory_Buffers_bytes', 'node_memory_Cached_bytes', 'node_memory_SwapCached_bytes',
  'node_memory_SwapFree_bytes', 'node_memory_SwapTotal_bytes', 'node_network_receive_drop_total',
  'node_network_receive_errs_total', 'node_network_speed_bytes', 'node_network_transmit_drop_total',
  'node_network_transmit_errs_total', 'node_os_info', 'node_procs_blocked', 'node_procs_running',
  'node_scrape_collector_duration_seconds', 'node_scrape_collector_success', 'node_thermal_zone_temp',
  'node_vmstat_pswpin',
];
for (const name of HOST_NODE_METRICS) CONFIRMED_METRICS.add(name);
// Полного парсера PromQL здесь нет, поэтому функции вычитаем списком.
const PROM_FUNCS = new Set([
  'sum', 'avg', 'min', 'max', 'count', 'rate', 'irate', 'increase', 'histogram_quantile',
  'label_replace', 'label_join', 'vector', 'time', 'by', 'without', 'offset', 'abs', 'absent',
  'avg_over_time', 'min_over_time', 'max_over_time', 'sum_over_time', 'count_over_time',
  'quantile_over_time', 'last_over_time', 'present_over_time', 'delta', 'idelta', 'deriv',
  'ceil', 'floor', 'round', 'clamp_min', 'clamp_max', 'sort', 'sort_desc',
]);
// Слова PromQL, которые эвристика metricNames принимает за метрику: set-операторы и
// модификаторы matching. «A or B» без этого списка ругался бы метрикой «or».
const PROM_KEYWORDS = new Set(['or', 'and', 'unless', 'on', 'ignoring', 'group_left', 'group_right', 'bool']);
const DASH_UID_RE = /^[a-z0-9][a-z0-9-]*$/;
const PROV_FILE = 'config/grafana/provisioning/dashboards/dashboards.yml';
const PROV_CONTAINER_PREFIX = '/etc/grafana/provisioning';
const PROV_REPO_DIR = path.join(ROOT, 'config', 'grafana', 'provisioning');

// Те же запреты, что у scripts/check-portable.sh, но с указанием причины по месту.
const DASH_FORBIDDEN = [
  [/(^|[^0-9])192\.168\.[0-9]+\./, 'адрес из приватной подсети: значения хоста не живут в репозитории'],
  [/(^|[^0-9])10\.[0-9]+\.[0-9]+\.[0-9]+\/24/, 'подсеть как данные'],
  [/raspberrypi|localhost\.local/i, 'hostname конкретного хоста'],
  [/\/home\/[a-z0-9][a-z0-9_-]*/, 'домашний путь конкретного пользователя'],
  [/\/dev\/(sd[a-z]|mmcblk|nvme)|mmcblk[0-9]/, 'имя устройства конкретного железа'],
  [/@[A-Z0-9_]+@/, 'плейсхолдер: render.sh подставляет только deploy/podman/, а в JSON он доедет до Grafana литералом'],
];

// Имена метрик из выражения: идентификатор перед «{» и одиночный идентификатор вне
// селектора. Эвристика, достаточная для выражений, которые пишутся руками в панелях.
// Группы matching (ignoring(...)/on(...)) и списки агрегации (by (...)/without (...))
// вырезаются: их аргументы — имена лейблов, а не метрик (sensor, chip, ifName), и без
// этого их сканял бы второй проход. Таблицы с joinByField сворачивают кадры именно
// через sum by (лейбл), иначе линт ругался бы на ifAlias, ifType, mtxrPartitionName.
function metricNames(expr) {
  const names = new Set();
  const cleaned = expr.replace(/\b(?:ignoring|on|by|without)\s*\([^)]*\)/g, ' ');
  for (const m of cleaned.matchAll(/([a-zA-Z_:][a-zA-Z0-9_:]*)\s*\{/g)) names.add(m[1]);
  for (const m of cleaned.matchAll(/(?:^|[(,\s])([a-zA-Z_:][a-zA-Z0-9_:]*)(?=[)\s,]|$)/g)) {
    if (!PROM_FUNCS.has(m[1]) && !PROM_KEYWORDS.has(m[1])) names.add(m[1]);
  }
  return [...names];
}

function walkJson(dir) {
  const out = [];
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkJson(full));
    // Только .json: файлы вида _template.json.example Grafana не грузит, и проверять
    // содержательно их незачем — они и не должны быть валидным дашбордом.
    else if (entry.name.endsWith('.json')) out.push(full);
  }
  return out;
}

function checkDashboards(dashDir, providers) {
  for (const p of providers) {
    if (!p.path) { err(PROV_FILE, `провайдер «${p.name}»: нет options.path — Grafana не знает, откуда читать`); continue; }
    if (p.foldersFromFilesStructure && p.folder) {
      err(PROV_FILE, `провайдер «${p.name}»: при foldersFromFilesStructure=true поле folder должно быть пустым`);
    }
    const local = p.path.replace(PROV_CONTAINER_PREFIX, PROV_REPO_DIR);
    if (!existsSync(local)) {
      err(PROV_FILE, `провайдер «${p.name}»: каталог ${p.path} не найден (в репозитории — ${rel(local)})`);
    }
  }
  if (!existsSync(dashDir)) { err(PROV_FILE, `каталог дашбордов ${rel(dashDir)} не найден`); return; }

  const seen = new Map();
  for (const file of walkJson(dashDir)) {
    const short = rel(file);
    // Дашборды проектов строятся по метрикам чужих стендов на общей приёмной VM.
    const isProjectFile = short.includes(path.join('json', 'projects'));
    // Третья папка — наблюдаемые устройства, у них своя схема селекторов (README каталога).
    const isDeviceFile = short.includes(path.join('json', 'devices'));
    // Четвёртый случай — дашборды самого стенда, которые лезут в метрики хоста. См. правило
    // ниже: node_* в общей базе бывают и наши, и чужие.
    const isStandFile = short.includes(path.join('json', 'stand'));
    const raw = readFileSync(file, 'utf8');
    raw.split(/\r?\n/).forEach((line, i) => {
      for (const [re, why] of DASH_FORBIDDEN) {
        if (re.test(line)) err(short, `строка ${i + 1}: ${why}`);
      }
    });

    let dash;
    try {
      dash = JSON.parse(raw);
    } catch (e) {
      err(short, `JSON не разбирается (${e.message}) — Grafana пропустит файл молча`);
      continue;
    }

    const base = path.basename(file, '.json');
    if (!dash.title) err(short, 'нет title');
    if (!dash.uid) {
      err(short, 'нет uid — Grafana даст случайный, ссылки и алерт-правила на такой дашборд не завести');
    } else if (dash.uid !== base) {
      err(short, `uid «${dash.uid}» != имя файла «${base}»: uid обязан совпадать с именем файла`);
    } else if (!DASH_UID_RE.test(dash.uid)) {
      err(short, `uid «${dash.uid}» вне алфавита [a-z0-9][a-z0-9-]*`);
    } else if (seen.has(dash.uid)) {
      err(short, `uid «${dash.uid}» уже используется в ${seen.get(dash.uid)} — второй файл молча перетрёт первый`);
    } else {
      seen.set(dash.uid, short);
    }

    if (!Array.isArray(dash.panels) || !dash.panels.length) { err(short, 'нет panels или он пуст'); continue; }
    if (!dash.refresh) warn(short, 'нет refresh — дашборд не будет обновляться сам');
    if (!dash.time) warn(short, 'нет time — Grafana возьмёт интервал по умолчанию, он бывает избыточно большим');

    for (const panel of dash.panels) {
      if (panel.type === 'row') continue;
      const label = `панель ${panel.id ?? 'без id'} «${panel.title ?? ''}»`;
      if (!Array.isArray(panel.targets) || !panel.targets.length) {
        warn(short, `${label}: нет targets — панель будет пустой`);
        continue;
      }
      const uid = panel.datasource?.uid;
      if (!uid) err(short, `${label}: нет datasource — панель поедет в datasource по умолчанию, а он может измениться`);
      else if (!KNOWN_DS_UIDS.has(uid)) err(short, `${label}: datasource «${uid}» не описан в provisioning/datasources`);
      // PromQL-проверки ниже применимы только к prometheus-панелям. Панель логов читает
      // LogsQL, и metricNames() приняла бы «stats» и «count» за имена метрик — журнал
      // забился бы ложными «метрика не подтверждена инвентаризацией» при исправном запросе.
      const dsType = panel.datasource?.type ?? 'prometheus';
      for (const t of panel.targets) {
        if (!t.expr || !String(t.expr).trim()) { warn(short, `${label}: пустой expr`); continue; }
        if (dsType === LOGS_DS_TYPE) {
          // Для панели логов тип запроса — не деталь, а условие того, что запрос вообще
          // уйдёт: значение вне перечисления (или служебный hits) даёт пустую панель.
          if (!LOGS_QUERY_TYPES.has(String(t.queryType))) {
            err(short, `${label}: queryType «${t.queryType ?? 'не задан'}» — плагин логов знает для панелей только ${[...LOGS_QUERY_TYPES].join(', ')} (hits — его внутренний тип гистограммы объёма), см. README «VictoriaLogs в Grafana»`);
          }
          continue;
        }
        if (dsType !== 'prometheus') continue;
        // Приёмник VM общий: в одной базе лежат серии стенда и чужих проектов. Запрос
        // без фильтра проекта выглядит исправным, но показывает чужие серии — поэтому
        // это ошибка, а не предупреждение (каталог метрик halogen-стека, §2 и §11 п. 7).
        if (isProjectFile && !/(cluster|project)\s*=/.test(String(t.expr))) {
          err(short, `${label}: запрос без cluster="…" или project="…" — приёмник общий, без фильтра проекта в график поедат чужие серии`);
        }
        // То же для устройств: sum(rate(ifHCInOctets[5m])) без фильтра — исправный
        // график, в котором лежат интерфейсы всех устройств базы (и всех, кто придёт
        // в неё позже). Каталог и правило — json/devices/README.md.
        if (isDeviceFile && !/(device|job)\s*=/.test(String(t.expr))) {
          err(short, `${label}: запрос без device="…" или job="…" — приёмник общий, без фильтра устройства в график поедат серии других устройств`);
        }
        // Метрики хоста приходят в общую базу и от нашей машины (vmagent ставит host= и
        // role=), и от чужих хостов: у halogen свой node-exporter с job="node". Отличает
        // их именно host=/role=, а не job — поэтому фильтр требует их, а не job.
        if (isStandFile && /(^|[^a-zA-Z0-9_:])node_/.test(String(t.expr)) &&
            !/(host|role)\s*=/.test(String(t.expr))) {
          err(short, `${label}: метрика node_* без host="…" или role="…" — в этой базе лежат node_* других машин, и без фильтра график смешает два хоста`);
        }
        for (const name of metricNames(String(t.expr))) {
          if (!CONFIRMED_METRICS.has(name)) {
            warn(short, `${label}: метрика «${name}» не подтверждена инвентаризацией — сверьте через scripts/metrics-inventory.mjs`);
          }
        }
      }
    }
  }
}

const dashDir = path.join(ROOT, 'config/grafana/provisioning/dashboards');
const dashProvidersFile = path.join(dashDir, 'dashboards.yml');
checkDashboards(dashDir, existsSync(dashProvidersFile) ? grafanaProviders(dashProvidersFile) : []);

// ---------- host.env: каждый плейсхолдер должен иметь значение ----------
const KNOBS = new Set([...PLACEHOLDERS, 'MONITORING_DATA_DIR']);
if (HOST_ENV.size === 0) {
  err('deploy/host.env', 'файл не найден или пуст — откуда брать значения плейсхолдеров?');
} else {
  for (const p of PLACEHOLDERS) {
    if (p === 'REPO_DIR') continue; // его подставляет install.sh из пути репозитория
    if (!HOST_ENV.has(p)) err('deploy/host.env', `нет ключа ${p} — плейсхолдер @${p}@ подставится пустым`);
    else if (HOST_ENV.get(p) === '' && !OPTIONAL_PLACEHOLDERS.has(p)) err('deploy/host.env', `${p} пуст — юнит получит пустое значение`);
  }
  for (const k of HOST_ENV.keys()) if (!KNOBS.has(k)) warn('deploy/host.env', `ключ ${k} нигде не используется`);
}

// ---------- вывод ----------
const errors = findings.filter((f) => f.level === 'error');
const warns = findings.filter((f) => f.level === 'warn');

console.log('Профиль контейнеров:');
for (const [name, { file, entries }] of containers) {
  const caps = allValues(entries, 'CapAdd').join(',') || 'нет';
  const pub = allValues(entries, 'PublishPort').join(',') || 'не публикуется';
  const mem = allValues(entries, 'MemoryLimit')[0] ??
    (allValues(entries, 'PodmanArgs').join(' ').match(/(?:^|\s)--memory=(\S+)/)?.[1] ?? '?');
  console.log(
    `  ${name.padEnd(18)} user=${(allValues(entries, 'User')[0] ?? '?').padEnd(12)} ` +
    `caps=${caps.padEnd(8)} mem=${resolve(mem).padEnd(6)} ${resolve(pub)}`
  );
  void file;
}

for (const f of [...errors, ...warns]) {
  console.log(`${f.level === 'error' ? 'ОШИБКА' : 'предупр'}  ${f.file}: ${f.msg}`);
}

console.log(`\nИтог: ${errors.length} ошибок, ${warns.length} предупреждений.`);
process.exit(errors.length ? 1 : 0);
