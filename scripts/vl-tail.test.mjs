// Тесты чистой части vl-tail.mjs: сборка LogsQL, разбор NDJSON и форматирование. Опрос
// самой VL требует хоста со стендом (`podman exec grafana wget`), поэтому main() и транспорт
// в модуле отделены от разбора — здесь проверяется только разбор.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeSince,
  fieldValue,
  buildFilter,
  buildTailQuery,
  buildSendersQuery,
  parseNdjson,
  timeMs,
  fmtTime,
  formatRow,
  formatRawRow,
  summarizeSenders,
  formatSenders,
  parseArgs,
} from './vl-tail.mjs';

const BASE = { since: '24h', hosts: [], levels: [], fields: [] };

test('normalizeSince: единицы времени проходят, текст — нет', () => {
  assert.equal(normalizeSince('30m'), '30m');
  assert.equal(normalizeSince('7d'), '7d');
  assert.throws(() => normalizeSince('сутки'), /--since/);
  assert.throws(() => normalizeSince('24'), /--since/);
  assert.throws(() => normalizeSince(''), /--since/);
});

test('fieldValue: голое слово, кавычки при пробеле, экранирование кавычки', () => {
  assert.equal(fieldValue('router'), 'router');
  assert.equal(fieldValue('198.51.100.7'), '198.51.100.7');
  assert.equal(fieldValue('rule added'), '"rule added"');
  assert.equal(fieldValue('скажи "привет"'), '"скажи \\"привет\\""');
  assert.throws(() => fieldValue(''), /пустое значение/);
});

test('buildFilter: по умолчанию только окно', () => {
  assert.equal(buildFilter(BASE), '_time:24h');
});

test('buildFilter: одно значение — голое, несколько — скобки через OR', () => {
  assert.equal(buildFilter({ ...BASE, hosts: ['router'] }), '_time:24h AND hostname:router');
  assert.equal(
    buildFilter({ ...BASE, levels: ['error', 'warning'] }),
    '_time:24h AND level:(error OR warning)',
  );
});

test('buildFilter: порядок частей и все фильтры разом', () => {
  const q = buildFilter({
    since: '7d',
    hosts: ['router'],
    levels: ['error'],
    fields: [['proc_id', 'adlist']],
    noLevel: true,
    grep: 'timeout connecting',
    re: 'ad.*list',
    ql: 'remote_ip:198.51.100.7',
  });
  assert.equal(
    q,
    '_time:7d AND hostname:router AND level:error AND proc_id:adlist AND NOT level:* ' +
      'AND _msg:~"(?i)timeout connecting" AND _msg:~"ad.*list" AND (remote_ip:198.51.100.7)',
  );
});

test('buildFilter: регулярка --re всегда в кавычках — в голом виде LogsQL её не читает', () => {
  // `*` не входит в «безопасные» символы значения, поэтому кавычки включаются сами собой
  assert.equal(buildFilter({ ...BASE, re: 'ad.*list' }), '_time:24h AND _msg:~"ad.*list"');
});

test('buildFilter: --grep экранирует метасимволы ищет подстрокой без регистра', () => {
  // «adlist+» в вводе пользователя — это плюс в тексте, а не квантификатор RE2
  assert.equal(buildFilter({ ...BASE, grep: 'adlist+' }), '_time:24h AND _msg:~"(?i)adlist\\+"');
});

test('buildFilter: пользовательский --ql берётся в скобки, чтобы не разъезжался И', () => {
  assert.equal(
    buildFilter({ ...BASE, ql: 'hostname:a OR hostname:b' }),
    '_time:24h AND (hostname:a OR hostname:b)',
  );
});

test('buildTailQuery: сортировка от новых к старым и лимит', () => {
  assert.equal(buildTailQuery(BASE), '_time:24h | sort by (_time) desc | limit 50');
  assert.equal(buildTailQuery({ ...BASE, limit: 5 }), '_time:24h | sort by (_time) desc | limit 5');
});

