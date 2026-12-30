import assert from 'node:assert/strict';
import { test } from 'node:test';
import { changed, makePlan, PLAN_TTL_MS, planStore, summarizeDisk } from '../cleanup.mjs';

const NOW = Date.UTC(2026, 11, 30, 12);
const ago = (days) => new Date(NOW - days * 86_400_000).toISOString();
const image = (id, tags, extra = {}) => ({ Id: `sha256:${id}`, RepoTags: tags, RepoDigests: null, Size: 100, SharedSize: 40, Containers: 0, Created: NOW / 1000, ...extra });
const df = {
  LayersSize: 500,
  Images: [
    image('live', ['shop:2']), image('old', ['shop:1']), image('stopped', ['job:1']), image('two', ['a:1', 'b:1']),
    image('none1', null), image('none2', ['<none>:<none>'], { SharedSize: -1 }), image('digest', [], { RepoDigests: ['redis@sha256:abc'] }), image('replaced', []), image('latest', ['web:latest']),
  ],
  BuildCache: [
    { Size: 10, InUse: false, Shared: false, LastUsedAt: ago(30), CreatedAt: ago(90) },
    { Size: 20, InUse: false, Shared: false, LastUsedAt: ago(2), CreatedAt: ago(90) },
    { Size: 40, InUse: true, Shared: false, LastUsedAt: ago(30), CreatedAt: ago(90) },
    { Size: 80, InUse: false, Shared: true, LastUsedAt: ago(30), CreatedAt: ago(90) },
    { Size: 160, InUse: false, Shared: false, LastUsedAt: null, CreatedAt: ago(8) },
  ],
};
// A stopped container counts, one whose image lost its name too (Docker then lists the id), and a name without :latest.
const containers = [{ Image: 'shop:2', ImageID: 'sha256:live' }, { Image: 'job:1', ImageID: 'sha256:stopped' }, { Image: 'sha256:replaced', ImageID: 'sha256:replaced' }, { Image: 'web', ImageID: 'sha256:other' }];
const plan = (args) => makePlan(args, { df, containers, now: NOW });

test('disk usage: unused images, cache by last use; no names for an agent limited to some containers', () => {
  const s = summarizeDisk({ df, containers, stopped: {}, volumes: {}, disk: {}, names: true, now: NOW });
  assert.deepEqual(s.images.unusedNamed.flatMap((i) => i.names).sort(), ['a:1', 'b:1', 'shop:1']);
  assert.deepEqual(s.images.unnamed, { count: 2, atLeastBytes: 160 });
  assert.deepEqual(s.buildCache.notUsedFor7Days, { entries: 3, bytes: 170 });
  assert.deepEqual(s.buildCache.notUsedFor1Day, { entries: 4, bytes: 190 });
  assert.ok(!JSON.stringify(summarizeDisk({ df, containers, stopped: {}, volumes: {}, disk: {}, names: false, now: NOW })).includes('shop'));
});

test('a plan never holds an image in use, one pulled by digest, or a name nobody asked for', () => {
  const p = plan({ unnamedImages: true, images: ['shop:1', 'shop:2', 'job:1', 'web:latest', 'shop', 'shop:*', ' shop:1 '] });
  assert.deepEqual(p.steps.map((s) => s.id), ['sha256:none1', 'sha256:none2', 'sha256:old']);
  assert.equal(p.refused.length, 5);
  assert.equal(p.refused.filter((r) => r.endsWith('a container uses it')).length, 3);
  assert.deepEqual(plan({ images: undefined }).steps, []);
});

test('an image with two names frees space only with its last name, counted once', () => {
  assert.deepEqual(plan({ images: ['a:1'] }).steps.map((s) => s.bytes), [0]);
  assert.deepEqual(plan({ images: ['a:1', 'b:1'] }).steps.map((s) => s.bytes), [0, 60]);
});

test('right before removing: moved names and new containers keep the image', () => {
  const [step] = plan({ images: ['shop:1'] }).steps;
  assert.equal(changed(step, df.Images, containers), null);
  assert.match(changed(step, [image('new', ['shop:1'])], []), /another image/);
  assert.match(changed(step, [], []), /already gone/);
  assert.match(changed(step, df.Images, [{ Image: 'shop:1', ImageID: 'sha256:old' }]), /a container uses it/);
  const [unnamed] = plan({ unnamedImages: true }).steps;
  assert.match(changed(unnamed, [image('none1', ['shop:3'])], []), /has a name now/);
});

test('codes work once and for a short time', () => {
  const store = planStore();
  const a = store.add('A', NOW);
  assert.equal(store.take(a, NOW + 1000), 'A');
  assert.equal(store.take(a, NOW + 1000), null);
  assert.equal(store.take(store.add('B', NOW), NOW + PLAN_TTL_MS), null);
  assert.equal(store.take('nope', NOW), null);
});
