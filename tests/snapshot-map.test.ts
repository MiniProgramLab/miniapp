import assert from 'node:assert/strict';
import test from 'node:test';
import { SnapshotMap } from '../src/languages/typescript/snapshot-map';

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
