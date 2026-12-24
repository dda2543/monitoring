#!/usr/bin/env node
// smoke.mjs — проверка живости установленного стенда, с хоста, без лишних прав.
//
// Сеть monitoring — Internal=true: маршрута с хоста на IP контейнеров нет, так и задумано
// (изоляция, см. README). Поэтому health VM/VL/blackbox пробуются ИЗНУТРИ сети — через
// `podman exec grafana wget`: grafana — единственный образ стенда с wget внутри (alpine),
// остальные — scratch. Наружу (на адрес из host.env) опубликованы Grafana (дашборд), порт
// приёма метрик VM и порт запросов логов VL; их smoke проверяет напрямую по факту публикации
// из `podman ps`.
//
// Запуск на хосте со стендом: node scripts/smoke.mjs
// Требуется: podman в PATH, node >= 18.

import { execFileSync } from 'node:child_process';

const FETCH_TIMEOUT_MS = 10000; // первый старт Grafana на флеш-носителе бывает медленным
const WGET_TIMEOUT_S = 5;

// Пути health-эндпоинтов. Если что-то из них отдаст 404 — сверьте с `podman logs <имя>`:
// набор эндпоинтов у VictoriaLogs менялся между версиями.
const CHECKS = [
  { name: 'victoria-metrics', url: 'http://victoria-metrics:8428/-/healthy' },
  { name: 'victorialogs', url: 'http://victorialogs:9428/health' },
  { name: 'blackbox', url: 'http://blackbox:9115/-/healthy' },
];
// Сквозная проба: blackbox должен достать до VM и получить 2xx (модуль http_2xx из blackbox.yml).
const E2E_URL =
  'http://blackbox:9115/probe?target=http%3A%2F%2Fvictoria-metrics%3A8428%2F-%2Fhealthy&module=http_2xx';

const sh = (args) => execFileSync('podman', args, { encoding: 'utf8' }).trim();

try {
  execFileSync('podman', ['--version'], { stdio: 'ignore' });
} catch {
  console.error('podman не найден в PATH. smoke.mjs запускают на хосте, где стоит стенд, — не в контейнере агента.');
  process.exit(2);
}

const rows = [];
let failed = 0;
const record = (name, target, ok, detail) => {
  if (!ok) failed++;
  rows.push([name, target, ok ? 'OK' : 'FAIL', detail]);
};

const firstLine = (e) =>
  String(e?.stderr || e?.message || e || '').trim().split('\n')[0] || 'нет сообщения';

// Проба изнутри сети через контейнер grafana. busybox wget: -q глушит прогресс,
// а на HTTP >= 400 выходит с ненулевым кодом — значит удачный возврат это 2xx/3xx.
const probeInside = (url) =>
  execFileSync(
    'podman',
    ['exec', 'grafana', 'wget', '-q', '-O', '-', '--timeout', String(WGET_TIMEOUT_S), url],
    { encoding: 'utf8', timeout: (WGET_TIMEOUT_S + 10) * 1000 },
  );

// Публикации на хосте. {{.Ports}} перечисляет и EXPOSE образа («8428/tcp» без стрелки) —
// это не публикация; фактическая привязка к хосту узнаётся по «->». Карта имя -> публикации.
function parsePublished() {
  const lines = sh(['ps', '--filter', 'network=monitoring', '--format', '{{.Names}} {{.Ports}}'])
    .split('\n').filter((l) => l.trim());
  const map = {};
  for (const line of lines) {
    const sp = line.indexOf(' ');
    const name = line.slice(0, sp);
    const pubs = [];
    for (const tok of line.slice(sp + 1).split(/[\s,]+/).filter(Boolean)) {
      const m = tok.match(/^(.+?):(\d+)->(\d+)\/(?:tcp|udp)$/);
      if (m) pubs.push({ bind: m[1], hostPort: +m[2], containerPort: +m[3] });
    }
    map[name] = pubs;
  }
  return map;
}
// Базовый URL до опубликованного сервиса: 0.0.0.0/[::] пробуем через 127.0.0.1 (с хоста
// доступно в любом случае), конкретный адрес — напрямую.
function publishedBase(map, name, containerPort) {
  const p = (map[name] || []).find((x) => x.containerPort === containerPort);
  if (!p) return null;
  const host = /^(0\.0\.0\.0|\[?::\]?)$/.test(p.bind) ? '127.0.0.1' : p.bind.replace(/^\[|\]$/g, '');
  return { url: `http://${host}:${p.hostPort}`, bind: p.bind, hostPort: p.hostPort };
}

for (const c of CHECKS) {
  try {
    const state = sh(['inspect', '--format', '{{.State.Status}}', c.name]);
    if (state !== 'running') throw new Error(`состояние «${state}»`);
    probeInside(c.url);
    record(c.name, c.url, true, 'HTTP 2xx');
  } catch (e) {
    record(c.name, c.url, false, firstLine(e));
  }
}

// Публикации на хосте (Grafana — дашборд, VM — приём метрик). Собираем один раз.
let published = {};
try {
  published = parsePublished();
} catch (e) {
  record('podman ps', '-', false, firstLine(e));
}

