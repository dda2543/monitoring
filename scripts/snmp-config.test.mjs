#!/usr/bin/env node
// Тесты сборщика snmp.yml. Синтетический «встроенный» файл повторяет структуру настоящего
// (шапка-комментарий, auths, модули на два пробела, вложенные списки на четыре) — разбор
// держится ровно на этих отступах, их и проверяем.

import test from 'node:test';
import assert from 'node:assert/strict';

import { buildConfig, moduleNames, SECRET_LIMIT } from './snmp-config.mjs';

const FULL = [
  '# WARNING: This file was auto-generated using snmp_exporter generator, manual changes will be lost.',
  'auths:',
  '  public_v1:',
  '    community: public',
  '    version: 1',
  '',
  'modules:',
  '  if_mib:',
  '    walk:',
  '    - 1.3.6.1.2.1.2',
  '    metrics:',
  '    - name: ifInOctets',
  '      oid: 1.3.6.1.2.1.2.2.1.10',
  '      type: counter',
  '  system:',
  '    walk:',
  '    - 1.3.6.1.2.1.1',
  '  walkall:',
  '    walk:',
  '    - 1',
  '',
].join('\n');

// Модуль с повторным именем метрики — ровно то, что приехало из встроенного snmp.yml
// v0.31.0 на RouterOS: mtxrCtTotalEntries определена дважды, и из-за этого обход всего
// модуля отвечает 500 (замер 2026-12-25). Третья запись стоит последней, чтобы проверка
// задела и границу записи: «lookups» обязан уехать вместе с ней, а «max_repetitions» —
// остаться.
const DUP = [
  'modules:',
  '  mikrotik:',
  '    walk:',
  '    - 1.3.6.1.4.1.14988',
  '    metrics:',
  '    - name: mtxrCtTotalEntries',
  '      oid: 1.3.6.1.4.1.14988.1.3.1.0',
  '      type: counter',
  '    - name: mtxrCtIpv4Entries',
  '      oid: 1.3.6.1.4.1.14988.1.3.2.0',
  '      type: counter',
  '    - name: mtxrCtTotalEntries',
  '      oid: 1.3.6.1.4.1.14988.1.3.3.0',
  '      type: counter',
  '      lookups:',
  '      - source_indexes: [mtxrCtIndex]',
  '    max_repetitions: 20',
  '',
].join('\n');

const AUTHS = [
  '# комментарий-пояснение, он в результат не попадает',
  'auths:',
  '  routeros:',
  '    version: 2',
  '    community: "s3cret-value"',
  '    timeout: 5s',
  '',
].join('\n');

test('moduleNames видит модули верхнего уровня и не путает их с вложенными ключами', () => {
  assert.deepEqual(moduleNames(FULL), ['if_mib', 'system', 'walkall']);
});

test('buildConfig берёт auths из нашего файла, а модули — из встроенного', () => {
  const { text: out } = buildConfig({ fullText: FULL, authsText: AUTHS, modules: ['if_mib'] });
  assert.match(out, /community: "s3cret-value"/);
  assert.match(out, /routeros:/);
  assert.match(out, /oid: 1\.3\.6\.1\.2\.1\.2\.2\.1\.10/);
  // встроенный доступ с community public в результат не едет
  assert.doesNotMatch(out, /public_v1/);
  // и чужие модули тоже: walkall — «выкачай всё», в секрете его быть не должно
  assert.doesNotMatch(out, /walkall/);
  assert.doesNotMatch(out, /auto-generated/);
});

test('несколько модулей сохраняются по порядку и целиком', () => {
  const { text: out } = buildConfig({ fullText: FULL, authsText: AUTHS, modules: ['system', 'if_mib'] });
  assert.ok(out.indexOf('  system:') < out.indexOf('  if_mib:'), 'порядок — как в --modules');
  assert.match(out, /- 1\.3\.6\.1\.2\.1\.1/);
  assert.match(out, /- 1\.3\.6\.1\.2\.1\.2/);
});

test('модуля нет — ошибка со списком доступных, а не молчаливая пустая панель', () => {
  assert.throws(
    () => buildConfig({ fullText: FULL, authsText: AUTHS, modules: ['mikrotik'] }),
    /mikrotik.*Есть \(всего 3\)/s
  );
});

test('значение-пример из репозитория не уезжает в секрет', () => {
  assert.throws(
    () => buildConfig({
      fullText: FULL,
      authsText: 'auths:\n  routeros:\n    community: "замените-на-свою"\n',
      modules: ['if_mib'],
    }),
    /community не заменена/
  );
});

