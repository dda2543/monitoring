#!/usr/bin/env node
// vl-tail.mjs — просмотр логов VictoriaLogs с хоста: «что приехало и когда».
//
// Зачем. Дашборд «Логи» показывает картину выбранного окна, и когда потока на нём не
// видно, по дашборду не понять, чего не хватает — окна, фильтра, самого отправителя или
// всего сразу. У скрипта два режима, которые ровно это и разделяют: список строк
// («что приехало») и `--senders` («кто вообще шлёт, сколько и когда в последний раз»).
// Пустой результат — НЕ ошибка: у запроса может не быть данных, и сказать «пусто» честнее,
// чем упасть.
//
// Транспорт — `podman exec grafana wget`: сеть monitoring изолирована (Internal=true),
// маршрута с хоста на VL нет, и это мера изоляции, а не поломка; в образе Grafana есть
// busybox wget — тот же приём, что в smoke.mjs, vm-query.mjs и metrics-inventory.mjs.
// VictoriaLogs без авторизации, секретов скрипт не читает и не печатает.
//
// Ответ `select/logsql/query` — NDJSON (по объекту на строку), а не Prometheus-JSON,
// поэтому парсер здесь свой: parseWgetJson из metrics-inventory.mjs под логи не годится.
//
// Запуск на хосте со стендом:
//   node scripts/vl-tail.mjs                                   # последние 50 строк за сутки
//   node scripts/vl-tail.mjs --senders                         # кто шлёт и когда в последний раз
//   node scripts/vl-tail.mjs --host router --level error
//   node scripts/vl-tail.mjs --grep adlist --since 7d
//   node scripts/vl-tail.mjs --field proc_id=adlist --limit 200
//   node scripts/vl-tail.mjs --follow --host router        # смотреть, как приезжает
//   node scripts/vl-tail.mjs --ql 'hostname:router NOT level:*'   # свой фильтр
//   node scripts/vl-tail.mjs --dry-run                          # только собрать LogsQL
//
// busybox wget на HTTP >= 400 выходит с ненулевым кодом и тело ответа не печатает, так что
// «400» отсюда означает «LogsQL отвергнут», а его текст остаётся в Grafana (Explore) или в
// запросе, который напечатан выше: собирается он целиком из флагов, скрывать нечего.
//
// Все таймстемпы — UTC. Окно `--since` отсчитывается от «сейчас», догонять пропущенное не
// за чем: скрипт читает базу, а не накопитель.

import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { withRetry } from './metrics-inventory.mjs';

const VL = 'http://victorialogs:9428';
// Шире, чем health-проба в smoke.mjs: окно в сутки-неделю VL читает дольше, чем один
// пустой запрос. Дедлайн жёсткий и у wget, и у spawn — §5.
const WGET_TIMEOUT_S = 15;
const EXEC_MARGIN_S = 15;
const RETRIES = 1;

const DEFAULT_TAIL_LIMIT = 50;
// В «отправителях» групп по (hostname, level) больше, чем строк на экране, и обрезанный
// список отправителей хуже пустого: молча показать не всех — значит соврать про «никто не шлёт».
const DEFAULT_SENDERS_LIMIT = 200;
const MSG_WIDTH = 160;
// Типичные уровни syslog — только для того, чтобы поймать опечатку в --level. Ограничением
// не являются: устройство может прислать что угодно, и фильтр по незнакомому уровню законен.
const COMMON_LEVELS = new Set(['emerg', 'alert', 'crit', 'err', 'error', 'warning', 'warn', 'notice', 'info', 'debug']);

const USAGE = `vl-tail.mjs — просмотр логов VictoriaLogs с хоста

  node scripts/vl-tail.mjs [фильтры] [режим]

фильтры:
  --since 30m|24h|7d   окно от «сейчас» (по умолчанию 24h)
  --host <имя>         отправитель (поле hostname); повторимо
  --level <уровень>    error|warning|info|…; повторимо
  --no-level           только строки без level (отладочные темы приезжают без уровня)
  --field k=v          фильтр по любому полю: proc_id=adlist, app_name=nat; повторимо
  --grep <подстрока>   поиск в _msg без учёта регистра
  --re <регулярка>     то же регуляркой (RE2)
  --ql <LogsQL>        свой фильтр; добавляется И к остальным

режим и вывод:
  --limit N            сколько строк (по умолчанию ${DEFAULT_TAIL_LIMIT}; для --senders ${DEFAULT_SENDERS_LIMIT})
  --raw                печатать все поля кадра, включая _stream и _stream_id
  --full               не обрезать сообщение
  --senders            кто шлёт: число строк, уровни, последняя строка
  --follow             опрашивать каждые --every секунд и печатать новое (Ctrl-C для остановки)
  --every N            интервал --follow, с (по умолчанию 10)
  --dry-run            напечатать собранный LogsQL и выйти

примеры:
  node scripts/vl-tail.mjs --senders --since 7d
  node scripts/vl-tail.mjs --host router --level error --since 6h
  node scripts/vl-tail.mjs --follow --host router
`;

