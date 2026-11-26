import assert from 'node:assert/strict';
import test from 'node:test';
import ts from 'typescript';
import type { WorkspaceReader } from '../src/api';
import { programSource, scanSourceImports, syntaxSource } from '../src/languages/typescript/parsed-source';
import { parse } from '../src/languages/typescript/template-values';

test('缩短导入扫描后，模块顺序、源码坐标及文件头指令与完整扫描一致', () => {
  const directives = '/// <reference path="./shared.d.ts" />\n/// <reference types="node" />\n/// <reference lib="es2022" />\n';
  const samples = [
    directives + 'export interface Item { name: string }',
    '/// <reference no-default-lib="true"/>\nexport const required = typeof undefined;',
    directives + 'import "./first";\nimport type {Item} from "./types";\nexport * from "./last";\nexport const value = 1;',
    'import first = require("./first");\nimport "./first";\nexport const value = first;',
    'import alias = loaders.define\n(["./continued"]);',
    'import alias = loaders.require\n("./continued");',
    'import settings from "./settings.json" with { type: "json" };\nexport default settings;',
    'import "./first"\nconst count = 1;\nexport {count};',
    'import "./first";\nconst value = 1;\nexport {value as other} from "./second";',
    'import "./first";\nexport const load = () => import(`./dynamic`); type Lazy = import("./types").Lazy;',
    'const value = require("./base"); define("bundle", ["./first", "./second"], () => value);',
    'const value = requ\\u0069re("./escaped"); d\\u0065fine(["./amd"], () => value);',
    'import "./first"; declare module "./first" { interface Item {} }',
    'declare module "outer" { export {item} from "./inner"; }',
    'import "./first"; /* require("./comment") */ const sample = "define";',
    'import {unfinished\nexport const draft = 1;',
  ];
  for (const text of samples) {
    const source = ts.createSourceFile('source.ts', text, ts.ScriptTarget.Latest);
    assert.deepEqual(scanSourceImports(source), ts.preProcessFile(text, true, true), text);
  }
});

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

test('强解析缓存淘汰后复用仍被旧图持有的语法树，正文变化时重新解析', () => {
  const reader: WorkspaceReader = { root: () => 'memfs://host/', revision: () => 'same', read: async () => undefined };
  const uri = 'memfs://host/shared.ts', text = 'export function shared() {}', options = { module: ts.ModuleKind.ESNext };
  const shared = programSource(reader, uri, text, options, ts.JSDocParsingMode.ParseAll);
  for (let index = 0; index < 265; index++) programSource(reader, `memfs://host/model-${index}.ts`, text, options, ts.JSDocParsingMode.ParseAll);
  assert.equal(programSource(reader, uri, text, options, ts.JSDocParsingMode.ParseAll), shared);
  assert.equal(shared.statements[0]!.parent, shared);
  assert.notEqual(programSource(reader, uri, text, options, ts.JSDocParsingMode.ParseForTypeErrors), shared);
  const updated = programSource(reader, uri, text.replace('shared', 'updated'), options, ts.JSDocParsingMode.ParseAll);
  assert.notEqual(updated, shared);
  assert.equal(shared.text, text);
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