// Grafana — дашборд, опубликован на адрес из GRAFANA_BIND_ADDR.
const g = publishedBase(published, 'grafana', 3000);
if (!g) {
  record('grafana', 'grafana:3000', false, 'порт Grafana не опубликован');
} else {
  try {
    const res = await fetch(`${g.url}/api/health`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    record('grafana', `${g.url}/api/health`, res.ok, `HTTP ${res.status} (bind ${g.bind})`);
  } catch (e) {
    record('grafana', `${g.url}/api/health`, false, firstLine(e));
  }
}

// Приём метрик в VM (порт опубликован на адрес из VM_WRITE_ADDR).
// 1) /api/v1/write должен обслуживаться: пустое тело даёт 400 = «слушает и разбирает»,
//    а не connection refused. 2) реальная запись plaintext-протоколом через
//    /api/v1/import/prometheus (то же слушание) — ожидаем 204. Пишем sentinel-метрику
//    monitoring_smoke_write_check (одна серия, старуется по ретеншену).
const vm = publishedBase(published, 'victoria-metrics', 8428);
if (!vm) {
  record('vm write', 'victoria-metrics:8428', false, 'порт VM не опубликован (VM_WRITE_ADDR пуст?)');
} else {
  try {
    const r = await fetch(`${vm.url}/api/v1/write`, { method: 'POST', body: '', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    const served = r.status === 204 || r.status === 400;
    record('vm /api/v1/write', `${vm.url}/api/v1/write`, served, `HTTP ${r.status} (bind ${vm.bind})`);
  } catch (e) {
    record('vm /api/v1/write', `${vm.url}/api/v1/write`, false, firstLine(e));
  }
  try {
    const line = `monitoring_smoke_write_check{job="smoke"} 1 ${Date.now()}\n`;
    const r = await fetch(`${vm.url}/api/v1/import/prometheus`, { method: 'POST', body: line, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    record('vm write', `${vm.url}/api/v1/import/prometheus`, r.status === 204, r.status === 204 ? 'HTTP 204 (запись принята)' : `HTTP ${r.status}`);
  } catch (e) {
    record('vm write', `${vm.url}/api/v1/import/prometheus`, false, firstLine(e));
  }
}

// Запрос логов из VL (порт опубликован на адрес из VLOGS_QUERY_ADDR — тот же механизм,
// что у порта VM). Проба двойная, как у VM: /health с ХОСТА подтверждает саму публикацию
// (маршрут хост → контейнер есть, VL слушает на внешнем интерфейсе), а заведомо битый
// LogsQL-запрос подтверждает, что эндпоинт на месте и запросы разбирает — 400 здесь значит
// «принял и отверг пустой запрос», а не «сломано».
// Проверено на хосте 2026-12-24: `query=*` → 200 (тело пустое — логов в базе нет), пустой
// `query` → 400 «`query` arg cannot be empty». На содержимое базы пробу не строим:
// источников логов в стенде пока нет, и 200 с пустым ответом ничего не доказывает.
const vl = publishedBase(published, 'victorialogs', 9428);
if (!vl) {
  record('vlogs health', 'victorialogs:9428', false, 'порт VL не опубликован (VLOGS_QUERY_ADDR пуст?)');
} else {
  try {
    const res = await fetch(`${vl.url}/health`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    record('vlogs health', `${vl.url}/health`, res.ok, `HTTP ${res.status} (bind ${vl.bind})`);
  } catch (e) {
    record('vlogs health', `${vl.url}/health`, false, firstLine(e));
  }
  try {
    const res = await fetch(`${vl.url}/select/logsql/query?query=`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    record('vlogs query', `${vl.url}/select/logsql/query`, res.status === 400,
      res.status === 400 ? 'HTTP 400 (эндпоинт на месте, пустой запрос отвергнут)' : `HTTP ${res.status} (ожидаем 400 на пустом запросе)`);
  } catch (e) {
    record('vlogs query', `${vl.url}/select/logsql/query`, false, firstLine(e));
  }
}

// Сквозная проверка цепочки grafana -> blackbox -> VM (изнутри сети).
try {
  const body = probeInside(E2E_URL);
  const ok = /probe_success[^}]*?\b1\b/.test(body);
  record('probe vm', E2E_URL, ok, ok ? 'probe_success=1' : 'probe_success != 1');
} catch (e) {
  record('probe vm', E2E_URL, false, firstLine(e));
}

// Декларировано публиковать ровно эти сервисы; любой другой «->» — случайная утечка порта.
// Список = «порт опубликован по умолчанию»: при пустом VM_WRITE_ADDR/VLOGS_QUERY_ADDR
// соответствующая проба выше сама пишет FAIL («порт не опубликован»), а этот набор
// менять не нужно — отсутствие публикации утечкой не считается.
const EXPECTED_PUBLISHED = new Set(['grafana', 'victoria-metrics', 'victorialogs']);
const publishers = Object.entries(published).filter(([, ps]) => ps.length > 0).map(([n]) => n);
const unexpected = publishers.filter((n) => !EXPECTED_PUBLISHED.has(n));
record('published set', 'podman ps', unexpected.length === 0,
  unexpected.length ? `неожиданная публикация: ${unexpected.join(', ')}` : `публикуют: ${publishers.join(', ') || 'никто'}`);

const w = Math.max(...rows.map((r) => r[0].length));
for (const [name, target, status, detail] of rows) {
  console.log(`${status.padEnd(5)} ${name.padEnd(w)}  ${detail}${status === 'FAIL' ? `  (${target})` : ''}`);
}
console.log(`\nИтог: ${failed ? `${failed} проблем(а)` : 'стенд жив'}.`);
process.exit(failed ? 1 : 0);
