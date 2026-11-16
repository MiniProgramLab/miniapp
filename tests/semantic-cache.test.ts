import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import ts from 'typescript';
import type { LanguageRequest, WorkspaceReader } from '../src/api';
import { createWorkspaceRevisions } from '../src/core/workspace-revisions';
import { createScriptResolver } from '../src/languages/typescript';
import { Values } from '../src/languages/typescript/values';
import { whitespaceProjection } from '../src/languages/typescript/semantic-cache';

/** 源码快照各有独立语法树，模拟未保存文档的连续编辑。 */
function equivalent(before: string, after: string, kind = ts.ScriptKind.TS): boolean {
  return whitespaceProjection(ts.createSourceFile('page.tsx', before, ts.ScriptTarget.Latest, true, kind), ts.createSourceFile('page.tsx', after, ts.ScriptTarget.Latest, true, kind)) !== undefined;
}

test('空白等价保留语法、注释附着、自动分号、正则、模板和 JSX 文本', () => {
  assert.ok(equivalent('const x=1;\n', '\n\nconst x = 1;\n\n'));
  for (const [before, after] of [
    ['function f(){return 1}', 'function f(){return\n1}'],
    ['const x=/a b/;', 'const x=/ab/;'],
    ['const x=` a ${1} b `;', 'const x=`a ${1} b`;'],
    ['/** 说明 */\nconst x=1;', '/** 新说明 */\nconst x=1;'],
    ['// @ts-ignore\nconst x=1;', '// @ts-ignore\n\nconst x=1;'],
    ['const x:string="a";', 'const x:number="a";'],
    ['const x = ;', 'const x  = ;'],
  ]) assert.equal(equivalent(before!, after!), false, before);
  assert.equal(equivalent('const x=<div> a </div>;', 'const x=<div>a</div>;', ts.ScriptKind.TSX), false);
});

/** 所有读取均来自内存，修订变化保留配置与模块解析的正常失效。 */
function fixture() {
  const root = 'memfs:///semantic-cache/', revisions = createWorkspaceRevisions();
  const files = new Map([['page.ts', 'import type {Model} from "./types"; Page({data:{model:{} as Model}});'], ['types.ts', 'export interface Model {/** 字段说明 */ title:string; count:number;}']].map(([name, text]) => [root + name!, text!]));
  let version = 1;
  const reader: WorkspaceReader = { root: () => root, revision: revisions.revision, read: async (uri) => { const text = files.get(uri); return text === undefined ? undefined : { text, version }; } };
  const scripts = createScriptResolver(reader);
  const request = (): LanguageRequest => ({ document: { uri: root + 'page.wxml', languageId: 'wxml', text: '{{model.title}}', version: 1 }, offset: 12, cancellation: { isCancellationRequested: false } });
  const expression = { text: 'model.title', range: { start: 2, end: 13 }, bindings: [] };
  /** 单点结果由同一公开端口生成，版本更新后继续核对真实声明文本。 */
  const hover = () => scripts.hover!(request(), expression);
  const resolve = () => scripts.resolve(request(), expression);
  const change = (name: string, text: string) => { files.set(root + name, text); version++; revisions.changed(root + name, root); };
  return { root, files, reader, scripts, request, expression, hover, resolve, change, revisions };
}

test('空白编辑复用确定类型，定义坐标和版本投影到当前草稿，旧结果保持原样', async () => {
  const graph = fixture(), firstHover = await graph.hover(), first = await graph.resolve();
  assert.equal(firstHover?.type, 'string'); assert.ok(first.length);
  const original = Values.prototype.fields;
  let fields = 0;
  Values.prototype.fields = function(...args) { fields++; return original.apply(this, args); };
  try {
    graph.change('types.ts', '\n\n' + graph.files.get(graph.root + 'types.ts'));
    const hover = await graph.hover(), targets = await graph.resolve();
    assert.equal(hover?.type, 'string'); assert.equal(hover?.description, firstHover?.description);
    assert.equal(fields, 0, '语法等价时不重复求值复杂类型');
    assert.equal(targets[0]!.range.start, first[0]!.range.start + 2);
    assert.equal(targets[0]!.version, 2); assert.equal(first[0]!.version, 1);
    assert.equal(graph.files.get(targets[0]!.uri)!.slice(targets[0]!.range.start, targets[0]!.range.end), 'title');
    graph.change('types.ts', graph.files.get(graph.root + 'types.ts')!.replace('title:string', 'title:boolean'));
    assert.equal((await graph.hover())?.type, 'boolean'); assert.ok(fields > 0);
  } finally { Values.prototype.fields = original; }
});

