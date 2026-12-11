#!/usr/bin/env node
// smoke.mjs — проверка живости установленного стенда, с хоста, без лишних прав.
//
// Сеть monitoring — Internal=true: маршрута с хоста на IP контейнеров нет, так и задумано
// (изоляция, см. README). Поэтому health VM/VL/blackbox пробуются ИЗНУТРИ сети — через
// `podman exec grafana wget`: grafana — единственный образ стенда с wget внутри (alpine),
// остальные — scratch. Сама Grafana доступна напрямую на 127.0.0.1.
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

// Grafana — единственный сервис, опубликованный на хосте.
try {
  const res = await fetch('http://127.0.0.1:3000/api/health', {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  record('grafana', 'http://127.0.0.1:3000/api/health', res.ok, `HTTP ${res.status}`);
} catch (e) {
  record('grafana', 'http://127.0.0.1:3000/api/health', false, firstLine(e));
}

// Сквозная проверка цепочки grafana -> blackbox -> VM.
try {
  const body = probeInside(E2E_URL);
  const ok = /probe_success[^}]*?\b1\b/.test(body);
  record('probe vm', E2E_URL, ok, ok ? 'probe_success=1' : 'probe_success != 1');
} catch (e) {
  record('probe vm', E2E_URL, false, firstLine(e));
}

// Runtime-проверка того, что декларировано в манифестах: наружу не должно слушать ничего.
// {{.Ports}} перечисляет и EXPOSE образа («8428/tcp» без стрелки) — это не публикация;
// фактическая привязка к хосту узнаётся по «->».
try {
  const lines = sh(['ps', '--filter', 'network=monitoring', '--format', '{{.Names}} {{.Ports}}'])
    .split('\n').filter((l) => l.trim());
  const exposed = lines.filter((l) => l.includes('->') && !/\b127\.0\.0\.1:\d+->/.test(l));
  record('no public ports', 'podman ps', exposed.length === 0,
    exposed.length ? `опубликовано не на loopback: ${exposed.join(' | ')}` : 'только loopback');
} catch (e) {
  record('no public ports', '-', false, firstLine(e));
}

const w = Math.max(...rows.map((r) => r[0].length));
for (const [name, target, status, detail] of rows) {
  console.log(`${status.padEnd(5)} ${name.padEnd(w)}  ${detail}${status === 'FAIL' ? `  (${target})` : ''}`);
}
console.log(`\nИтог: ${failed ? `${failed} проблем(а)` : 'стенд жив'}.`);
process.exit(failed ? 1 : 0);