test('buildSendersQuery: группировка по отправителю и уровню с границами', () => {
  assert.equal(
    buildSendersQuery(BASE),
    '_time:24h | stats by (hostname, level) count() as n, min(_time) as first_seen, ' +
      'max(_time) as last_seen | sort by (n) desc | limit 200',
  );
});

test('parseNdjson: пустое тело — не ошибка, это ноль строк', () => {
  assert.deepEqual(parseNdjson(''), []);
  assert.deepEqual(parseNdjson('\n\n'), []);
  assert.deepEqual(parseNdjson(undefined), []);
});

test('parseNdjson: строки разбираются пообъектно', () => {
  const rows = parseNdjson('{"_time":"2026-12-25T12:17:16.099Z","_msg":"a"}\n{"_time":"2026-12-25T12:17:17Z","_msg":"b"}\n');
  assert.equal(rows.length, 2);
  assert.equal(rows[0]._msg, 'a');
});

test('parseNdjson: HTML или битая строка отличаются от пустой базы', () => {
  assert.throws(() => parseNdjson('<html>502 Bad Gateway</html>'), /ответ не NDJSON/);
  assert.throws(() => parseNdjson('{"_msg":"ok"}\nне json\n'), /строка ответа не JSON/);
});

test('timeMs и fmtTime: дробная часть разного размера сравниваются и печатаются ровно', () => {
  // VL отдаёт `.099Z`, `.144764181Z` и вовсе без дроби — сравнение строк тут врёт
  assert.ok(timeMs('2026-12-25T12:17:16.099Z') < timeMs('2026-12-25T12:17:16.2Z'));
  assert.equal(fmtTime('2026-12-24T17:57:51.144764181Z'), '2026-12-24T17:57:51Z');
  assert.equal(fmtTime('2026-12-25T12:17:16Z'), '2026-12-25T12:17:16Z');
  assert.equal(timeMs('не дата'), 0);
});

test('formatRow: колонки, уровень и имя процесса', () => {
  const line = formatRow({
    _time: '2026-12-25T12:17:16.099Z',
    level: 'error',
    hostname: 'router',
    proc_id: 'adlist',
    _msg: 'http client error: timeout connecting',
    _stream: '{hostname="router"}',
  });
  // Колонки заданы шириной, а не одним пробелом: вывод пересылают текстом, и «поехавшая»
  // колонка читается как испорченный лог. Ожидание собрано из тех же ширин, чтобы правка
  // имени в примере не ломала тест, когда формат не менялся.
  assert.equal(
    line,
    `2026-12-25T12:17:16Z  ${'error'.padEnd(7)}  ${'router'.padEnd(16)}  ${'adlist'.padEnd(12)}  ` +
      'http client error: timeout connecting',
  );
  assert.ok(!line.includes('_stream'));
});

test('formatRow: без level и без процесса — прочерки, а не пустые колонки', () => {
  const line = formatRow({ _time: '2026-12-25T12:17:16Z', hostname: 'r', _msg: 'm' });
  assert.equal(line, `2026-12-25T12:17:16Z  ${'—'.padEnd(7)}  ${'r'.padEnd(16)}  ${''.padEnd(12)}  m`);
});

test('formatRow: имя процесса у RouterOS то в proc_id, то в app_name', () => {
  assert.match(formatRow({ _time: 'x', hostname: 'r', app_name: 'nat', _msg: 'm' }), /\bnat\b/);
  assert.match(formatRow({ _time: 'x', hostname: 'r', proc_id: 'adlist', _msg: 'm' }), /\badlist\b/);
});

test('formatRow: сообщение обрезается, --full не обрезает', () => {
  const long = { _time: '2026-12-25T12:17:16Z', hostname: 'r', _msg: 'д'.repeat(400) };
  assert.ok(formatRow(long).length < 250);
  assert.ok(formatRow(long, { full: true }).includes('д'.repeat(400)));
});

test('formatRawRow: печатает кадр целиком, по полям по алфавиту', () => {
  const line = formatRawRow({ _msg: 'm', _stream: '{hostname="r"}', hostname: 'r' });
  assert.equal(line, '_msg=m _stream={hostname="r"} hostname=r');
});