// ---------- чистая часть (покрыта тестом) ----------

// `--since` попадает в LogsQL как `_time:<значение>`, поэтому пропускаем только то, что
// разберёт VL: целое число с единицей. Произвольный текст здесь — дыра в запрос.
export function normalizeSince(value) {
  const v = String(value ?? '').trim();
  if (!/^\d+[smhdw]$/.test(v)) {
    throw new Error(`--since «${value}»: ждём число с единицей — 30m, 24h, 7d`);
  }
  return v;
}

// Значение поля в фильтре: голое слово либо строка в кавычках. Кавычки включаем, только
// если в значении есть что-то, что LogsQL прочитал бы как синтаксис (пробел, скобки,
// двоеточие) — иначе фильтр остаётся читаемым.
export function fieldValue(value) {
  const s = String(value ?? '');
  if (!s) throw new Error('пустое значение поля — фильтры вида --host/--field не принимают пустоту');
  if (/^[\w.@:+/-]+$/.test(s)) return s;
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

// --grep ищет подстроку, а не регулярку: пользователь вводит «adlist», а не «a.dlist».
// Кавычки внутри регулярки экранирует VL, нам довольно закрыть метасимволы RE2.
const escapeRe = (s) => String(s).replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');

// Один фильтр вида `поле:значение`; несколько значений одного поля — скобками через OR
// (проверено на живой VL: `hostname:(a OR b)` разбирается).
function fieldFilter(field, values) {
  const list = values.map(fieldValue);
  return list.length === 1 ? `${field}:${list[0]}` : `${field}:(${list.join(' OR ')})`;
}

// Фильтр — левая часть LogsQL, до первой `|`. Порядок фиксирован: окно, отправитель,
// уровни, поля, поиск, пользовательский фильтр; всё связывается И.
export function buildFilter(o) {
  const parts = [`_time:${normalizeSince(o.since)}`];
  if (o.hosts?.length) parts.push(fieldFilter('hostname', o.hosts));
  if (o.levels?.length) parts.push(fieldFilter('level', o.levels));
  for (const [k, v] of o.fields ?? []) parts.push(fieldFilter(k, [v]));
  if (o.noLevel) parts.push('NOT level:*');
  if (o.grep) parts.push(`_msg:~"(?i)${escapeRe(o.grep)}"`);
  if (o.re) parts.push(`_msg:~${fieldValue(o.re)}`);
  if (o.ql) parts.push(`(${o.ql})`);
  return parts.join(' AND ');
}

export function buildTailQuery(o) {
  const limit = o.limit ?? DEFAULT_TAIL_LIMIT;
  return `${buildFilter(o)} | sort by (_time) desc | limit ${limit}`;
}

// min/max по `_time` дают «первая и последняя строка» без второго запроса; группировка по
// уровню заодно показывает, чем именно живёт отправитель. Строки без level приходят в
// группу, где ключа `level` в ответе нет вовсе — это не пустая строка, проверено на VL.
export function buildSendersQuery(o) {
  const limit = o.limit ?? DEFAULT_SENDERS_LIMIT;
  return `${buildFilter(o)} | stats by (hostname, level) count() as n, ` +
    `min(_time) as first_seen, max(_time) as last_seen | sort by (n) desc | limit ${limit}`;
}

// NDJSON → объекты. Отдельно отличаем «база не вернула строк» (пустое тело, это не ошибка)
// от «пришёл не NDJSON» (прокси-заглушка, другой порт, HTML вместо логов).
export function parseNdjson(text) {
  const t = String(text ?? '').trim();
  if (!t) return [];
  if (t[0] !== '{' && t[0] !== '[') {
    throw new Error(`ответ не NDJSON (начинается с «${t.slice(0, 40)}») — проверьте, что VL отвечает на ${VL}`);
  }
  const rows = [];
  for (const line of t.split('\n')) {
    if (!line.trim()) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      throw new Error(`строка ответа не JSON: ${line.slice(0, 80)}`);
    }
    rows.push(row);
  }
  return rows;
}

