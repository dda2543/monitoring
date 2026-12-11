#!/usr/bin/env node
// smoke.mjs — проверка живости установленного стенда, с хоста, без лишних прав.
//
// Порт VM/VL/blackbox на хосте не опубликован (так задумано), поэтому обращаемся к ним
// по внутреннему IP сети monitoring — маршрут к ней у хоста есть по умолчанию.
// Плюс одна сквозная проба: blackbox должен успешно пробить VictoriaMetrics.
//
// Запуск на хосте со стендом: node scripts/smoke.mjs
// Требуется: podman в PATH, node >= 18.

import { execFileSync } from 'node:child_process';

const TIMEOUT_MS = 5000;
const PROBE_TIMEOUT_MS = 10000;

// Пути health-эндпоинтов. Если что-то из них отдаст 404 — сверьте с `podman logs <имя>`:
// набор эндпоинтов у VictoriaLogs менялся между версиями.
const CHECKS = [
  { name: 'victoria-metrics', path: '/-/healthy' },
  { name: 'victorialogs', path: '/health' },
  { name: 'blackbox', path: '/-/healthy' },
  { name: 'grafana', path: '/api/health', viaHost: '127.0.0.1:3000' },
];

const sh = (args) => execFileSync('podman', args, { encoding: 'utf8' }).trim();

try {
  execFileSync('podman', ['--version'], { stdio: 'ignore' });
} catch {
  console.error('podman не найден в PATH. smoke.mjs запускают на хосте, где стоит стенд, — не в контейнере агента.');
  process.exit(2);
}
const ipOf = (name) =>
  sh(['inspect', '--format', '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}', name])
    .split(' ')[0];

const rows = [];
let failed = 0;
const record = (name, target, ok, detail) => {
  if (!ok) failed++;
  rows.push([name, target, ok ? 'OK' : 'FAIL', detail]);
};

for (const c of CHECKS) {
  let target = '-';
  try {
    const state = sh(['inspect', '--format', '{{.State.Status}}', c.name]);
    if (state !== 'running') throw new Error(`состояние «${state}»`);
    const ip = c.viaHost ? c.viaHost : `${ipOf(c.name)}:${c.name === 'victorialogs' ? 9428 : c.name === 'blackbox' ? 9115 : 8428}`;
    target = `http://${ip}${c.path}`;
    const res = await fetch(target, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    record(c.name, target, res.ok, `HTTP ${res.status}`);
  } catch (e) {
    record(c.name, target, false, e.message ?? String(e));
  }
}

// Сквозная проверка цепочки VM -> blackbox -> VM.
try {
  const ip = ipOf('blackbox');
  const url = `http://${ip}:9115/probe?target=victoria-metrics:8428&module=tcp_connect`;
  const body = await (await fetch(url, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) })).text();
  const ok = /probe_success[^}]*?\b1\b/.test(body);
  record('probe vm', url, ok, ok ? 'probe_success=1' : 'probe_success != 1');
} catch (e) {
  record('probe vm', '-', false, e.message ?? String(e));
}

// Runtime-проверка того, что декларировано в манифестах: наружу не должно слушать ничего.
try {
  const lines = sh(['ps', '--filter', 'network=monitoring', '--format', '{{.Names}} {{.Ports}}'])
    .split('\n').filter((l) => l.trim());
  const exposed = lines.filter((l) => l.trim().split(/\s+/).length > 1 && !/\b127\.0\.0\.1:/.test(l));
  record('no public ports', 'podman ps', exposed.length === 0,
    exposed.length ? `опубликовано не на loopback: ${exposed.join(' | ')}` : 'только loopback');
} catch (e) {
  record('no public ports', '-', false, e.message ?? String(e));
}

const w = Math.max(...rows.map((r) => r[0].length));
for (const [name, target, status, detail] of rows) {
  console.log(`${status.padEnd(5)} ${name.padEnd(w)}  ${detail}${status === 'FAIL' ? `  (${target})` : ''}`);
}
console.log(`\nИтог: ${failed ? `${failed} проблем(а)` : 'стенд жив'}.`);
process.exit(failed ? 1 : 0);
