import assert from 'node:assert/strict';
import test from 'node:test';
import type { LanguageRequest, WorkspaceReader } from '../src/api';
import { checkWorkspace } from '../src/core/workspace-check';
import { createNavigationTracking } from '../src/adapters/vscode/navigation-tracking';
import { createWorkspaceRevisions } from '../src/core/workspace-revisions';
import { createDependencyTracking } from '../src/adapters/vscode/dependency-tracking';
import { createProjectFileResolver } from '../src/resolution';
import { createComponentScriptResolver, createScriptResolver } from '../src/languages/typescript';
import { ScriptProject } from '../src/languages/typescript/project';
import { createTemplateResolver } from '../src/languages/wxml';
import { bindingsAt, templateExpressions } from '../src/languages/wxml/expression';
import { attribute, clearTemplateNodeCache, localBindings, ownerAt, templateLinks, templateNodes } from '../src/languages/wxml/template-document';
import { componentContexts } from '../src/languages/wxml/template-project';

test('首次模板摘要与完整结构保留相同的调用位置、属性和定义边界', () => {
  const fake = '<template is="hidden"/>';
  const documents = [
    `<!--${fake}--><![CDATA[${fake}]]><?a ${fake}?><wxs>const x='</wxs-other>${fake}'</wxs><include src="./part"/>`,
    `<view title='${fake}' other="{{ f('>') }}"><template name='outer'><block><template name='inner'></block></template></view>`,
    `<view wx:if="{{f('<', '\\"')}}"><template is='real' data="{{x:y}}"/></view>`,
    '<template name="open"><view broken\'<template is="partial">',
    '<x:component data-value=ok><import src="../shared"/><template is="real"/></x:component>',
  ];
  for (const text of documents) {
    clearTemplateNodeCache();
    const links = templateLinks(text);
    assert.deepEqual(links, templateNodes(text).filter(({ tag }) => ['template', 'include', 'import'].includes(tag.name)));
  }
  assert.deepEqual(templateLinks(documents[0]!).map((node) => node.tag.name), ['include']);
});

test('作用域索引在每个光标位置保留模板正文边界、外层循环和错误恢复结果', () => {
  const documents = [
    '<view wx:for="{{groups}}" wx:for-item="行"><template name="外" wx:for="{{行.rows}}"><block wx:for="{{item}}"><template name="内">{{item}}</template></block></template>{{行}}</view>',
    '<template name="{{dynamic}}"><text wx:for="{{items}}"/><template name=""/><template name="open"><text></template>😀</template>',
    '<template name="outer"><block wx:for="{{xs}}"><template name="inner"></block><wxs>var s="<template name=假>";</wxs><view wx:for="{{ys}}"',
    '<view wx:for wx:for="{{duplicate}}"><!--<template name="fake">--><![CDATA[{{ignored}}]]><text/>内容</view>',
  ];
  for (const text of documents) {
    const nodes = templateNodes(text), links = templateLinks(text);
    for (let offset = 0; offset <= text.length; offset++) {
      const active = nodes.filter((node) => node.tag.start <= offset && offset < node.end);
      const owner = active.filter((node) => node.tag.name === 'template' && attribute(text, node, 'name') !== undefined && node.tag.end <= offset).at(-1);
      const expected = bindingsAt(text, active.filter((node) => !owner || node.tag.start >= owner.tag.start).map((node) => node.tag), offset);
      assert.equal(ownerAt(text, nodes, offset), owner);
      assert.deepEqual(ownerAt(text, links, offset), owner);
      assert.deepEqual(localBindings(text, nodes, offset), expected);
    }
  }
});

test('同层表达式复用循环绑定，集合、兄弟循环和未保存草稿保持各自的声明位置', () => {
  const text = '<view wx:for="{{groups}}" wx:for-item="row"><text title="{{attr}}" wx:for="{{row.items}}" wx:for-item="row" bindtap="tap">{{body}}</text>{{after}}<text wx:for="{{others}}" wx:for-item="row">{{sibling}}</text></view>{{outside}}';
  const expressions = templateExpressions(text);
  const fields = (name: string) => expressions.find((item) => item.text === name)!.bindings;
  assert.deepEqual(fields('groups'), []);
  assert.deepEqual(fields('row.items').map((item) => item.name), ['row', 'index']);
  assert.equal(fields('row.items'), fields('after'));
  assert.equal(fields('attr'), fields('tap'));
  assert.equal(fields('tap'), fields('body'));
  assert.deepEqual(fields('body').map((item) => item.collection), ['groups', undefined, 'row.items', undefined]);
  assert.notDeepEqual(fields('body'), fields('sibling'));
  assert.deepEqual(fields('outside'), []);
  const moved = templateExpressions('\n' + text).find((item) => item.text === 'body')!;
  assert.deepEqual(moved.bindings.map((item) => item.range.start), fields('body').map((item) => item.range.start + 1));
});