// Таймстемпы VL приходят с разной долей дробной части (`.099Z`, `.144764181Z`, вовсе без
// неё) — сравнивать их строками нельзя, приводим к числу миллисекунд.
export const timeMs = (v) => {
  const ms = Date.parse(String(v ?? ''));
  return Number.isFinite(ms) ? ms : 0;
};

// К каноническому ISO 8601 в UTC: секунды, без дроби — в терминале дробные миллисекунды
// только мешают, а точность для «когда в последний раз» не нужна. Принимает и строку VL, и
// число миллисекунд: сводка отправителей хранит границы уже числами (см. summarizeSenders).
export function fmtTime(value) {
  const ms = typeof value === 'number' ? value : timeMs(value);
  if (!Number.isFinite(ms) || !ms) return String(value ?? '?');
  return new Date(ms).toISOString().slice(0, 19) + 'Z';
}

const clip = (s, n) => {
  const str = String(s ?? '');
  return str.length > n ? `${str.slice(0, n - 1)}…` : str;
};

// Имя процесса у RouterOS лежит то в `proc_id`, то в `app_name` (adlist приезжает в одном,
// «rule added by …» — в другом), поэтому колонка собирает оба.
const procOf = (row) => row.proc_id || row.app_name || '';

// Одна строка вывода. Колонки фиксированные: вывод пересылают текстом, и «поехавшая»
// колонка читается как испорченный лог.
export function formatRow(row, { full = false } = {}) {
  if (row._msg === undefined && row.n !== undefined) {
    // stats-ответ в режиме строк неожидан, но печатать его надо, а не молчать
    return Object.entries(row).map(([k, v]) => `${k}=${v}`).join(' ');
  }
  const level = row.level || '—';
  const host = clip(row.hostname || '(без hostname)', 24);
  const proc = clip(procOf(row), 14);
  const msg = full ? String(row._msg ?? '') : clip(row._msg ?? '', MSG_WIDTH);
  return `${fmtTime(row._time)}  ${level.padEnd(7)}  ${host.padEnd(16)}  ${proc.padEnd(12)}  ${msg}`;
}

