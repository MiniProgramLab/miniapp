import assert from 'node:assert/strict';
import test from 'node:test';
import { parseStylesheet } from '../src/languages/css/parser';
import { styleDeclarationSymbol, styleSymbols } from '../src/languages/css/symbol-index';

test('符号索引保留同名覆盖顺序、符号种类和不同版本的声明位置', () => {
  const text = '$tone:red; @mixin tone {} a {$tone:blue;}';
  const first = parseStylesheet('memfs:///one.scss', { text, version: 1 });
  const variables = styleSymbols(first, 'variable', 'tone');
  assert.equal(variables.length, 2);
  assert.deepEqual(variables.map((item) => item.range.start), [0, text.lastIndexOf('$tone')]);
  assert.equal(styleSymbols(first, 'mixin', 'tone').length, 1);
  for (const symbol of first.symbols) assert.equal(styleDeclarationSymbol(first, symbol.range.start, symbol.range.end), symbol);
  const second = parseStylesheet('memfs:///two.scss', { text, version: 7 });
  assert.deepEqual(styleSymbols(second, 'variable', 'tone'), variables);
  const edited = parseStylesheet('memfs:///one.scss', { text: '\n' + text, version: 2 });
  assert.equal(styleSymbols(edited, 'variable', 'tone')[0]!.range.start, 1);
  assert.equal(styleSymbols(first, 'variable', 'tone')[0]!.range.start, 0);
});
