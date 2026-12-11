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

const ROOT = path.resolve(import.meta.dirname, '..');
const PODMAN_DIR = path.join(ROOT, 'deploy', 'podman');
const REPO_TOKEN = '@REPO_DIR@';

// Цели, которые имеют право встречаться в scrape.yml: контейнеры стенда + localhost.
// Всё остальное — списком в deploy/allowed-targets.txt (файл администратора, не репозитория:
// в проекте не должно быть адресов конкретной инфраструктуры).
const KNOWN_CONTAINERS = new Set(['victoria-metrics', 'victorialogs', 'grafana', 'blackbox']);
const KNOWN_OTHER = new Set(['localhost', '127.0.0.1']);
const ALLOWED_TARGETS_FILE = path.join(ROOT, 'deploy', 'allowed-targets.txt');
if (existsSync(ALLOWED_TARGETS_FILE)) {
  for (const line of readFileSync(ALLOWED_TARGETS_FILE, 'utf8').split(/\r?\n/)) {
    const host = line.trim();
    if (host && !host.startsWith('#')) KNOWN_OTHER.add(host);
  }
}

// Плейсхолдеры, которые подставляет scripts/install.sh из deploy/host.env.
// Неизвестный плейсхолдер = опечатка, и в установленный юнит уедет литерал «@FOO@».
const PLACEHOLDERS = new Set([
  'REPO_DIR', 'GRAFANA_HOST_PORT', 'MONITORING_SUBNET', 'MONITORING_GATEWAY',
  'VM_MEMORY_LIMIT', 'VLOGS_MEMORY_LIMIT', 'GRAFANA_MEMORY_LIMIT', 'BLACKBOX_MEMORY_LIMIT',
  'VM_RETENTION', 'VLOGS_RETENTION',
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
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const inline = line.match(/targets:\s*\[(.*)\]/);
    if (inline) {
      for (const t of inline[1].split(',')) {
        const v = t.trim().replace(/^["']|["']$/g, '');
        if (v) targets.push({ host: v.split(':')[0], raw: v, line: i + 1 });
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
        if (item) targets.push({ host: item[1].split(':')[0], raw: item[1], line: j + 1 });
      }
    }
    const mod = line.match(/module:\s*\[(.*)\]/);
    if (mod) for (const m of mod[1].split(',')) {
      const v = m.trim().replace(/^["']|["']$/g, '');
      if (v) modules.push({ name: v, line: i + 1 });
    }
  }
  return { targets, modules };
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
    const url = line.match(/^\s+url:\s*(.+)$/);
    if (url) current.url = url[1].trim();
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
      err(short, 'сеть не Internal=true: контейнеры получат выход наружу');
    } else networkOk = true;
    continue;
  }
  if (!file.endsWith('.container')) continue;

  // 1. образ
  const images = allValues(entries, 'Image');
  if (images.length !== 1) err(short, `нужен ровно один Image= (найдено ${images.length})`);
  for (const img of images) {
    const tag = img.split(':').pop();
    if (!img.includes(':')) err(short, `Image без тега: ${img}`);
    else if (tag === 'latest') err(short, `тег latest запрещён: ${img}`);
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
  for (const pub of allValues(entries, 'PublishPort')) {
    if (!pub.startsWith('127.0.0.1:')) {
      err(short, `PublishPort=${pub}: публиковать можно только на 127.0.0.1`);
      continue;
    }
    const port = pub.split(':')[1];
    if (publishedPorts.has(port)) err(short, `порт ${port} уже опубликован в ${publishedPorts.get(port)}`);
    else publishedPorts.set(port, short);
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

const scrapeFile = path.join(ROOT, 'config/vm/scrape.yml');
if (existsSync(scrapeFile)) {
  const { targets, modules: used } = scrapeTargets(scrapeFile);
  for (const m of used) {
    if (!modules.has(m.name)) err(rel(scrapeFile), `строка ${m.line}: module=${m.name} нет в blackbox.yml`);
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
if (existsSync(dsFile)) {
  for (const ds of grafanaDatasources(dsFile)) {
    if (ds.type === 'victorialogs-datasource') {
      warn(rel(dsFile), `datasource «${ds.name}» требует плагин victorialogs-datasource (офлайн-установка, см. README)`);
    }
    if (ds.url) {
      const host = ds.url.replace(/^\w+:\/\//, '').split(':')[0];
      if (!KNOWN_CONTAINERS.has(host)) err(rel(dsFile), `datasource «${ds.name}»: хост «${host}» — не контейнер стенда`);
    }
  }
}

// ---------- host.env: каждый плейсхолдер должен иметь значение ----------
const KNOBS = new Set([...PLACEHOLDERS, 'MONITORING_DATA_DIR']);
if (HOST_ENV.size === 0) {
  err('deploy/host.env', 'файл не найден или пуст — откуда брать значения плейсхолдеров?');
} else {
  for (const p of PLACEHOLDERS) {
    if (p === 'REPO_DIR') continue; // его подставляет install.sh из пути репозитория
    if (!HOST_ENV.has(p)) err('deploy/host.env', `нет ключа ${p} — плейсхолдер @${p}@ подставится пустым`);
    else if (HOST_ENV.get(p) === '') err('deploy/host.env', `${p} пуст — юнит получит пустое значение`);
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
