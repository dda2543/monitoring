#!/usr/bin/env node
// metrics-inventory.mjs — что реально лежит в VictoriaMetrics, по факту, а не по догадкам.
//
// Зачем: панель, которая ссылается на метрику, которой в базе нет, не падает — она показывает
// «No data» и выглядит как исправная. Единственный честный способ этого избежать — снять
// список имён с живой базы и писать запросы панелей по нему.
//
// Как достаёт: сеть monitoring — Internal=true, маршрута с хоста на VM нет (так и задумано),
// поэтому запрос идёт изнутри сети через `podman exec grafana wget` — тот же приём, что в
// smoke.mjs. VictoriaMetrics без авторизации, секретов скрипт не читает и не печатает.
//
// Запуск на хосте со стендом: node scripts/metrics-inventory.mjs
// Вывод короткий и самодостаточный — его можно целиком переслать тому, кто правит панели.
// Каждый эндпоинт опрашивается с одним повтором: холодный `podman exec` на хосте порой
// не успевает в лимит, и без повтора отчёт показывал FAIL там, где стенд здоров.

import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const VM = 'http://victoria-metrics:8428';
const WGET_TIMEOUT_S = 8;
// execFileSync убивает podman через WGET_TIMEOUT_S + EXEC_MARGIN_S: wget сам сдаётся на 8-й
// секунде, запас — на оверхед самого exec. На хосте наблюдали «порой»: первые эндпоинты
// падают с ETIMEDOUT, идущие следом проходят — холодный `podman exec` не успевает в узкий
// лимит, а запросы VM тут ни при чём.
const EXEC_MARGIN_S = 15;
// Один повтор с backoff — тот же потолок, что требует CLAUDE.md §5 для проб.
const RETRIES = 1;
const RETRY_BACKOFF_MS = 2000;

// Что интересует в первую очередь: память и диск компонентов — под них рисуются панели,
// которых нет в первом наборе дашбордов.
const INTERESTING = /mem|disk|storage|free|avail|process|uptime|restart|limit|cache|goroutine|fd_/i;

const ENDPOINTS = [
  { key: 'names', title: 'МЕТРИКИ', url: `${VM}/api/v1/label/__name__/values` },
  { key: 'up', title: 'up', url: `${VM}/api/v1/query?query=up` },
  { key: 'probe', title: 'probe_success', url: `${VM}/api/v1/query?query=probe_success` },
  { key: 'targets', title: 'ЦЕЛИ', url: `${VM}/api/v1/targets?state=active` },
];

// ---------- чистая часть (покрыта тестом) ----------

