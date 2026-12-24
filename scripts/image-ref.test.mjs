// Тесты разбора ссылки на образ. Здесь важно, что тег не путается ни с digest'ом, ни с
// портом реестра: на пине `tag@digest` старая проверка «latest» молчала именно поэтому.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { parseImageRef } from './image-ref.mjs';

test('parseImageRef: пин tag@digest — тег это тег, а не хвост digest\'а', () => {
  const r = parseImageRef(
    'docker.io/victoriametrics/victoria-metrics:v1.158.0@sha256:ba4d76cc1259e3cd11333778b303a9ba3e0929c7d6331888596abb056b31e4af'
  );
  assert.equal(r.name, 'docker.io/victoriametrics/victoria-metrics');
  assert.equal(r.tag, 'v1.158.0');
  assert.match(r.digest, /^sha256:ba4d/);
});

test('parseImageRef: latest@digest — тег виден, линт на него сработает', () => {
  const r = parseImageRef('docker.io/grafana/grafana:latest@sha256:0dcf4655bb13');
  assert.equal(r.tag, 'latest');
});

test('parseImageRef: digest без тега — тега нет, но ссылка запинена', () => {
  const r = parseImageRef('docker.io/prom/blackbox-exporter@sha256:a4b19cef2800');
  assert.equal(r.tag, null);
  assert.equal(r.digest, 'sha256:a4b19cef2800');
});

test('parseImageRef: порт реестра — не тег', () => {
  assert.equal(parseImageRef('registry.local:5000/team/app').tag, null);
  assert.equal(parseImageRef('registry.local:5000/team/app').name, 'registry.local:5000/team/app');
  const pinned = parseImageRef('registry.local:5000/team/app:2.1@sha256:aaa');
  assert.equal(pinned.name, 'registry.local:5000/team/app');
  assert.equal(pinned.tag, '2.1');
});

test('parseImageRef: имя без тега и без digest', () => {
  const r = parseImageRef('busybox');
  assert.equal(r.name, 'busybox');
  assert.equal(r.tag, null);
  assert.equal(r.digest, null);
});

test('parseImageRef: пустой тег и пустой digest не считаются заданными', () => {
  assert.equal(parseImageRef('repo:').tag, null);
  assert.equal(parseImageRef('repo@').digest, null);
});