// `--raw` — весь кадр как есть, включая `_stream` и `_stream_id`: по набору полей сверяют,
// что у отправителя вообще есть (панель показывает ровно этот набор, и лишнее поле в кадре
// — лишняя колонка в Grafana).
export function formatRawRow(row) {
  return Object.entries(row)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${String(v).slice(0, 120)}`)
    .join(' ');
}

// Строки `--raw` печатаем все поля, в остальных случаях — только содержательные:
// _stream/_stream_id засоряют вывод и ничего не объясняют человеку.
export function formatRows(rows, { raw = false, full = false } = {}) {
  return rows.map((r) => (raw ? formatRawRow(r) : formatRow(r, { full })));
}

// Сводка «кто шлёт» из групп (hostname, level).
export function summarizeSenders(rows) {
  const by = new Map();
  for (const r of rows) {
    const host = r.hostname || '(без hostname)';
    if (!by.has(host)) by.set(host, { host, n: 0, levels: new Map(), first: 0, last: 0 });
    const e = by.get(host);
    const c = Number(r.n) || 0;
    e.n += c;
    const level = r.level || '(без level)';
    e.levels.set(level, (e.levels.get(level) ?? 0) + c);
    e.first = e.first ? Math.min(e.first, timeMs(r.first_seen)) : timeMs(r.first_seen);
    e.last = Math.max(e.last, timeMs(r.last_seen));
  }
  return [...by.values()].sort((a, b) => b.n - a.n);
}

const IPv4 = /^\d{1,3}(\.\d{1,3}){3}$/;

// «Молчит 3 ч» — тот ответ, ради которого режим и существует: число строк за окно само
// по себе не отличает тихий поток от умершего.
function humanAge(ms, now) {
  const min = Math.max(0, Math.round((now - ms) / 60000));
  if (min < 1) return 'только что';
  if (min < 60) return `${min} мин назад`;
  const h = Math.floor(min / 60);
  if (h < 48) return `${h} ч ${min % 60} мин назад`;
  return `${Math.floor(h / 24)} сут назад`;
}

export function formatSenders(rows, { now = Date.now() } = {}) {
  const senders = summarizeSenders(rows);
  if (!senders.length) return ['  никто: в окне нет ни одной строки', '', '  Проверьте окно (--since 7d) и то, что syslog устройства доходит до порта приёма.'];
  const width = Math.max(...senders.map((s) => s.host.length));
  const lines = [];
  for (const s of senders) {
    const levels = [...s.levels.entries()].sort((a, b) => b[1] - a[1]).map(([l, c]) => `${l} ${c}`).join(', ');
    lines.push(
      `  ${s.host.padEnd(width)}  ${String(s.n).padStart(6)} строк  ${levels}` +
        `  |  последняя ${fmtTime(s.last)} (${humanAge(s.last, now)})`,
    );
    // Отправитель, подписанный адресом, — это обычно ОН ЖЕ, но из строк, приехавших до того,
    // как у него появилось имя. Без этой пометки два отправителя выглядят двумя устройствами.
    if (IPv4.test(s.host)) {
      lines.push(`  ${' '.repeat(width)}  ↳ hostname — адрес: так едут строки, у которых имени ещё не было; сверяйте с настройкой hostname на устройстве`);
    }
  }
  const total = senders.reduce((a, s) => a + s.n, 0);
  lines.push('', `  всего строк: ${total}, отправителей: ${senders.length}`);
  return lines;
}

// Разбор аргументов. Возвращает {opts, mode}; на бред — бросает с текстом (main напечатает
// usage), потому что молча проигнорированный `--levle error` — это «фильтр не сработал».
export function parseArgs(argv) {
  const opts = {
    since: '24h', hosts: [], levels: [], fields: [], noLevel: false,
    grep: '', re: '', ql: '', limit: null, raw: false, full: false,
    senders: false, follow: false, every: 10, dryRun: false,
  };
  let mode = 'tail';
  const take = (i, name) => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) throw new Error(`не задано значение у ${name}`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const eq = a.indexOf('=');
    const inline = eq > 0 ? a.slice(eq + 1) : null;
    const val = () => (inline !== null ? inline : take(i++, a));
    switch (a.split('=')[0]) {
      case '--since': opts.since = normalizeSince(val()); break;
      case '--host': opts.hosts.push(val()); break;
      case '--level': opts.levels.push(val()); break;
      case '--field': {
        const v = val();
        const m = /^([\w.]+)=(.*)$/.exec(v);
        if (!m) throw new Error(`--field ждёт вид k=v, получено «${v}»`);
        opts.fields.push([m[1], m[2]]);
        break;
      }
      case '--no-level': opts.noLevel = true; break;
      case '--grep': opts.grep = val(); break;
      case '--re': opts.re = val(); break;
      case '--ql': opts.ql = val(); break;
      case '--limit': {
        const n = Number(val());
        if (!Number.isInteger(n) || n <= 0) throw new Error('--limit ждёт натуральное число');
        opts.limit = n;
        break;
      }
      case '--raw': opts.raw = true; break;
      case '--full': opts.full = true; break;
      case '--senders': opts.senders = true; mode = 'senders'; break;
      case '--follow': opts.follow = true; mode = 'follow'; break;
      case '--every': {
        const n = Number(val());
        if (!Number.isFinite(n) || n < 5) throw new Error('--every ждёт число секунд не меньше 5');
        opts.every = n;
        break;
      }
      case '--dry-run': opts.dryRun = true; break;
      case '--help':
      case '-h':
        throw Object.assign(new Error('USAGE'), { usage: true });
      default:
        throw new Error(`не знаю флаг «${a}»`);
    }
  }
  for (const l of opts.levels) {
    if (!COMMON_LEVELS.has(l)) console.error(`подсказка: уровень «${l}» не из типичных для syslog — проверьте опечатку`);
  }
  return { opts, mode };
}

// ---------- часть, которой нужен хост ----------

function probeInside(url) {
  return execFileSync(
    'podman',
    ['exec', 'grafana', 'wget', '-q', '-O', '-', '--timeout', String(WGET_TIMEOUT_S), url],
    { encoding: 'utf8', timeout: (WGET_TIMEOUT_S + EXEC_MARGIN_S) * 1000, maxBuffer: 16 * 1024 * 1024 },
  );
}

const firstLine = (e) => String(e?.stderr || e?.message || e || '').trim().split('\n')[0] || 'нет сообщения';

// busybox wget на 4xx/5xx умирает, не показав тело, поэтому к статусу из stderr добавляем
// пояснение: для LogsQL 400 почти всегда означает не «сервер лежит», а «запрос собран не тот».
function describeError(e) {
  const line = firstLine(e);
  if (e?.code === 'ETIMEDOUT') return `${line || 'нет ответа'} — podman exec не завершился за ${WGET_TIMEOUT_S + EXEC_MARGIN_S} с`;
  if (/400/.test(line)) return `${line} — LogsQL отвергнут; тело ответа busybox wget не печатает, проверьте запрос выше (--dry-run)`;
  return line;
}

function runQuery(query) {
  const url = `${VL}/select/logsql/query?query=${encodeURIComponent(query)}`;
  return withRetry(() => parseNdjson(probeInside(url)), { retries: RETRIES });
}

function printQuery(query) {
  console.log(`LogsQL: ${query}`);
}

function printTail(rows, opts) {
  if (!rows.length) {
    console.log('  пусто: запрос разобран, строк нет');
    console.log('  окно шире — --since 7d · кто вообще шлёт — --senders · фильтр — LogsQL выше');
    // Ловушка, на которой пусто выглядит отказом: `adlist` живёт в proc_id, а не в тексте
    // сообщения, и --grep по «adlist» не находит ничего — при живом потоке.
    console.log('  --grep ищет по тексту сообщения; имя процесса ищут --field proc_id=… и --field app_name=…');
    return;
  }
  for (const line of formatRows(rows, { raw: opts.raw, full: opts.full })) console.log(`  ${line}`);
  console.log(`\n  строк: ${rows.length}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// --follow: перечитываем окно и печатаем то, что свежее уже показанного. Дедлайн у каждой
// пробы свой (WGET_TIMEOUT_S), состояния между запусками нет — Ctrl-C останавливает
// процесс целиком, он ничего не держит: ни порта, ни БД, ни PID-файла.
async function follow(opts) {
  let after = Date.now();
  console.log(`следим за: ${buildTailQuery(opts)}`);
  console.log(`точка отсчёта — «сейчас» (${fmtTime(after)}); интервал ${opts.every} с; Ctrl-C для остановки\n`);
  for (;;) {
    await sleep(opts.every * 1000);
    let rows;
    try {
      rows = runQuery(buildTailQuery(opts));
    } catch (e) {
      console.error(`  проба не удалась: ${describeError(e)}`);
      continue;
    }
    const fresh = rows.filter((r) => timeMs(r._time) > after).sort((a, b) => timeMs(a._time) - timeMs(b._time));
    for (const r of fresh) {
      after = Math.max(after, timeMs(r._time));
      console.log(`  ${formatRow(r, { full: opts.full })}`);
    }
  }
}

async function main() {
  const argv = process.argv.slice(2);
  // exitCode вместо exit(): вывод уходит в pipe, а process.exit обрывает его на середине.
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (e) {
    if (e.usage) console.log(USAGE);
    else console.error(`ошибка: ${e.message}\n(--help покажет флаги)`);
    process.exitCode = e.usage ? 0 : 2;
    return;
  }
  const { opts, mode } = parsed;
  const query = mode === 'senders' ? buildSendersQuery(opts) : buildTailQuery(opts);
  printQuery(query);
  // --dry-run отвечает без стенда: собрать запрос из флагов — это не сетевая проба.
  if (opts.dryRun) return;

  try {
    execFileSync('podman', ['--version'], { stdio: 'ignore' });
  } catch {
    console.error('podman не найден в PATH. Скрипт запускают на хосте со стендом — не в контейнере агента.');
    process.exitCode = 2;
    return;
  }

  try {
    if (mode === 'follow') {
      await follow(opts);
      return;
    }
    const rows = runQuery(query);
    if (mode === 'senders') {
      console.log(`\nотправители за ${opts.since}:`);
      console.log(formatSenders(rows).join('\n'));
    } else {
      console.log('');
      printTail(rows, opts);
    }
  } catch (e) {
    console.log(`\nОТКАЗ: ${describeError(e)}`);
    process.exitCode = 1;
  }
}

// импорт из теста не должен запускать podman
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
