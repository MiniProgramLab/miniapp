import assert from 'node:assert/strict';
import test from 'node:test';
import ts from 'typescript';
import type { WorkspaceReader } from '../src/api';
import { programSource, syntaxSource } from '../src/languages/typescript/parsed-source';
import { parse } from '../src/languages/typescript/template-values';

test('脚本解析隔离读取域和语法模式，同版本正文变化保留旧请求的树', () => {
  const reader: WorkspaceReader = { root: () => 'memfs://host/', revision: () => 'same', read: async () => undefined };
  const uri = 'memfs://host/source.ts', text = 'export const value = 1;', options = { module: ts.ModuleKind.ESNext };
  const first = programSource(reader, uri, text, options, ts.JSDocParsingMode.ParseAll);
  assert.equal(first.statements[0]!.parent, first, '语法导航在类型检查之前也能取得源码');
  assert.equal(programSource({ ...reader }, uri, text, options, ts.JSDocParsingMode.ParseAll), first);
  assert.notEqual(programSource({ ...reader, revision: () => 'same' }, uri, text, options, ts.JSDocParsingMode.ParseAll), first);
  assert.notEqual(programSource(reader, uri, text, options, ts.JSDocParsingMode.ParseForTypeErrors), first);
  assert.notEqual(programSource(reader, uri, text, options, ts.JSDocParsingMode.ParseAll, ts.ScriptKind.JS), first);
  const changed = programSource(reader, uri, '\n' + text, options, ts.JSDocParsingMode.ParseAll);
  assert.notEqual(changed, first);
  assert.equal(first.text, text);
  assert.equal(changed.text, '\n' + text);
  assert.equal(syntaxSource(uri, text).statements[0]!.parent, syntaxSource(uri, text));
  assert.equal(parse('value'), parse('value'));
  assert.equal(parse('value').fileName, 'expression.ts');
  assert.notEqual(parse('other'), parse('value'));
});

test('共享语法节点不混用不同项目的类型检查结果', () => {
  const reader: WorkspaceReader = { root: () => 'file:///workspace/', revision: () => '0', read: async () => undefined };
  const uri = 'file:///workspace/shared.ts', text = 'declare const input: string | null; export const result = input;';
  /** 两个 Program 使用不同空值设置，语法快照仍由同一读取域管理。 */
  const build = (strictNullChecks: boolean) => {
    const options = { noLib: true, module: ts.ModuleKind.ESNext, strictNullChecks };
    const source = programSource(reader, uri, text, options, ts.JSDocParsingMode.ParseAll);
    const host: ts.CompilerHost = {
      getSourceFile: (file) => file === uri ? source : undefined,
      getDefaultLibFileName: () => '', writeFile() {}, getCurrentDirectory: () => 'file:///workspace/',
      getDirectories: () => [], fileExists: (file) => file === uri, readFile: () => text,
      getCanonicalFileName: (file) => file, useCaseSensitiveFileNames: () => true, getNewLine: () => '\n',
    };
    const program = ts.createProgram([uri], options, host), checker = program.getTypeChecker();
    const statement = source.statements[1] as ts.VariableStatement;
    const symbol = checker.getSymbolAtLocation(statement.declarationList.declarations[0]!.name)!;
    return () => checker.typeToString(checker.getTypeOfSymbolAtLocation(symbol, source));
  };
  const strict = build(true), loose = build(false);
  assert.equal(strict(), 'string | null');
  assert.equal(loose(), 'string');
  assert.equal(strict(), 'string | null');
});