test('注释、模块入口和编译选项改变后不保留旧提示', async () => {
  const graph = fixture();
  assert.ok((await graph.hover())?.description.includes('字段说明'));
  graph.change('types.ts', graph.files.get(graph.root + 'types.ts')!.replace('字段说明', '新字段说明'));
  assert.ok((await graph.hover())?.description.includes('新字段说明'));
  graph.change('other.ts', 'export interface Model {title:number}');
  graph.change('page.ts', graph.files.get(graph.root + 'page.ts')!.replace('./types', './other'));
  assert.equal((await graph.hover())?.type, 'number');
  graph.change('tsconfig.json', '{"compilerOptions":{"strictNullChecks":true}}');
  graph.change('other.ts', 'export interface Model {title:string|null}');
  assert.equal((await graph.hover())?.type, 'string | null');
  graph.change('tsconfig.json', '{"compilerOptions":{"strictNullChecks":false}}');
  assert.equal((await graph.hover())?.type, 'string');
});

test('页面空白编辑后继续移动模板表达式，复用语义并更新引用范围', async () => {
  const graph = fixture();
  await graph.hover(); await graph.resolve();
  graph.change('page.ts', '\n' + graph.files.get(graph.root + 'page.ts'));
  assert.equal((await graph.hover())?.type, 'string');
  const original = Values.prototype.fields;
  let fields = 0;
  Values.prototype.fields = function(...args) { fields++; return original.apply(this, args); };
  try {
    const request = { ...graph.request(), document: { ...graph.request().document, text: '\n\n{{model.title}}', version: 2 }, offset: 14 };
    const expression = { ...graph.expression, range: { start: 4, end: 15 } };
    const hover = await graph.scripts.hover!(request, expression), targets = await graph.scripts.resolve(request, expression);
    assert.equal(hover?.type, 'string'); assert.equal(fields, 0);
    assert.equal(request.document.text.slice(hover!.range.start, hover!.range.end), 'title');
    assert.equal(request.document.text.slice(targets[0]!.originRange.start, targets[0]!.originRange.end), 'title');
  } finally { Values.prototype.fields = original; }
});

test('连续空白编辑后旧 Program 可回收，不沿缓存验证闭包累积历史图', () => {
  // 独立进程强制回收，避免其它测试或当前异步栈保留临时对象。
  const output = execFileSync(process.execPath, ['--expose-gc', '--import', 'tsx', '--input-type=module', '-e', `
    import {createScriptResolver} from './src/languages/typescript/index.ts';
    import {ScriptProject} from './src/languages/typescript/project.ts';
    import {createWorkspaceRevisions} from './src/core/workspace-revisions.ts';
    const original=ScriptProject.prototype.create,refs=[],seen=new WeakSet();
    ScriptProject.prototype.create=async function(...args){const result=await original.apply(this,args);if(result&&!seen.has(result.program)){seen.add(result.program);refs.push(new WeakRef(result.program));}return result;};
    const root='memfs:///collect/',revisions=createWorkspaceRevisions(),files=new Map([[root+'page.ts','interface Base {title:string} type Model = {[K in keyof Base]:Base[K]};Page({data:{model:{} as Model}});']]);
    const reader={root:()=>root,revision:revisions.revision,read:async(uri)=>{const text=files.get(uri);return text===undefined?undefined:{text}}};
    const scripts=createScriptResolver(reader),request={document:{uri:root+'page.wxml',languageId:'wxml',text:'{{model.title}}',version:1},offset:12,cancellation:{isCancellationRequested:false}},expression={text:'model.title',range:{start:2,end:13},bindings:[]};
    for(let at=0;at<12;at++){if((await scripts.hover(request,expression))?.type!=='string')throw Error('编辑后类型错误');files.set(root+'page.ts','\\n'+files.get(root+'page.ts'));revisions.changed(root+'page.ts',root);}
    await new Promise(resolve=>setImmediate(resolve));global.gc();await new Promise(resolve=>setImmediate(resolve));global.gc();
    console.log(JSON.stringify({built:refs.length,alive:refs.filter(ref=>ref.deref()).length}));
  `], { cwd: new URL('..', import.meta.url), encoding: 'utf8' });
  const result = JSON.parse(output);
  assert.ok(result.built >= 10); assert.ok(result.alive <= 2, `仍保留 ${result.alive} 份历史图`);
});