/** 读取、修订及依赖追踪与宿主一致，保留可核对的源码版本。 */
function fixture(input: Record<string, string>) {
  const root = 'file:///pipeline/';
  const documents = new Map(Object.entries(input).map(([name, text]) => [root + name, text]));
  const revisions = createWorkspaceRevisions(), tracking = createDependencyTracking(revisions.revision), reads: string[] = [];
  let enumerations = 0, version = 1;
  const reader: WorkspaceReader = { root: () => root, revision: tracking.observe, capture: tracking.capture,
    read: async (uri) => { tracking.observe(uri); reads.push(uri); const text = documents.get(uri); return text === undefined ? undefined : { text, version }; },
    findFiles: async (_uri, pattern, limit, scope) => {
      enumerations++; const source = scope?.root ?? root; tracking.observe(source);
      return [...documents.keys()].filter((uri) => uri.startsWith(source) && (pattern.includes('wxml') ? uri.endsWith('.wxml') : pattern.includes('d.ts') ? uri.endsWith('.d.ts') : uri.endsWith('package.json'))).slice(0, limit);
    } };
  /** 草稿始终使用实际文本、版本和 UTF-16 偏移。 */
  const request = (name: string, offset = 0): LanguageRequest => ({ document: { uri: root + name, text: documents.get(root + name)!, version, languageId: name.endsWith('.wxml') ? 'wxml' : 'typescript' }, offset, cancellation: { isCancellationRequested: false } });
  /** 内容和结构变化分别触发现有修订机制。 */
  const change = (name: string, text: string, structural = false) => { documents.set(root + name, text); version++; revisions.changed(root + name, root, structural); };
  return { root, reader, documents, request, reads, change, tracking, enumerations: () => enumerations };
}

test('编辑脚本后批量诊断刷新静态和动态更新字段，保留事件类型检查', async () => {
  const text = '{{later}} {{other}} <view bindtap="count"/>';
  const graph = fixture({ 'page.wxml': text, 'page.ts': 'Page({data:{count:1},update(){this.setData({later:1})}})' });
  const resolver = createScriptResolver(graph.reader);
  /** 每次诊断使用当前草稿，核对警告代码和原文范围。 */
  const check = async () => {
    const request = { ...graph.request('page.wxml'), analysisScope: {} };
    const results = await resolver.diagnoseExpressions!(request, templateExpressions(text));
    return results.flatMap((items) => items?.map((item) => [item.code, text.slice(item.range.start, item.range.end)]) ?? []);
  };
  try {
    assert.deepEqual(await check(), [['unknown-variable', 'other'], ['invalid-handler', 'count']]);
    graph.change('page.ts', 'Page({data:{count:1},update(){this.setData({other:1})}})');
    assert.deepEqual(await check(), [['unknown-variable', 'later'], ['invalid-handler', 'count']]);
    graph.change('page.ts', 'Page({data:{count:1},update(obj){this.setData(obj)}})');
    assert.deepEqual(await check(), [['invalid-handler', 'count']]);
  } finally { graph.tracking.dispose(); }
});

test('声明按配置归属读取，隔离嵌套工作树并保留显式共享声明', async () => {
  const graph = fixture({
    'apps/a/tsconfig.json': '{"include":["src/**/*","../../shared-types/**/*"]}',
    'apps/a/src/page.ts': `import type {Model} from 'contract';Page({data:{model:{} as Model}});`,
    'apps/a/src/page.wxml': '{{model.}}',
    'apps/a/local.d.ts': `declare module 'contract' {export interface Model {title:string}}`,
    'shared-types/shared.d.ts': `declare module 'contract' {export interface Model {shared:boolean}}`,
    'apps/a/.claude/worktrees/old/local.d.ts': `declare module 'contract' {export interface Model {wrong:number}}`,
    'apps/b/local.d.ts': `declare module 'contract' {export interface Model {other:number}}`,
  });
  const request = { ...graph.request('apps/a/src/page.wxml', 8), deferCompletionDetails: true };
  const items = await createScriptResolver(graph.reader).complete!(request, { text: 'model.', range: { start: 2, end: 8 }, bindings: [] });
  assert.deepEqual(items.map((item) => item.label).sort(), ['shared', 'title']);
  assert.ok(!graph.reads.some((uri) => uri.includes('/worktrees/') || uri.includes('/apps/b/')));
});