// Синхронная пауза: скрипт последовательный, асинхронность ему не нужна.
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Один обёрнутый вызов fn с повторами и линейным backoff. sleep инжектируется — тесты
// не спят. Исключение последней попытки летит наружу как есть.
export function withRetry(fn, { retries = RETRIES, backoffMs = RETRY_BACKOFF_MS, sleep = sleepSync } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) sleep(backoffMs * attempt);
    try {
      return fn();
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

// Ответ wget → data из ответа VM. Отдельно проверяем, что это вообще JSON: прокси или
// заглушка могут вернуть HTML, и «не разобрано» надо отличать от «пустая база».
export function parseWgetJson(text) {
  const t = String(text ?? '').trim();
  if (!t) throw new Error('пустой ответ');
  if (t[0] !== '{' && t[0] !== '[') {
    throw new Error(`ответ не JSON (начинается с «${t.slice(0, 30)}») — проверьте, что VM отвечает`);
  }
  const obj = JSON.parse(t);
  if (obj.status && obj.status !== 'success') {
    throw new Error(`статус «${obj.status}»: ${obj.error || obj.errorString || 'без деталей'}`);
  }
  return obj.data;
}

// Группировка по первому сегменту имени: «vm_*», «process_*». Так видно, чьих метрик много,
// не перечисляя сотни строк.
export function groupMetricNames(names) {
  const groups = new Map();
  for (const name of [...new Set(names)].sort()) {
    const prefix = name.includes('_') ? name.slice(0, name.indexOf('_')) : 'без-префикса';
    if (!groups.has(prefix)) groups.set(prefix, []);
    groups.get(prefix).push(name);
  }
  return [...groups.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
}

export function formatNamesSection(data) {
  const names = Array.isArray(data) ? data : [];
  if (!names.length) return ['== МЕТРИКИ ==', '  пусто — база не вернула ни одного имени'];
  const lines = [`== МЕТРИКИ (всего ${names.length}) ==`];
  for (const [prefix, list] of groupMetricNames(names)) {
    lines.push(`  ${prefix} — ${list.length}`);
  }
  const interesting = [...new Set(names)].filter((n) => INTERESTING.test(n)).sort();
  lines.push('', `== ПОДХОДЯЩИЕ (память/диск/процесс) — ${interesting.length} ==`);
  if (!interesting.length) lines.push('  ни одной');
  else for (const n of interesting) lines.push(`  ${n}`);
  // Имена проб перечисляем явно: их в базе немного, а сверять панели (probe_ip_protocol и
  // company) по одному лишь счёту префикса «probe — N» невозможно — паттерн ПОДХОДЯЩИЕ их
  // не ловит, и в выводе не оставалось ни одного списка имён probe_*.
  const probes = [...new Set(names)].filter((n) => /^(probe|blackbox)_/.test(n)).sort();
  lines.push('', `== ПРОБЫ (probe_*/blackbox_*) — ${probes.length} ==`);
  if (!probes.length) lines.push('  ни одной');
  else for (const n of probes) lines.push(`  ${n}`);
  return lines;
}

const labelString = (metric) =>
  Object.entries(metric ?? {})
    .filter(([k]) => k !== '__name__')
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}="${v}"`)
    .join(', ');

// Векторный ответ /api/v1/query: одна строка на серию, с полным набором меток —
// по ним видно фактические значения instance, с которыми сверяются панели.
export function formatVectorSection(title, data) {
  const result = data?.result ?? [];
  const lines = [`== ${title} (${result.length}) ==`];
  if (!result.length) {
    lines.push(`  пусто — метрики «${title}» в базе нет`);
    return lines;
  }
  for (const item of result) {
    const value = Array.isArray(item.value) ? item.value[1] : (item.value?.[1] ?? '?');
    lines.push(`  ${title}{${labelString(item.metric)}} = ${value}`);
  }
  return lines;
}

export function formatTargetsSection(data) {
  const targets = data?.activeTargets ?? [];
  const lines = [`== ЦЕЛИ (${targets.length} активных) ==`];
  if (!targets.length) {
    lines.push('  нет ни одной активной цели — скрейп не настроен или не запущен');
    return lines;
  }
  for (const t of targets) {
    const labels = t.labels ?? {};
    const health = t.health ?? '?';
    const suffix = t.lastError ? `  ошибка: ${t.lastError}` : '';
    lines.push(`  ${health === 'up' ? 'up  ' : 'DOWN'} ${labels.job ?? '?'}/${labels.instance ?? '?'} health=${health}${suffix}`);
  }
  const dropped = data?.droppedTargets?.length;
  if (dropped) lines.push(`  отброшено целей: ${dropped}`);
  return lines;
}

// results — массив {title, ok, lines|error} в порядке ENDPOINTS.
export function buildReport(results) {
  const lines = ['ОТЧЁТ: содержимое VictoriaMetrics', ''];
  for (const r of results) {
    if (r.ok) lines.push(...r.lines);
    else lines.push(`== ${r.title} ==`, `  НЕ ПОЛУЧЕНО: ${r.error}`);
    lines.push('');
  }
  const failed = results.filter((r) => !r.ok).length;
  lines.push('== ИТОГ ==');
  for (const r of results) lines.push(`  ${r.ok ? 'OK  ' : 'FAIL'} ${r.title}`);
  lines.push(failed ? `\nНе получено эндпоинтов: ${failed} из ${results.length}.` : '\nВсе эндпоинты отвечают.');
  return lines.join('\n');
}

// ---------- часть, которой нужен хост ----------

function probeInside(url) {
  return execFileSync(
    'podman',
    ['exec', 'grafana', 'wget', '-q', '-O', '-', '--timeout', String(WGET_TIMEOUT_S), url],
    {
      encoding: 'utf8',
      timeout: (WGET_TIMEOUT_S + EXEC_MARGIN_S) * 1000,
      maxBuffer: 8 * 1024 * 1024,
    },
  );
}

const firstLine = (e) => String(e?.stderr || e?.message || e || '').trim().split('\n')[0] || 'нет сообщения';

// ETIMEDOUT от spawnSync — это «мы убили podman», а не «VM не ответила»: поясняем,
// сколько отводили, чтобы вывод не читался как отказ стенда.
const describeError = (e) =>
  e?.code === 'ETIMEDOUT'
    ? `${firstLine(e)} — podman exec не завершился за ${WGET_TIMEOUT_S + EXEC_MARGIN_S} с`
    : firstLine(e);

function main() {
  try {
    execFileSync('podman', ['--version'], { stdio: 'ignore' });
  } catch {
    console.error('podman не найден в PATH. Скрипт запускают на хосте со стендом — не в контейнере агента.');
    process.exit(2);
  }

  const results = [];
  for (const endpoint of ENDPOINTS) {
    try {
      const data = withRetry(() => parseWgetJson(probeInside(endpoint.url)));
      let lines;
      if (endpoint.key === 'names') lines = formatNamesSection(data);
      else if (endpoint.key === 'targets') lines = formatTargetsSection(data);
      else lines = formatVectorSection(endpoint.title, data);
      results.push({ title: endpoint.title, ok: true, lines });
    } catch (e) {
      results.push({ title: endpoint.title, ok: false, error: `${describeError(e)} (попыток: ${RETRIES + 1})` });
    }
  }

  console.log(buildReport(results));
  process.exit(results.every((r) => r.ok) ? 0 : 1);
}

// импорт из теста не должен запускать podman
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
