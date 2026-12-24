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
  const out = buildConfig({ fullText: FULL, authsText: AUTHS, modules: ['if_mib'] });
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
  const out = buildConfig({ fullText: FULL, authsText: AUTHS, modules: ['system', 'if_mib'] });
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
