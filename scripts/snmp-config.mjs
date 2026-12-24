#!/usr/bin/env node
// snmp-config.mjs — собирает компактный snmp.yml для podman-секрета snmp_config.
//
// Зачем. Встроенный snmp.yml образа snmp-exporter весит 2.1 МБ (замер 2026-12-24 на
// v0.31.0: 2 111 876 байт), а podman-секрет ограничен 512 000 байтами: целиком файл в
// секрет не кладётся — `podman secret create` отвечает
// «secret data must be larger than 0 and less than 512000 bytes». Второй довод против
// цельного файла: в нём есть walkall, то есть модуль «выкачай всё дерево устройства».
// С живой community держать его включённым — лишняя поверхность.
//
// Поэтому в секрет идёт собранное: auths (доступ) из config/snmp/snmp-auths.example.yaml
// и ровно перечисленные модули из встроенного файла. Ничего похожего на «допиливание
// YAML на глазок» здесь сознательно: файл машинной генерации, структура предсказуема
// (ключи верхнего уровня в колонке 0, модули — ровно на два пробела), а YAML-парсера в
// stdlib нет и поставить его нечем (§4: реестр закрыт).
//
// Запуск на хосте:
//   node scripts/snmp-config.mjs --list /tmp/snmp-full.yml
//   node scripts/snmp-config.mjs --in /tmp/snmp-full.yml --modules if_mib \
//        --auths config/snmp/snmp-auths.example.yaml --out ~/snmp.yml
//   podman secret create snmp_config ~/snmp.yml
//
// --list печатает имена модулей — это и есть проверка «есть ли if_mib/mikrotik у этой
// версии», а не предположение по документации.

import { readFileSync, writeFileSync } from 'node:fs';

// Лимит podman на содержимое секрета, байты. Превышать нельзя — секрет не создастся.
export const SECRET_LIMIT = 512000;

// Ключ верхнего уровня: начинается в колонке 0 и выглядит как «key:».
const TOP_KEY = /^([A-Za-z_][A-Za-z0-9_.-]*):/;
// Ключ второго уровня — ровно два пробела и сразу символ не-пробел: вложенные (4+) не
// попадают, и это единственное, на чём стоит разбор модулей.
const SUB_KEY = /^  ([^\s][^:]*):/;

// Разбить текст на блоки верхнего уровня. Строки до первого ключа (шапка-комментарий)
// отбрасываются: в выходном файле своя шапка.
export function topLevelBlocks(text) {
  const blocks = [];
  let cur = null;
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(TOP_KEY);
    if (m) {
      cur = { key: m[1], lines: [line] };
      blocks.push(cur);
      continue;
    }
    if (cur) cur.lines.push(line);
  }
  return blocks;
}

// То же для второго уровня внутри блока modules:.
function subBlocks(lines) {
  const out = [];
  let cur = null;
  for (const line of lines) {
    const m = line.match(SUB_KEY);
    if (m) {
      cur = { name: m[1], lines: [line] };
      out.push(cur);
      continue;
    }
    if (cur) cur.lines.push(line);
  }
  return out;
}

export function moduleNames(fullText) {
  const block = topLevelBlocks(fullText).find((b) => b.key === 'modules');
  if (!block) throw new Error('в файле нет блока «modules:» — это точно snmp.yml?');
  return subBlocks(block.lines).map((b) => b.name);
}

// Собрать итоговый файл: auths из authsText, модули — из fullText.
export function buildConfig({ fullText, authsText, modules }) {
  if (!modules.length) throw new Error('не указан ни одного модуля: --modules a,b');

  const modsBlock = topLevelBlocks(fullText).find((b) => b.key === 'modules');
  if (!modsBlock) throw new Error('в исходном файле нет блока «modules:» — это точно snmp.yml?');
  const available = subBlocks(modsBlock.lines);

  const missing = modules.filter((m) => !available.some((a) => a.name === m));
  if (missing.length) {
    throw new Error(
      `модулей нет в этом snmp.yml: ${missing.join(', ')}. ` +
      `Есть (всего ${available.length}): ${available.slice(0, 20).map((a) => a.name).join(', ')}… — полный список: --list`
    );
  }

  const authsBlock = topLevelBlocks(authsText).find((b) => b.key === 'auths');
  if (!authsBlock) throw new Error('в файле доступа нет блока «auths:» (шаблон — config/snmp/snmp-auths.example.yaml)');
  const authsBody = authsBlock.lines.slice(1).join('\n');
  // Не «проверить сложность пароля», а не дать уехать в секрет заведомо-примерному значению.
  if (/замените-на-свою/.test(authsBody)) {
    throw new Error(
      'community не заменена: в файле доступа осталось значение-пример из репозитория. ' +
      'Скопируйте config/snmp/snmp-auths.example.yaml за пределы репозитория, впишите свою ' +
      'community и укажите --auths на копию — сам пример не редактируйте, он трекается'
    );
  }

  const kept = modules.map((m) => available.find((a) => a.name === m).lines);
  const header = [
    '# Собрано scripts/snmp-config.mjs — руками не править: следующий прогон перезапишет.',
    '# Источник auths — config/snmp/snmp-auths.example.yaml, модулей — встроенный snmp.yml образа.',
  ];
  const out = [
    ...header,
    'auths:',
    authsBody.replace(/\s+$/, ''),
    'modules:',
    kept.map((l) => l.join('\n').replace(/\s+$/, '')).join('\n'),
    '',
  ].join('\n');

  const size = Buffer.byteLength(out);
  if (size > SECRET_LIMIT) {
    throw new Error(
      `собранный файл ${size} байт — больше лимита podman-секрета (${SECRET_LIMIT}). ` +
      'Меньше модулей: --modules перечисляет, что именно коллектору разрешено читать'
    );
  }
  return out;
}

// ---------- CLI ----------
const argv = process.argv.slice(2);
const opt = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    if (argv.includes('--list')) {
      const file = opt('list');
      if (!file) throw new Error('--list <файл>');
      for (const n of moduleNames(readFileSync(file, 'utf8'))) console.log(n);
      process.exit(0);
    }
    const in_ = opt('in');
    const auths = opt('auths');
    const out = opt('out');
    const modules = (opt('modules') || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (!in_ || !auths || !out || !modules.length) {
      throw new Error('нужно: --in <полный snmp.yml> --modules a,b --auths <файл доступа> --out <результат> (или --list <файл>)');
    }
    const text = buildConfig({
      fullText: readFileSync(in_, 'utf8'),
      authsText: readFileSync(auths, 'utf8'),
      modules,
    });
    writeFileSync(out, text);
    console.log(`готово: ${out} (${Buffer.byteLength(text)} байт, модули: ${modules.join(', ')})`);
  } catch (e) {
    console.error(`ОШИБКА: ${e.message || e}`);
    process.exit(1);
  }
}