test('summarizeSenders: уровни одного отправителя схлопываются в одну строку', () => {
  const rows = [
    { hostname: 'r', level: 'error', n: '5', first_seen: '2026-12-24T20:16:31Z', last_seen: '2026-12-25T12:17:16Z' },
    { hostname: 'r', n: '16989', first_seen: '2026-12-24T17:00:00Z', last_seen: '2026-12-24T17:57:51Z' },
    { hostname: 'a', level: 'info', n: '9', first_seen: '2026-12-25T05:00:00Z', last_seen: '2026-12-25T05:29:07Z' },
  ];
  const s = summarizeSenders(rows);
  assert.deepEqual(s.map((x) => x.host), ['r', 'a'], 'сортировка по числу строк');
  assert.equal(s[0].n, 16994);
  assert.equal(s[0].last, timeMs('2026-12-25T12:17:16Z'), 'граница — максимум по всем группам отправителя');
  assert.equal(s[0].levels.get('(без level)'), 16989);
});

test('formatSenders: пусто показано пустотой, а не нулём отправителей', () => {
  assert.match(formatSenders([]).join('\n'), /никто: в окне нет ни одной строки/);
});

test('formatSenders: hostname-выглядит-как-адрес помечен, возраст посчитан', () => {
  const now = Date.parse('2026-12-25T12:00:00Z');
  const text = formatSenders(
    [
      { hostname: 'router', level: 'error', n: '5', first_seen: '2026-12-25T11:00:00Z', last_seen: '2026-12-25T11:30:00Z' },
      { hostname: '198.51.100.7', n: '16989', first_seen: '2026-12-24T17:00:00Z', last_seen: '2026-12-24T17:57:51Z' },
    ],
    { now },
  ).join('\n');
  assert.match(text, /router\s+5 строк\s+error 5\s+\|\s+последняя 2026-12-25T11:30:00Z \(30 мин назад\)/);
  assert.match(text, /↳ hostname — адрес/);
  assert.match(text, /всего строк: 16994, отправителей: 2/);
});

test('parseArgs: флаги, повторимые флаги и режимы', () => {
  const { opts, mode } = parseArgs([
    '--since', '6h', '--host', 'a', '--host', 'b', '--level', 'error',
    '--field', 'proc_id=adlist', '--grep', 'timeout', '--limit', '200', '--raw',
  ]);
  assert.equal(mode, 'tail');
  assert.equal(opts.since, '6h');
  assert.deepEqual(opts.hosts, ['a', 'b']);
  assert.deepEqual(opts.fields, [['proc_id', 'adlist']]);
  assert.equal(opts.limit, 200);
  assert.equal(opts.raw, true);
  assert.equal(parseArgs(['--senders']).mode, 'senders');
  assert.equal(parseArgs(['--follow']).mode, 'follow');
});

test('parseArgs: вид --флаг=значение', () => {
  const { opts } = parseArgs(['--since=7d', '--level=warning', '--no-level']);
  assert.equal(opts.since, '7d');
  assert.deepEqual(opts.levels, ['warning']);
  assert.equal(opts.noLevel, true);
});

test('parseArgs: на бреде бросает, а не молча игнорирует', () => {
  assert.throws(() => parseArgs(['--levle', 'error']), /не знаю флаг/);
  assert.throws(() => parseArgs(['--field', 'proc_id']), /ждёт вид k=v/);
  assert.throws(() => parseArgs(['--limit', 'много']), /натуральное/);
  assert.throws(() => parseArgs(['--every', '1']), /не меньше 5/);
  assert.throws(() => parseArgs(['--host']), /не задано значение/);
  assert.throws(() => parseArgs(['--since', 'вчера']), /--since/);
});

test('parseArgs: непривычный уровень — подсказка, но не отказ', () => {
  const errors = [];
  const real = console.error;
  console.error = (m) => errors.push(m);
  try {
    assert.deepEqual(parseArgs(['--level', 'erronous']).opts.levels, ['erronous']);
  } finally {
    console.error = real;
  }
  assert.match(errors.join('\n'), /не из типичных для syslog/);
});
