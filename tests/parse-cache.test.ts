import assert from 'node:assert/strict';
import test from 'node:test';
import { createParseCache } from '../src/core/parse-cache';

test('解析快照按文本和语法模式复用，替换或回收不修改在途结构', () => {
  const released: string[] = [];
  const cache = createParseCache<{ text: string }>({
    maxEntries: 2, maxCharacters: 8, maxFileCharacters: 6, maxWeight: 8,
    weight: (value) => value.text.length,
    release: (value) => { released.push(value.text); },
  });
  let parses = 0;
  /** 模拟不同解析器消费同一 URI，不用版本号代替正文校验。 */
  const read = (uri: string, text: string, mode = 'ts') => cache.read({ uri, text, mode }, () => { parses++; return { text }; });
  const old = read('memfs:///a', 'old');
  assert.equal(read('memfs:///a', 'old'), old);
  const changed = read('memfs:///a', 'new');
  assert.notEqual(changed, old);
  assert.equal(old.text, 'old');
  assert.notEqual(read('memfs:///a', 'new', 'js'), changed);
  assert.deepEqual(released, ['old']);
  read('memfs:///b', 'bbb');
  assert.equal(cache.statistics.entries, 2);
  assert.equal(cache.statistics.characters, 6);
  const large = read('memfs:///b', 'oversize');
  assert.equal(large.text, 'oversize');
  assert.equal(cache.statistics.entries, 1);
  cache.clear(); cache.clear();
  assert.equal(cache.statistics.weight, 0);
  assert.equal(parses, 5);
  assert.equal(released.length, 5);
});

test('解析失败保留原快照，容量同时约束结构记录和字符数', () => {
  const cache = createParseCache<string>({ maxEntries: 10, maxCharacters: 5, maxWeight: 4, weight: (value) => value.length });
  const first = { uri: 'file:///a', text: 'aa', mode: 'css' };
  assert.equal(cache.read(first, () => 'aa'), 'aa');
  assert.throws(() => cache.read({ ...first, text: 'changed' }, () => { throw new Error('解析失败'); }));
  assert.equal(cache.read(first, () => { throw new Error('旧快照应继续可用'); }), 'aa');
  cache.read({ uri: 'file:///b', text: 'bbb', mode: 'css' }, () => 'bbb');
  assert.deepEqual(cache.statistics, { entries: 1, characters: 3, weight: 3 });
});

test('查看快照不触发解析，自定义身份和单文件预算均受约束', () => {
  const cache = createParseCache<string>({
    maxEntries: 8, maxCharacters: 30, maxWeight: 10, maxFileWeight: 4,
    key: (snapshot) => snapshot.text, weight: (value) => value.length,
  });
  const first = { uri: 'untitled:first', text: 'same', mode: 'wxml' };
  assert.equal(cache.peek(first), undefined);
  cache.read(first, () => 'same');
  assert.equal(cache.peek({ ...first, uri: 'untitled:second' }), 'same');
  cache.read({ ...first, text: 'large' }, () => 'large');
  assert.equal(cache.peek({ ...first, text: 'large' }), undefined);
  assert.equal(cache.statistics.entries, 1);
  first.text = 'edited';
  assert.equal(cache.statistics.characters, 4, '调用者修改输入对象不影响已保存的快照');
});
