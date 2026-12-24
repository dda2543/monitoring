// image-ref.mjs — разбор ссылки на образ для линтов validate.mjs.
//
// Модуль отдельный и функция чистая по той же причине, что и разбор в metrics-inventory.mjs:
// так она под тестом, а validate.mjs остаётся скриптом, который работает или падает целиком.
//
// Повод появился 2026-12-24: проверка «тег latest запрещён» брала тег как `img.split(':').pop()`,
// а для пина `repo:tag@sha256:…` это хвост digest'а. Все четыре образа стенда запинены именно
// так, то есть проверка не срабатывала ни на одном из них и молчала бы и на `:latest@sha256:…`.
//
// Две ловушки в формате ссылки:
// - `@digest` — не тег: `repo@sha256:…` тега не имеет вообще;
// - `:` бывает частью адреса реестра с портом (`registry.local:5000/team/app`), и это тоже не тег.

/**
 * @returns {{name: string, tag: string|null, digest: string|null}} части ссылки;
 *          `tag`/`digest` — null, если их в ссылке нет.
 */
export function parseImageRef(ref) {
  const at = ref.indexOf('@');
  const withoutDigest = at < 0 ? ref : ref.slice(0, at);
  const digest = at < 0 ? null : ref.slice(at + 1) || null;
  // Тег — после «:», который стоит правее последнего «/»; левее — порт реестра.
  const colon = withoutDigest.lastIndexOf(':');
  const slash = withoutDigest.lastIndexOf('/');
  const hasTag = colon > slash;
  return {
    name: hasTag ? withoutDigest.slice(0, colon) : withoutDigest,
    tag: hasTag ? withoutDigest.slice(colon + 1) || null : null,
    digest,
  };
}
