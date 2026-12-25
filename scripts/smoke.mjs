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
import dgram from 'node:dgram';

const FETCH_TIMEOUT_MS = 10000; // первый старт Grafana на флеш-носителе бывает медленным
const WGET_TIMEOUT_S = 5;

// Пути health-эндпоинтов. Если что-то из них отдаст 404 — сверьте с `podman logs <имя>`:
// набор эндпоинтов у VictoriaLogs менялся между версиями.
const CHECKS = [
  { name: 'victoria-metrics', url: 'http://victoria-metrics:8428/-/healthy' },
  { name: 'victorialogs', url: 'http://victorialogs:9428/health' },
  { name: 'blackbox', url: 'http://blackbox:9115/-/healthy' },
  // snmp_exporter — тот же exporter-toolkit, что у blackbox, поэтому /-/healthy у него
  // тоже есть. 404 здесь означает не «сервис мёртв», а другую версию: сверьте с
  // `podman logs snmp-exporter` и поправьте путь, а не глушите проверку.
  { name: 'snmp-exporter', url: 'http://snmp-exporter:9116/-/healthy' },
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// UDP-отправка одного датаграммы (syslog по udp).
function sendUdp(host, port, buf) {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    const done = (err) => { sock.close(); err ? reject(err) : resolve(); };
    sock.once('error', (e) => done(e));
    sock.send(buf, port, host, (err) => done(err));
  });
}

// RFC3164: «<PRI>Месяц День Время Хост Тег: текст». Года и часового пояса в формате нет —
// их VictoriaLogs разбирает в таймзоне из VLOGS_SYSLOG_TZ (в таймзоне контейнера, если
// флаг не задан), поэтому время здесь ставится UTC и пустой VLOGS_SYSLOG_TZ ему соответствует.
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function rfc3164(text) {
  const d = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, ' '); // RFC3164 дополняет день пробелом
  return `<14>${MONTHS[d.getUTCMonth()]} ${day} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:` +
    `${p2(d.getUTCSeconds())} smoke-host smoke[${process.pid}]: ${text}\n`;
}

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
      const m = tok.match(/^(.+?):(\d+)->(\d+)\/(tcp|udp)$/);
      // proto нужен отдельно: у VL один и тот же контейнерный порт 6514 опубликован и в udp,
      // и в tcp, а проба syslog стучится именно в udp-строку.
      if (m) pubs.push({ bind: m[1], hostPort: +m[2], containerPort: +m[3], proto: m[4] });
    }
    map[name] = pubs;
  }
  return map;
}
// Базовый адрес до публикации: 0.0.0.0/[::] пробуем через 127.0.0.1 (с хоста доступно в
// любом случае), конкретный адрес — напрямую.
const bindHost = (bind) =>
  (/^(0\.0\.0\.0|\[?::\]?)$/.test(bind) ? '127.0.0.1' : bind.replace(/^\[|\]$/g, ''));

function publishedBase(map, name, containerPort, proto = 'tcp') {
  const p = (map[name] || []).find((x) => x.containerPort === containerPort && x.proto === proto);
  if (!p) return null;
  const host = bindHost(p.bind);
  return { url: `http://${host}:${p.hostPort}`, bind: p.bind, hostPort: p.hostPort, host };
}

// Почему публикации нет. Карта строится по `podman ps`, то есть по ЗАПУЩЕННЫМ контейнерам,
// и три разных отказа выглядят в ней одинаково: контейнера нет вовсе, контейнер есть, но
// не запущен, и «запускается, но порт не опубликован». Чинят их в разных местах, поэтому
// про причину спрашиваем у podman, а не угадываем по адресу в host.env.
// Повод — прогон 2026-12-25: стенд не поднялся из-за отсутствующего секрета, а строка
// «порт VM не опубликован (VM_WRITE_ADDR пуст?)» уводила искать в host.env то, что там
// как раз было в порядке.
function missingPublication(name, containerPort, proto = 'tcp') {
  let status;
  try {
    status = sh(['inspect', '--format', '{{.State.Status}}', name]);
  } catch {
    return `контейнер «${name}» не существует — юнит не поднят или контейнер умер сразу после старта (bash scripts/status.sh, журнал: journalctl --user -u <юнит>.service)`;
  }
  if (status !== 'running') return `контейнер «${name}» в состоянии «${status}» — публикаций у не запущенного контейнера нет по определению`;
  return `порт ${containerPort}${proto === 'udp' ? '/udp' : ''} не опубликован — адрес публикации пуст или не совпадает (host.env)`;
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
  record('grafana', 'grafana:3000', false, missingPublication('grafana', 3000));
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
  record('vm write', 'victoria-metrics:8428', false, missingPublication('victoria-metrics', 8428));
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
  record('vlogs health', 'victorialogs:9428', false, missingPublication('victorialogs', 9428));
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

// Приём syslog в VL — сквозная проверка, а не «порт отвечает»: отправляем RFC3164-сообщение
// на опубликованный udp-порт и читаем его обратно тем же select/logsql/query, которым
// проверили эндпоинт выше. Доказывает всю цепочку: публикация порта → разбор syslog →
// индексация → выдача по запросу. В базе от каждого прогона остаётся одна строка-сентинел
// (у логов ретеншен VLOGS_RETENTION), это осознанно — как sentinel-метрика в VM.
const syslogPub = publishedBase(published, 'victorialogs', 6514, 'udp');
if (!syslogPub) {
  record('vlogs syslog', 'victorialogs:6514/udp', false, missingPublication('victorialogs', 6514, 'udp'));
} else if (!vl) {
  record('vlogs syslog', 'victorialogs:6514/udp', false, 'нечем прочитать результат: порт запросов VL не опубликован');
} else {
  const token = `smoke-${Date.now()}`;
  try {
    await sendUdp(syslogPub.host, syslogPub.hostPort, Buffer.from(rfc3164(token)));
    let readBack = '';
    for (let attempt = 0; attempt < 5 && !readBack.includes(token); attempt++) {
      await sleep(1000); // VL индексирует быстро, но не мгновенно
      const res = await fetch(`${vl.url}/select/logsql/query?query=${encodeURIComponent(token)}`,
        { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      readBack = res.ok ? await res.text() : `HTTP ${res.status}`;
    }
    const ok = readBack.includes(token);
    record('vlogs syslog', `${syslogPub.bind}:${syslogPub.hostPort}/udp → select`, ok,
      ok ? `${token} дошёл и прочитан из базы`
         : `${token} не вернулся из запроса (${readBack.slice(0, 60) || 'пусто'})`);
  } catch (e) {
    record('vlogs syslog', `${syslogPub.bind}:${syslogPub.hostPort}/udp`, false, firstLine(e));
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