test('并发候选各自保留包依赖，共用配置而不混入另一个包', async () => {
  const graph = fixture({ 'package.json': '{}', 'page.ts': '',
    'node_modules/one/package.json': '{"source":"./src/index.ts"}',
    'node_modules/two/package.json': '{"source":"./src/index.ts"}',
  });
  const files = createProjectFileResolver(graph.reader, graph.root + 'page.ts');
  const [one, two] = await Promise.all([files.resolve!('one', graph.root + 'page.ts', 'script'), files.resolve!('two', graph.root + 'page.ts', 'script')]);
  assert.ok(one.dependencies.some((item) => item.uri.includes('/one/package.json')));
  assert.ok(two.dependencies.some((item) => item.uri.includes('/two/package.json')));
  assert.ok(!one.dependencies.some((item) => item.uri.includes('/two/')));
  assert.ok(!two.dependencies.some((item) => item.uri.includes('/one/')));
});

test('优先候选已经命中后不再读取低优先级扩展名，缺失新增仍及时失效', async () => {
  const graph = fixture({ 'page.ts': `import {value} from './found';Page({data:{value}});`, 'page.wxml': '{{value}}', 'found.ts': 'export const value=1;' });
  const project = new ScriptProject(graph.reader, graph.request('page.wxml'), {});
  assert.ok(await project.create());
  assert.ok(graph.reads.includes(graph.root + 'found.ts'));
  assert.ok(!graph.reads.some((uri) => /found\.(?:tsx|js|jsx|d\.ts)$/.test(uri)));
  graph.change('found.ts', 'export const value="新值";');
  const updated = await new ScriptProject(graph.reader, graph.request('page.wxml'), {}).create();
  assert.match(updated!.program.getSourceFile(graph.root + 'found.ts')!.text, /新值/);
});

test('受限组件元数据复用保留不完整标记，版本和源码变更不能借用旧位置', async () => {
  const graph = fixture({ 'page.wxml': '<card/>', 'card.ts': `import './heavy';Component({properties:{/** 标题 */title:String}});`, 'heavy.ts': 'export const value=1;' });
  const scripts = createComponentScriptResolver(graph.reader, () => ({ maxFiles: 1 }));
  const first = await scripts.inspect(graph.request('page.wxml'), graph.root + 'card.ts');
  const second = await scripts.inspect(graph.request('page.wxml'), graph.root + 'card.ts');
  assert.equal(first?.complete, false); assert.equal(second?.complete, false); assert.deepEqual(second?.properties, first?.properties);
  graph.change('card.ts', '\nComponent({properties:{/** 新说明 */title:Number}});');
  const updated = await scripts.inspect(graph.request('page.wxml'), graph.root + 'card.ts');
  assert.match(updated!.properties[0]!.description, /新说明/); assert.equal(updated!.properties[0]!.type, 'number');
  assert.equal(updated!.properties[0]!.definitions[0]!.version, 2);
});

test('模板并发查询共享调用图，跨文件复用与编辑后的 data 坐标保持准确', async () => {
  const graph = fixture({ 'page.wxml': '<import src="./card.wxml"/><import src="./other.wxml"/><template is="card" data="{{title:label}}"/><template is="other" data="{{title:label}}"/>',
    'page.ts': `Page({data:{/** 原说明 */label:'标题'}});`,
    'card.wxml': '<template name="card">{{title}}</template>', 'other.wxml': '<template name="other">{{title}}</template>',
  });
  const scripts = createTemplateResolver(graph.reader, createScriptResolver(graph.reader));
  const query = (name: string) => { const current = graph.request(name, graph.documents.get(graph.root + name)!.indexOf('{{title}}') + 5); return { current, expression: { text: 'title', range: { start: current.document.text.indexOf('{{title}}') + 2, end: current.document.text.indexOf('{{title}}') + 7 }, bindings: [] } }; };
  const first = query('card.wxml');
  const [hover, targets] = await Promise.all([scripts.hover!(first.current, first.expression), scripts.resolve(first.current, first.expression)]);
  assert.match(hover!.description, /原说明/); assert.equal(targets[0]!.uri, graph.root + 'page.wxml'); assert.equal(graph.enumerations(), 1);
  const other = query('other.wxml'); await scripts.hover!(other.current, other.expression); assert.equal(graph.enumerations(), 1);
  graph.reads.length = 0;
  graph.change('page.wxml', '\n' + graph.documents.get(graph.root + 'page.wxml'));
  const updated = await scripts.resolve(first.current, first.expression);
  assert.equal(updated[0]!.range.start, targets[0]!.range.start + 1);
  assert.ok(!graph.reads.includes(graph.root + 'other.wxml'));
});

