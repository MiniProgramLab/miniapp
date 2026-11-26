import assert from 'node:assert/strict';
import test from 'node:test';
import { SnapshotMap } from '../src/languages/typescript/snapshot-map';

test('空底图直接返回本地键数，缺失文件和重复写入按同一个键计数', () => {
  let lookups = 0;
  const base = new Map<string, number | undefined>();
  base.has = (key) => { lookups++; return Map.prototype.has.call(base, key); };
  const snapshot = new SnapshotMap<string, number | undefined>();
  snapshot.inherit(base);
  snapshot.set('found', 1).set('missing', undefined).set('found', 2);
  assert.equal(snapshot.size, 2);
  assert.equal(lookups, 0);
  snapshot.inherit(new Map([['found', 3], ['other', 4]]));
  assert.equal(snapshot.size, 3);
  snapshot.clear();
  assert.equal(snapshot.size, 0);
});

test('共享底图保留覆盖、阴性快照、顺序和独立边界', () => {
  const base = new Map<string, number | undefined>([['a', 1], ['b', 2]]);
  const first = new SnapshotMap<string, number | undefined>(), second = new SnapshotMap<string, number | undefined>();
  first.inherit(base); second.inherit(base);
  first.set('b', undefined).set('c', 3);
  assert.equal(first.has('b'), true); assert.equal(first.get('b'), undefined);
  assert.equal(first.size, 3); assert.deepEqual([...first], [['a', 1], ['b', undefined], ['c', 3]]);
  assert.deepEqual([...second.values()], [1, 2]); assert.deepEqual([...base.values()], [1, 2]);
  first.clear(); first.set('local', 4);
  assert.deepEqual([...first.keys()], ['local']); assert.equal(second.size, 2);
});
