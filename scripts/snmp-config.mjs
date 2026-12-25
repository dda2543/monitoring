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
//
// Из модулей перед записью вычищаются метрики, из-за которых экспортёр не отдаёт ничего
// целиком: повторные имена внутри модуля (автоматически) и названные в --drop (вручную).
// Всё убранное печатается в stdout — молча потерянная метрика потом ищется как «панель
// пустая». Подробности и замер — у pruneModule.

import { readFileSync, writeFileSync } from 'node:fs';

// Лимит podman на содержимое секрета, байты. Превышать нельзя — секрет не создастся.
export const SECRET_LIMIT = 512000;

// Ключ верхнего уровня: начинается в колонке 0 и выглядит как «key:».
const TOP_KEY = /^([A-Za-z_][A-Za-z0-9_.-]*):/;
// Ключ второго уровня — ровно два пробела и сразу символ не-пробел: вложенные (4+) не
// попадают, и это единственное, на чём стоит разбор модулей.
const SUB_KEY = /^  ([^\s][^:]*):/;
// Запись списка metrics: «- name: <имя>». Отступ берётся из самого файла (в генераторе
// snmp.yml это шесть пробелов), а не предполагается: на нём держится граница записи.
const METRIC_ITEM = /^(\s*)- name: (\S+)\s*$/;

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

// Вычистить из модуля метрики, из-за которых snmp_exporter не отдаёт НИЧЕГО.
//
// Причина не в устройстве, а в реестре экспортёра: он собирает ответ в Prometheus-реестр,
// а тот не принимает две метрики с одним именем и одним набором лейблов. Сгенерированный
// модуль такое содержит — и тогда обход всего дерева отвечает 500 целиком, а не одной
// метрикой. Замер 2026-12-25, v0.31.0 + RouterOS: «collected metric "mtxrCtTotalEntries"
// … was collected before with the same name and label values», две таких записи роняли
// все 417 метрик модуля `mikrotik`, и в базу не попадал ни одной.
//
// Два основания убрать запись:
//   1. дубликат имени внутри модуля — остаётся первая по порядку запись (детерминированно,
//      а не «какая больше нравится»);
//   2. имя указано в drop — когда запись одна, но метрика на этом устройстве всё равно
//      ломает обход (например, таблица без индексов: строки дают одно имя без лейблов).
//
// Убирается запись целиком, от «- name:» до следующей записи того же списка или ключа
// меньшего отступа — иначе от метрики остались бы висящие «oid:»/«type:» соседям.
function pruneModule(moduleName, lines, drop) {
  const removed = [];
  const items = [];
  lines.forEach((line, i) => {
    const m = line.match(METRIC_ITEM);
    if (m) items.push({ i, name: m[2], indent: m[1].length });
  });
  // Пустой список — это не «модуль без метрик» (такие бывают: только walk), а возможная
  // слепота разбора: число записей печатается в CLI именно затем, чтобы слепоту видеть.
  if (!items.length) return { lines, removed, metrics: 0, kept: 0 };

  const endOf = (k) => {
    if (k + 1 < items.length) return items[k + 1].i;
    const indent = items[k].indent;
    for (let j = items[k].i + 1; j < lines.length; j++) {
      if (!lines[j].trim()) continue;
      if (lines[j].match(/^\s*/)[0].length <= indent) return j;
    }
    return lines.length;
  };

  const dropSet = new Set(drop);
  const seen = new Set();
  const cut = [];
  for (const [k, it] of items.entries()) {
    const reason = dropSet.has(it.name) ? 'указана в --drop'
      : seen.has(it.name) ? 'дубликат имени в модуле' : null;
    if (reason) {
      cut.push([it.i, endOf(k)]);
      removed.push({ module: moduleName, metric: it.name, reason });
    }
    seen.add(it.name);
  }
  if (!cut.length) return { lines, removed, metrics: items.length, kept: items.length };

  const keep = new Array(lines.length).fill(true);
  for (const [from, to] of cut) for (let i = from; i < to; i++) keep[i] = false;
  return {
    lines: lines.filter((_, i) => keep[i]),
    removed,
    metrics: items.length,
    kept: items.length - removed.length,
  };
}

// Собрать итоговый файл: auths из authsText, модули — из fullText.
// Возвращает { text, removed, counts }: removed — что вычищено (молча терять метрики
// нельзя, их потом ищут как «почему панель пустая»), counts — сколько записей метрик
// разбор увидел в каждом модуле (нуль при живом модуле = разбор слепой, а не модуль пустой).
export function buildConfig({ fullText, authsText, modules, drop = [] }) {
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

  const removed = [];
  const counts = [];
  const kept = modules.map((m) => {
    const r = pruneModule(m, available.find((a) => a.name === m).lines, drop);
    removed.push(...r.removed);
    counts.push({ module: m, metrics: r.metrics });
    // Модуль без единой метрики после вычистки — это не «так вышло»: коллектор будет
    // ходить по дереву и отдавать пустоту, а выглядеть это будет как «метрик нет».
    if (r.metrics > 0 && r.kept === 0) {
      throw new Error(
        `в модуле «${m}» не осталось ни одной метрики (было ${r.metrics}, убраны все). ` +
        '--drop перечисляет лишнее, а не весь модуль: если модуль не нужен — уберите его из --modules'
      );
    }
    return r.lines;
  });
  // Несработавший --drop обязан быть ошибкой, а не «пересобрали и починили»: опечатка в
  // имени и разбор, который не увидел записей, выглядят одинаково молчаливо.
  const unmatched = drop.filter((d) => !removed.some((r) => r.metric === d));
  if (unmatched.length) {
    throw new Error(
      `--drop: в собранных модулях (${modules.join(', ')}) нет метрик ${unmatched.join(', ')}. ` +
      `Записей метрик по модулям: ${counts.map((c) => `${c.module}=${c.metrics}`).join(', ')} — ` +
      'имя берите из текста ошибки коллектора или из встроенного snmp.yml, а не наугад'
    );
  }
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
  return { text: out, removed, counts };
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
    const drop = (opt('drop') || '').split(',').map((s) => s.trim()).filter(Boolean);
    const { text, removed, counts } = buildConfig({
      fullText: readFileSync(in_, 'utf8'),
      authsText: readFileSync(auths, 'utf8'),
      modules,
      drop,
    });
    writeFileSync(out, text);
    // Что вычищено — печатается всегда: молча потерянная метрика ищется потом как
    // «панель пустая», а не как «сборщик убрал дубликат».
    for (const r of removed) console.log(`убрано: ${r.module}:${r.metric} — ${r.reason}`);
    // Число записей на модуль — самопроверка разбора: «mikrotik=0» при живом модуле значит,
    // что сборщик метрик не видит, а не что модуль пустой.
    console.log(`готово: ${out} (${Buffer.byteLength(text)} байт, записей метрик: ` +
      `${counts.map((c) => `${c.module}=${c.metrics}`).join(', ')})`);
  } catch (e) {
    console.error(`ОШИБКА: ${e.message || e}`);
    process.exit(1);
  }
}