test('без модулей и без auths — ошибка, а не пустой файл', () => {
  assert.throws(() => buildConfig({ fullText: FULL, authsText: AUTHS, modules: [] }), /не указан ни одного модуля/);
  assert.throws(() => buildConfig({ fullText: FULL, authsText: 'modules:\n', modules: ['if_mib'] }), /нет блока «auths:»/);
  assert.throws(() => buildConfig({ fullText: 'auths:\n', authsText: AUTHS, modules: ['if_mib'] }), /нет блока «modules:»/);
});

test('размер выше лимита podman — ошибка до создания секрета, а не после', () => {
  const pad = 'x'.repeat(1000);
  const big = `modules:\n  huge:\n    walk:\n${Array.from({ length: Math.ceil(SECRET_LIMIT / 1000) + 5 }, () => `    - ${pad}`).join('\n')}\n`;
  assert.throws(
    () => buildConfig({ fullText: big, authsText: AUTHS, modules: ['huge'] }),
    /больше лимита podman-секрета/
  );
});

test('повторное имя метрики в модуле убирается: с ним экспортёр не отдаёт ничего', () => {
  const { text, removed } = buildConfig({ fullText: DUP, authsText: AUTHS, modules: ['mikrotik'] });
  assert.equal((text.match(/- name: mtxrCtTotalEntries/g) || []).length, 1, 'остаётся первая запись');
  assert.match(text, /mtxrCtIpv4Entries/, 'соседние метрики не задеты');
  assert.ok(removed.some((r) => r.metric === 'mtxrCtTotalEntries' && /дубликат/.test(r.reason)),
    'убранное напечатано, а не потеряно молча');
  // граница записи: вложенные строки удалённой метрики уехали вместе с ней…
  assert.doesNotMatch(text, /1\.3\.6\.1\.4\.1\.14988\.1\.3\.3\.0/);
  assert.doesNotMatch(text, /mtxrCtIndex/);
  // …а ключ модуля, идущий после списка metrics, остался
  assert.match(text, /max_repetitions: 20/);
});

test('--drop убирает метрику по имени — когда запись одна, а обход ломает она', () => {
  const { text, removed } = buildConfig({
    fullText: DUP, authsText: AUTHS, modules: ['mikrotik'], drop: ['mtxrCtIpv4Entries'],
  });
  assert.doesNotMatch(text, /mtxrCtIpv4Entries/);
  assert.ok(removed.some((r) => r.metric === 'mtxrCtIpv4Entries' && /--drop/.test(r.reason)));
});

test('counts говорит, сколько записей увидел разбор: ноль при живом модуле — слепота, а не пустота', () => {
  // 3 записи было в модуле до вычистки — именно их и обязан посчитать разбор
  const { counts } = buildConfig({ fullText: DUP, authsText: AUTHS, modules: ['mikrotik'] });
  assert.deepEqual(counts, [{ module: 'mikrotik', metrics: 3 }]);
  // модуль только с walk — не ошибка, но и записей метрик в нём нет
  const onlyWalk = buildConfig({ fullText: FULL, authsText: AUTHS, modules: ['system'] });
  assert.deepEqual(onlyWalk.counts, [{ module: 'system', metrics: 0 }]);
});

test('--drop по имени, которого в модулях нет, — ошибка, а не молчаливое «ничего не убрано»', () => {
  assert.throws(
    () => buildConfig({ fullText: DUP, authsText: AUTHS, modules: ['mikrotik'], drop: ['mtxrNetFoo'] }),
    /нет метрик mtxrNetFoo/
  );
});

test('убрать из модуля все метрики до единой — ошибка: обход дерева впустую выглядит как «метрик нет»', () => {
  assert.throws(
    () => buildConfig({
      fullText: DUP, authsText: AUTHS, modules: ['mikrotik'],
      drop: ['mtxrCtTotalEntries', 'mtxrCtIpv4Entries'],
    }),
    /не осталось ни одной метрики/
  );
});

test('одно имя в двух модулях — не дубликат: один обход читает один модуль', () => {
  const two = [
    'modules:',
    '  a:',
    '    metrics:',
    '    - name: same',
    '      oid: 1.1',
    '  b:',
    '    metrics:',
    '    - name: same',
    '      oid: 2.2',
    '',
  ].join('\n');
  const { text, removed } = buildConfig({ fullText: two, authsText: AUTHS, modules: ['a', 'b'] });
  assert.equal(removed.length, 0);
  assert.equal((text.match(/- name: same/g) || []).length, 2);
});
