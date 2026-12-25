#!/usr/bin/env node
// vm-query.mjs — instant-запрос к VictoriaMetrics с хоста: проверить запрос панели ДО
// правки, а не после. Смысл тот же, что у metrics-inventory.mjs: панель, которой нечего
// показывать, не падает — она выглядит исправной и пишет «No data». Единственная защита —
// снять имена и прогнать каждый будущий запрос по живой базе.
//
// Транспорт — `podman exec grafana wget`: сеть monitoring изолирована (Internal=true),
// маршрута с хоста на VM нет, и это не поломка, а мера изоляции; в образе Grafana есть
// wget, отсюда тот же приём, что в smoke.mjs и metrics-inventory.mjs. VM без
// авторизации, секретов скрипт не читает и не печатает.
//
// Запуск на хосте со стендом:
//   node scripts/vm-query.mjs 'up{job="snmp_mikrotik_system"}' 'count({job="snmp_mikrotik_system"})'
//   node scripts/vm-query.mjs --names '{job="snmp_mikrotik_system"}'    # имена этой цели
//   node scripts/vm-query.mjs --names '{job="snmp_mikrotik_system"}' --flat
//
// --flat печатает имена в одну строку: их пересылают текстом, и так их вчетверо меньше.
// Пустой результат — НЕ ошибка (код 0): у запроса может не быть данных в этот момент.
// Ошибка — это отказ транспорта («podman не поднялся», «wget промолчал») или статус не
// success; parseWgetJson различает «не JSON» и «пустая база» как раз затем.

import { execFileSync } from 'node:child_process';
import { withRetry, parseWgetJson } from './metrics-inventory.mjs';

const VM = 'http://victoria-metrics:8428';
// Больше, чем в metrics-inventory: instant-запрос по широкому матчеру (count по всем
// сериям цели) живёт дольше health-пробы. Дедлайн жёсткий и здесь, и у spawn — §5.
const WGET_TIMEOUT_S = 15;
const EXEC_MARGIN_S = 15;
// Больше 40 серий в терминал не печатаем: легенду панели читают по частям, а вывод,
// который пересылают текстом, не должен съедать страницу.
const MAX_SERIES = 40;

function probeInside(url) {
  return execFileSync(
    'podman',
    ['exec', 'grafana', 'wget', '-q', '-O', '-', '--timeout', String(WGET_TIMEOUT_S), url],
    {
      encoding: 'utf8',
      timeout: (WGET_TIMEOUT_S + EXEC_MARGIN_S) * 1000,
      maxBuffer: 16 * 1024 * 1024,
    },
  );
}

const labelString = (m) =>
  Object.entries(m ?? {})
    .filter(([k]) => k !== '__name__')
    .map(([k, v]) => `${k}="${v}"`)
    .join(',');

function runInstant(query) {
  const url = `${VM}/api/v1/query?query=${encodeURIComponent(query)}`;
  const data = withRetry(() => parseWgetJson(probeInside(url)));
  return data?.result ?? [];
}

function runNames(match) {
  const url = `${VM}/api/v1/label/__name__/values?match[]=${encodeURIComponent(match)}`;
  return withRetry(() => parseWgetJson(probeInside(url))) ?? [];
}

function main() {
  const argv = process.argv.slice(2);
  try {
    execFileSync('podman', ['--version'], { stdio: 'ignore' });
  } catch {
    console.error('podman не найден в PATH. Скрипт запускают на хосте со стендом — не в контейнере агента.');
    process.exit(2);
  }

  if (!argv.length) {
    console.error('нужно: <promql>… или --names <матчер цели> [--flat]');
    process.exit(2);
  }

  let failed = 0;

  if (argv[0] === '--names') {
    const match = argv[1] || '{job="snmp_mikrotik"}';
    const flat = argv.includes('--flat');
    try {
      const names = runNames(match);
      console.log(`${match} → имён: ${names.length}`);
      if (!names.length) console.log('  пусто — цель ничего не отдаёт (модуль? доступ? таймаут обхода?)');
      else if (flat) console.log(names.join(' '));
      else for (const n of names) console.log(`  ${n}`);
    } catch (e) {
      console.log(`ОТКАЗ: ${e.message || e}`);
      failed = 1;
    }
    process.exit(failed);
  }

  for (const query of argv) {
    try {
      const result = runInstant(query);
      console.log(`\n== ${query}  → серий: ${result.length}`);
      if (!result.length) {
        console.log('   пусто (запрос разобран, данных нет)');
        continue;
      }
      for (const item of result.slice(0, MAX_SERIES)) {
        const value = Array.isArray(item.value) ? item.value[1] : '?';
        console.log(`   ${labelString(item.metric) || '{}'} = ${value}`);
      }
      if (result.length > MAX_SERIES) console.log(`   … ещё ${result.length - MAX_SERIES}`);
    } catch (e) {
      failed = 1;
      console.log(`\n== ${query}\n   ОТКАЗ: ${e.message || e}`);
    }
  }
  process.exit(failed);
}

main();