test('模板调用图的首个请求取消后，其他调用者仍取得正确说明', async () => {
  const graph = fixture({ 'page.wxml': '<include src="./card.wxml"/>', 'page.ts': `Page({data:{/** 共享说明 */title:'值'}});`, 'card.wxml': '{{title}}' });
  let entered!: () => void, release!: () => void, enumerations = 0;
  const ready = new Promise<void>((resolve) => { entered = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const reader: WorkspaceReader = { ...graph.reader, findFiles: async (...args) => { enumerations++; entered(); await gate; return graph.reader.findFiles!(...args); } };
  const scripts = createTemplateResolver(reader, createScriptResolver(reader));
  const cancellation = { isCancellationRequested: false }, expression = { text: 'title', range: { start: 2, end: 7 }, bindings: [] };
  const first = scripts.hover!({ ...graph.request('card.wxml', 5), cancellation }, expression);
  const second = scripts.hover!(graph.request('card.wxml', 5), expression);
  await ready; await new Promise<void>((resolve) => setImmediate(resolve)); cancellation.isCancellationRequested = true; release();
  assert.equal(await first, undefined); assert.match((await second)!.description, /共享说明/); assert.equal(enumerations, 1);
});

test('批量模板诊断区分循环内外的位置，调用方编辑后丢弃整批旧结果', async () => {
  const page = '<import src="./shared"/><template is="tile" data="{{rows:list}}"/>';
  const template = '<template name="tile"><view wx:for="{{rows}}" wx:for-item="row">{{row}}</view>{{row}}</template>';
  const graph = fixture({ 'page.wxml': page, 'shared.wxml': template });
  const expressions = templateExpressions(template).filter((item) => item.text === 'row');
  let edit = false;
  const resolver = createTemplateResolver(graph.reader, { resolve: () => [], diagnoseExpressions: async (_request, batch) => {
    assert.deepEqual(batch.map((item) => item.bindings.some((binding) => binding.name === 'row')), [true, false]);
    assert.deepEqual(batch.map((item) => item.contexts?.[0]?.uri), [graph.root + 'page.wxml', graph.root + 'page.wxml']);
    if (edit) graph.change('page.wxml', '\n' + page);
    return batch.map(() => []);
  } });
  try {
    assert.deepEqual(await resolver.diagnoseExpressions!(graph.request('shared.wxml'), expressions), [[], []]);
    edit = true;
    assert.deepEqual(await resolver.diagnoseExpressions!(graph.request('shared.wxml'), expressions), []);
  } finally { graph.tracking.dispose(); }
});

test('工作区检查复用跨入口磁盘模板图，命中和增量更新都保留路径问题', async () => {
  const text = '<template name="row">{{title}}</template>';
  const graph = fixture({ 'first.wxml': text, 'second.wxml': text, 'page.wxml': '<import src="./first"/><template is="row"/>' });
  const navigation = createNavigationTracking();
  const reader: WorkspaceReader = { ...graph.reader, navigation,
    async read(uri) {
      const snapshot = await graph.reader.read(uri);
      return snapshot && { text: snapshot.text };
    },
    fileResolver: () => ({ dependencies: [], candidates: async (_reference, from) => {
      navigation.record({ code: 'budget', message: '路径配置达到预算', uri: from });
      navigation.record({ code: 'error', message: '路径候选不完整', uri: from });
      return [];
    } }),
  };
  const targets = ['first.wxml', 'second.wxml'].map((name) => ({ uri: graph.root + name, languageId: 'wxml' }));
  /** 用同一检查提供器验证文件清单、路径报告和当前调用方。 */
  const check = () => checkWorkspace(reader, targets, [{ id: 'template', name: '模板', languages: ['wxml'], active: () => true,
    provide: async (request) => (await componentContexts(reader, { ...request, offset: text.indexOf('title') })).map((item) => ({
      code: 'caller', message: item.uri, severity: 'warning', range: { start: 0, end: 1 },
    })),
  }], { cancellation: { isCancellationRequested: false } });
  try {
    const first = await check();
    assert.equal(first.report.status, 'incomplete');
    assert.deepEqual(first.report.findings.map((item) => item.uri), [targets[0]!.uri]);
    assert.deepEqual(first.report.issues.map((issue) => issue.message), Array(2).fill(['路径配置达到预算', '路径候选不完整']).flat());
    assert.equal(graph.enumerations(), 1);
    const warm = await check();
    assert.deepEqual(warm.report.issues, first.report.issues);
    assert.deepEqual(warm.report.findings, first.report.findings);
    graph.change('page.wxml', '<import src="./first"/>');
    const changed = await check();
    assert.deepEqual(changed.report.findings, []);
    assert.deepEqual(changed.report.issues, first.report.issues);
    assert.equal(graph.enumerations(), 1);
    await navigation.capture(() => componentContexts(reader, { ...graph.request('first.wxml'), offset: text.indexOf('title') }));
    assert.equal(graph.enumerations(), 2);
  } finally { navigation.dispose(); graph.tracking.dispose(); }
});

test('同一调用位置命中后仍随草稿更新绑定名称、集合与源码范围', async () => {
  const template = '<template name="row">{{title}}</template>';
  const caller = '<import src="./shared"/><view wx:for="{{items}}" wx:for-item="item"><template is="row"/></view>';
  const graph = fixture({ 'shared.wxml': template, 'page.wxml': caller });
  /** 当前页与模板分别使用各自的草稿版本。 */
  const lookup = async () => (await componentContexts(graph.reader, graph.request('shared.wxml', template.indexOf('title'))))[0]!.scopes[0]!;
  try {
    const cold = await lookup();
    assert.deepEqual(await lookup(), cold);
    const changed = '\n' + caller.replace('{{items}}', '{{orders}}').replace('="item"', '="order"');
    graph.change('page.wxml', changed);
    const current = await lookup();
    assert.equal(current.version, 2);
    const item = current.bindings.find((binding) => binding.kind === 'item')!;
    assert.equal(item.name, 'order');
    assert.equal(item.collection, 'orders');
    assert.equal(changed.slice(item.range.start, item.range.end), 'order');
    assert.equal(cold.bindings[0]!.name, 'item');
  } finally { graph.tracking.dispose(); }
});

test('逐次编辑调用、定义和 include 后的增量图与独立冷图相同', async () => {
  const item = '<template name="tile">{{value}}</template>';
  const call = '<import src="./shared"/><template is="tile" data="{{value:title}}"/>';
  const graph = fixture({ 'shared.wxml': item, 'one.wxml': call, 'two.wxml': call, 'part.wxml': call,
    'outer.wxml': '<include src="./part"/>', 'other.wxml': item });
  /** 冷图重新读取相同内容，比较时剔除夹具为所有文件共用的测试版本号。 */
  const verify = async () => {
    const request = graph.request('shared.wxml', graph.documents.get(graph.root + 'shared.wxml')!.indexOf('value'));
    const actual = await componentContexts(graph.reader, request);
    const cold = await componentContexts({ root: graph.reader.root, read: graph.reader.read, findFiles: graph.reader.findFiles! }, request);
    const normalize = (contexts: typeof actual) => contexts.map(({ uri, scopes }) => ({ uri, scopes: scopes.map(({ version: _version, ...scope }) => scope) }));
    assert.deepEqual(normalize(actual), normalize(cold));
    return actual;
  };
  try {
    await verify();
    graph.change('two.wxml', '\n' + call + '<template is="tile"/>');
    const edited = await verify();
    assert.ok(edited.filter((context) => context.uri.endsWith('/two.wxml')).every((context) => context.scopes[0]!.version === 2));
    assert.equal(graph.enumerations(), 3);
    graph.change('shared.wxml', '\n' + item); await verify();
    graph.change('shared.wxml', item.replace('name="tile"', 'name="new"')); assert.deepEqual(await verify(), []);
    graph.change('one.wxml', call.replace('is="tile"', 'is="new"')); await verify();
    graph.change('part.wxml', call.replace('is="tile"', 'is="new"')); await verify();
    graph.change('outer.wxml', '<include src="./two"/>'); await verify();
    graph.change('one.wxml', '<template is="new"/>'); await verify();
    graph.change('added.wxml', call.replace('is="tile"', 'is="new"'), true); await verify();
  } finally { graph.tracking.dispose(); }
});
