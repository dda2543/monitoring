// Тесты чистой части metrics-inventory.mjs. Сам опрос VM требует хоста со стендом,
// поэтому в модуле main() отделён от разбора — здесь проверяется только разбор.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  parseWgetJson,
  groupMetricNames,
  formatNamesSection,
  formatVectorSection,
  formatTargetsSection,
  buildReport,
  withRetry,
} from './metrics-inventory.mjs';

test('parseWgetJson: обычный ответ VM', () => {
  assert.deepEqual(parseWgetJson('{"status":"success","data":["up","probe_success"]}'), ['up', 'probe_success']);
});

test('parseWgetJson: пустой ответ — ошибка, а не пустой список', () => {
  assert.throws(() => parseWgetJson(''), /пустой ответ/);
  assert.throws(() => parseWgetJson(undefined), /пустой ответ/);
});

test('parseWgetJson: HTML вместо JSON отличается от пустой базы', () => {
  assert.throws(() => parseWgetJson('<html><body>502 Bad Gateway</body></html>'), /ответ не JSON/);
});

test('parseWgetJson: статус error из API', () => {
  assert.throws(
    () => parseWgetJson('{"status":"error","error":"cannot parse query"}'),
    /статус «error»: cannot parse query/,
  );
});

test('groupMetricNames: по первому сегменту, крупные группы сверху', () => {
  const groups = groupMetricNames(['vm_a', 'vm_b', 'process_cpu', 'up']);
  assert.deepEqual(groups, [['vm', ['vm_a', 'vm_b']], ['process', ['process_cpu']], ['без-префикса', ['up']]]);
});

test('groupMetricNames: дубликаты схлопываются', () => {
  assert.equal(groupMetricNames(['up', 'up', 'up']).length, 1);
});

test('formatNamesSection: пустая база видна как пустая', () => {
  assert.deepEqual(formatNamesSection([]), ['== МЕТРИКИ ==', '  пусто — база не вернула ни одного имени']);
});

test('formatNamesSection: подходящие по паттерну вынесены отдельно', () => {
  const text = formatNamesSection(['process_resident_memory_bytes', 'vm_free_disk_space_bytes', 'up']).join('\n');
  assert.match(text, /vm — 1/);
  assert.match(text, /process_resident_memory_bytes/);
  assert.match(text, /vm_free_disk_space_bytes/);
  assert.doesNotMatch(text, /^  up$/m); // «up» не про память и диск
});

test('formatNamesSection: имена проб перечислены явно, а не только счётом префикса', () => {
  const text = formatNamesSection([
    'probe_success', 'probe_duration_seconds', 'probe_ip_protocol',
    'blackbox_prober_registry', 'up', 'vm_free_disk_space_bytes',
  ]).join('\n');
  assert.match(text, /== ПРОБЫ \(probe_\*\/blackbox_\*\) — 4 ==/);
  for (const n of ['probe_duration_seconds', 'probe_ip_protocol', 'probe_success', 'blackbox_prober_registry']) {
    assert.match(text, new RegExp(`^  ${n}$`, 'm'));
  }
  assert.doesNotMatch(text, /^  up$/m); // «up» — не проба
});

test('formatVectorSection: метки в алфавитном порядке, значение как строка', () => {
  const data = { result: [{ metric: { instance: 'grafana:3000', job: 'probe_tcp_components' }, value: [1, '1'] }] };
  assert.deepEqual(formatVectorSection('probe_success', data), [
    '== probe_success (1) ==',
    '  probe_success{instance="grafana:3000", job="probe_tcp_components"} = 1',
  ]);
});

test('formatVectorSection: пусто — это «метрики в базе нет», а не тишина', () => {
  assert.match(formatVectorSection('up', { result: [] }).join('\n'), /метрики «up» в базе нет/);
});

test('formatTargetsSection: упавшая цель с причиной', () => {
  const data = {
    activeTargets: [
      { labels: { job: 'grafana', instance: 'grafana:3000' }, health: 'up' },
      { labels: { job: 'probe_tcp_components', instance: 'victorialogs:9428' }, health: 'down', lastError: 'connection refused' },
    ],
  };
  const text = formatTargetsSection(data).join('\n');
  assert.match(text, /up\s+grafana\/grafana:3000 health=up/);
  assert.match(text, /DOWN probe_tcp_components\/victorialogs:9428 health=down\s+ошибка: connection refused/);
});

test('formatTargetsSection: нет целей — сказано прямо', () => {
  assert.match(formatTargetsSection({}).join('\n'), /нет ни одной активной цели/);
});

test('buildReport: смешанные результаты и итог', () => {
  const report = buildReport([
    { title: 'МЕТРИКИ', ok: true, lines: ['== МЕТРИКИ (2) ==', '  up'] },
    { title: 'ЦЕЛИ', ok: false, error: 'wget: download timeout' },
  ]);
  assert.match(report, /== МЕТРИКИ \(2\) ==/);
  assert.match(report, /== ЦЕЛИ ==\s+НЕ ПОЛУЧЕНО: wget: download timeout/);
  assert.match(report, /FAIL ЦЕЛИ/);
  assert.match(report, /Не получено эндпоинтов: 1 из 2/);
});

test('buildReport: всё получено', () => {
  const report = buildReport([{ title: 'up', ok: true, lines: ['== up (1) =='] }]);
  assert.match(report, /Все эндпоинты отвечают/);
});

test('withRetry: сбой первой попытки — повтор доходит до результата', () => {
  let calls = 0;
  const slept = [];
  const fn = () => {
    calls += 1;
    if (calls < 3) throw Object.assign(new Error('spawnSync podman ETIMEDOUT'), { code: 'ETIMEDOUT' });
    return 'данные';
  };
  assert.equal(withRetry(fn, { retries: 2, backoffMs: 10, sleep: (ms) => slept.push(ms) }), 'данные');
  assert.equal(calls, 3);
  assert.deepEqual(slept, [10, 20]); // линейный backoff, без сна перед первой попыткой
});

test('withRetry: попытки кончились — летит последняя ошибка, спали ровно retries раз', () => {
  const slept = [];
  let calls = 0;
  assert.throws(
    () => withRetry(() => { calls += 1; throw new Error(`сбой ${calls}`); }, { retries: 1, backoffMs: 10, sleep: (ms) => slept.push(ms) }),
    /сбой 2/,
  );
  assert.equal(calls, 2);
  assert.deepEqual(slept, [10]);
});
