import assert from 'node:assert/strict';
import test from 'node:test';
import type { LanguageRequest, WorkspaceReader } from '../src/api';
import { createCheckpoint } from '../src/core/cooperative';
import { templateExpressions, expressionAt, clearExpressionCache } from '../src/languages/wxml/expression';
import { templateNodes } from '../src/languages/wxml/template-document';
import { templateDiagnostics } from '../src/languages/wxml/checks';
import { createScriptResolver } from '../src/languages/typescript';
import { directTemplateNames } from '../src/languages/typescript/direct-definition';
import { ScriptProject } from '../src/languages/typescript/project';
import { createDependencyTracking } from '../src/adapters/vscode/dependency-tracking';
import { createWorkspaceRevisions } from '../src/core/workspace-revisions';
import { createTemplateResolver } from '../src/languages/wxml/template-project';
import { createWxmlPlugin } from '../src/languages/wxml';

/** 固定文档版本由测试显式推进，读取记录用于发现无关依赖展开。 */
function fixture(files: Record<string, string>) {
  const root = 'file:///interaction/';
  const documents = new Map(Object.entries(files).map(([name, text]) => [root + name, text]));
  const versions = new Map<string, number>(), reads: string[] = [];
  const reader: WorkspaceReader = { root: () => root, revision: (uri) => String(versions.get(uri) ?? 0), read: async (uri) => {
    reads.push(uri); const text = documents.get(uri); return text === undefined ? undefined : { text };
  } };
  const request: LanguageRequest = { document: { uri: root + 'page.wxml', text: '{{}}', version: 1, languageId: 'wxml' }, offset: 2, cancellation: { isCancellationRequested: false } };
  return { root, documents, versions, reads, reader, request };
}

test('表达式索引复用完整快照，保留嵌套循环、事件右边界和模板对象语法', () => {
  const text = `<!--{{ignored}}--><view wx:for="{{rows}}" wx:for-item="row"><text>{{row.name}}</text><button bindtap="save"/><template is="item" data="{{label:row.name}}"/></view><wxs module="m">const ignored='{{hidden}}';</wxs>`;
  const expressions = templateExpressions(text);
  assert.equal(templateExpressions(text), expressions);
  assert.equal(templateNodes(text), templateNodes(text));
  assert.deepEqual(expressions.map((item) => item.text), ['rows', 'row.name', 'save', 'label:row.name']);
  assert.deepEqual(expressions[0]!.bindings, []);
  assert.ok(expressions[1]!.bindings.some((binding) => binding.name === 'row' && binding.collection === 'rows'));
  assert.equal(expressions[3]!.objectLiteral, true);
  assert.equal(expressionAt(text, expressions[2]!.range.end)?.event, true);
  assert.equal(expressionAt(text, text.indexOf('ignored')), undefined);
  assert.notEqual(templateExpressions(text + '\n'), expressions);
  clearExpressionCache();
  assert.notEqual(templateExpressions(text), expressions);
});

test('诊断一次枚举真实表达式并保留 WXS 模块，不重复分析事件插值', async () => {
  const { request } = fixture({});
  const text = `<view a="{{title}}" bindtap="{{handler}}" catchtap="save"/><wxs module="m" src="./m.wxs"/><!--{{ignored}}-->`;
  const calls: string[] = [];
  await templateDiagnostics({ ...request, document: { ...request.document, text } }, { resolve: () => [], analyze: (_request, expression) => {
    calls.push(expression.text); assert.equal(expression.modules?.[0]?.name, 'm'); return undefined;
  } });
  assert.deepEqual(calls, ['title', 'handler', 'save']);
});

test('批量诊断让出线程后响应取消，不发布部分结果', async () => {
  const { request } = fixture({});
  const cancellation = { isCancellationRequested: false };
  setImmediate(() => { cancellation.isCancellationRequested = true; });
  let calls = 0;
  const diagnostics = await templateDiagnostics({ ...request, cancellation, checkpoint: createCheckpoint(0), document: { ...request.document, text: '<view>{{title}}</view>'.repeat(100) } }, { resolve: () => [], analyze: () => { calls++; return undefined; } });
  assert.deepEqual(diagnostics, []);
  assert.equal(calls, 0, '取消事件能在首个分析批次前被宿主处理');
});

test('轻量补全覆盖完整静态成员，选中后读取详情且草稿变化立即生效', async () => {
  const { root, documents, versions, reads, reader, request } = fixture({
    'page.ts': `import base from './base';import './heavy';Component({behaviors:[base],data:{local:1},methods:{save(){}}});`,
    'base.ts': `import {colors} from './colors';export default Behavior({data:{...colors},methods:{reset(){}}});`,
    'colors.ts': `export const colors={/** 颜色说明 */ label:'甲'};`,
    'heavy.ts': `export const unused={nested:{value:1}};`,
  });
  const scripts = createScriptResolver(reader);
  const expression = { text: '', range: { start: 2, end: 2 }, bindings: [] };
  const deferred = await scripts.complete!({ ...request, deferCompletionDetails: true }, expression);
  assert.deepEqual(deferred.map((item) => item.label).sort(), ['label', 'local', 'reset', 'save']);
  assert.ok(!reads.some((uri) => /heavy/.test(uri)), '候选列表不加载无关方法依赖');
  const label = deferred.find((item) => item.label === 'label')!;
  const before = reads.length;
  assert.equal(await label.resolve!({ isCancellationRequested: true }), undefined);
  assert.equal(reads.length, before);
  assert.equal((await label.resolve!({ isCancellationRequested: false }))?.documentation, '颜色说明');
  assert.ok(!reads.some((uri) => /heavy/.test(uri)), '字面量详情不触发完整类型图');
  const complete = await scripts.complete!(request, expression);
  assert.deepEqual(deferred.map((item) => item.label).sort(), complete.map((item) => item.label).sort());
  documents.set(root + 'colors.ts', `export const colors={/** 新颜色说明 */ label:'乙', extra:true};`);
  versions.set(root + 'colors.ts', 1);
  assert.equal((await label.resolve!({ isCancellationRequested: false }))?.documentation, '新颜色说明');
  assert.ok((await scripts.complete!({ ...request, deferCompletionDetails: true }, expression)).some((item) => item.label === 'extra'));
});

test('延迟详情区分成员和页面同名字段，组件参数继续使用运行时类型', async () => {
  const { reader, request } = fixture({ 'page.ts': `const props={label:'默认'};Component({properties:props,data:{name:'页面',user:{name:'用户'}}});` });
  const scripts = createScriptResolver(reader);
  const expression = { text: 'user.n', range: { start: 2, end: 8 }, bindings: [] };
  const current = { ...request, document: { ...request.document, text: '{{user.n}}' }, offset: 8 };
  const member = (await scripts.complete!({ ...current, deferCompletionDetails: true }, expression)).find((item) => item.label === 'name')!;
  const full = (await scripts.complete!(current, expression)).find((item) => item.label === 'name')!;
  assert.deepEqual(await member.resolve!({ isCancellationRequested: false }), { detail: full.detail, documentation: full.documentation });
  const rootExpression = { text: '', range: { start: 2, end: 2 }, bindings: [] };
  const prop = (await scripts.complete!({ ...request, deferCompletionDetails: true }, rootExpression)).find((item) => item.label === 'label')!;
  const original = (await scripts.complete!(request, rootExpression)).find((item) => item.label === 'label')!;
  assert.deepEqual(await prop.resolve!({ isCancellationRequested: false }), { detail: original.detail, documentation: original.documentation });
});

test('动态状态和开放 Record 不使用不完整的静态候选，事件保留函数筛选', async () => {
  for (const text of [
    `function data(){return {label:'甲'}};Page({data});`,
    `const data:Record<string,string>={} as any;Page({data});`,
    `type Record<K,V>={label:V};const data:Record<'other',string>={} as any;Page({data});`,
  ]) {
    const { reader, request } = fixture({ 'page.ts': text });
    assert.equal(await directTemplateNames(reader, request, { text: '', range: { start: 2, end: 2 }, bindings: [] }, {}), undefined);
  }
  const { reader, request } = fixture({ 'page.ts': `Page({data:{label:'甲'},save(){}});` });
  const scripts = createScriptResolver(reader), expression = { text: '', range: { start: 2, end: 2 }, bindings: [], event: true };
  assert.deepEqual((await scripts.complete!({ ...request, deferCompletionDetails: true }, expression)).map((item) => item.label), ['save']);
});

test('只有文件待加载时直接读取首选候选，一轮不重复查询同一路径', async () => {
  const { root, reader, reads, request } = fixture({ 'model.ts': '', 'model.tsx': '' });
  const first = root + 'model.ts';
  let probes = 0;
  const project = new ScriptProject({ ...reader, lookup(uri) {
    if (uri === first) probes++;
    return undefined;
  } }, request, {});
  assert.equal(await project.navigationModule('./model', root + 'page.ts'), first);
  assert.equal(probes, 1);
  assert.ok(!reads.includes(root + 'model.tsx'));
});

test('让出线程时另一查询已读入优先候选，恢复后不读取后续声明文件', async () => {
  const { root, reader, reads, request } = fixture({ 'model.tsx': '', 'model.d.ts': '' });
  const preferred = root + 'model.tsx';
  const project = new ScriptProject(reader, { ...request, checkpoint: async () => {
    // 首个 .ts 候选缺失后，模拟共享项目的另一查询先读入 .tsx。
    if (reads.includes(root + 'model.ts') && !reads.includes(preferred)) await project.navigationSource(preferred);
    return true;
  } }, {});
  assert.equal(await project.navigationModule('./model', root + 'page.ts'), preferred);
  assert.equal(reads.filter((uri) => uri === preferred).length, 1);
  assert.ok(!reads.includes(root + 'model.d.ts'));
});

test('已核验模块正文可以同步入图，且不会抢占新增的高优先级候选', async () => {
  const { root, documents, versions, reader, reads, request } = fixture({
    'page.ts': 'import { label } from "./model"; Page({data:{label}});',
    'model.tsx': 'export const label = "备用";',
  });
  const preferred = root + 'model.ts', fallback = root + 'model.tsx';
  const fileReader: WorkspaceReader = { ...reader, lookup(uri) {
    if (uri === preferred && !documents.has(uri)) return { kind: 'missing', dependencies: [{ uri, revision: reader.revision!(uri) }] };
    if (uri === fallback) return { kind: 'file', document: { text: documents.get(uri)!, version: 7 }, dependencies: [{ uri, revision: reader.revision!(uri) }] };
    return undefined;
  } };
  const initial = new ScriptProject(fileReader, request, {});
  assert.ok((await initial.create())?.program.getSourceFile(fallback));
  assert.equal(initial.documents.get(fallback)?.version, 7);
  assert.ok(!reads.includes(fallback), '线程已有正文时不再异步读取备用文件');

  documents.set(preferred, 'export const label = 12;');
  versions.set(preferred, 1);
  const changed = new ScriptProject(fileReader, request, {});
  assert.ok((await changed.create())?.program.getSourceFile(preferred));
  assert.ok(!changed.sources.has(fallback), '同步快照不应覆盖优先扩展名');
});

test('首次诊断的两路工作可重叠，取消重试和随后编辑保留诊断顺序', async () => {
  const { reader, request } = fixture({});
  const document = { ...request.document, text: '<view>{{value}}</view>' };
  const scopes: (object | undefined)[] = [];
  let release = () => {}, gate: Promise<void>;
  const features = createWxmlPlugin(undefined, {
    resolve: () => [],
    analyze: () => undefined,
    async diagnoseExpressions(current) {
      scopes.push(current.analysisScope);
      await gate;
      return [[{ code: 'name', range: { start: 8, end: 13 }, severity: 'warning', message: '名称' }]];
    },
  }, undefined, {
    definition: () => [], hover: () => undefined,
    diagnostics(current) {
      scopes.push(current.analysisScope);
      return current.cancellation.isCancellationRequested ? [] : [{ code: 'component', range: { start: 1, end: 5 }, severity: 'warning', message: '组件' }];
    },
  }, { ...reader, capture: async (provide) => ({ value: await provide(), dependencies: [] }) })
    .setup({ logger: { info() {}, error() {} }, subscriptions: { add: (item) => item } });

  for (const version of [1, 2, 3]) {
    scopes.length = 0;
    gate = new Promise<void>((resolve) => { release = resolve; });
    const cancellation = { isCancellationRequested: false };
    const pending = features.diagnostics!.provide({ ...request, document: { ...document, version }, cancellation });
    await new Promise<void>((resolve) => setImmediate(resolve));
    try {
      assert.equal(scopes.length, version < 3 ? 2 : 1);
      if (version < 3) assert.notEqual(scopes[0], scopes[1]);
      if (version === 1) cancellation.isCancellationRequested = true;
    } finally { release(); }
    const result = await pending;
    if (version !== 1) assert.deepEqual(result.map((item) => item.code), ['name', 'component']);
    if (version === 3) assert.equal(scopes[0], scopes[1]);
  }
});

test('普通表达式的干净诊断随脚本图失效，模板文档开头变化仍返回新坐标', async () => {
  const { root, reader, request, documents, versions } = fixture({
    'page.ts': 'Page({data:{model:{label:"甲"}}});',
  });
  const scripts = createScriptResolver(reader);
  /** 插入带代理对的注释，校验坐标按 UTF-16 字符移动。 */
  const check = (prefix = '') => {
    const document = { ...request.document, text: prefix + '{{model.label}}', version: prefix.length + 1 };
    return scripts.diagnoseExpressions!({ ...request, document, analysisScope: {} }, templateExpressions(document.text));
  };
  assert.deepEqual(await check(), [[]]);
  assert.deepEqual(await check('<!--😀-->'), [[]]);

  documents.set(root + 'page.ts', 'Page({data:{model:{other:"甲"}}});');
  versions.set(root + 'page.ts', 1);
  const findings = (await check())[0]!;
  assert.equal(findings[0]?.code, 'unknown-member');
  const prefix = '<!--😀-->\r\n';
  const moved = (await check(prefix))[0]!;
  assert.deepEqual(moved, findings.map((item) => ({ ...item, range: { start: item.range.start + prefix.length, end: item.range.end + prefix.length } })));
});

test('继承配置的路径别名在首选文件新建后从备用目录切回首选目录', async () => {
  const { root, documents, versions, reader, request } = fixture({
    'tsconfig.json': '{"extends":"./base.json"}',
    'base.json': '{"compilerOptions":{"baseUrl":".","paths":{"@models/*":["preferred/*","fallback/*"]}}}',
    'fallback/card.ts': '',
  });
  const resolve = () => new ScriptProject(reader, request, {}).navigationModule('@models/card', root + 'page.ts');
  assert.equal(await resolve(), root + 'fallback/card.ts');
  documents.set(root + 'preferred/card.ts', '');
  versions.set(root + 'preferred/card.ts', 1);
  assert.equal(await resolve(), root + 'preferred/card.ts');
});

test('路径探测在检查点取消后结束，后续请求仍能读取首选候选', async () => {
  const { root, reader, reads, request } = fixture({ 'model.ts': '' });
  const cancellation = { isCancellationRequested: false };
  const cancelled = new ScriptProject(reader, { ...request, cancellation, checkpoint: async () => {
    cancellation.isCancellationRequested = true;
    return false;
  } }, {});
  assert.equal(await cancelled.navigationModule('./model', root + 'page.ts'), undefined);
  assert.ok(!reads.includes(root + 'model.ts'));
  const active = new ScriptProject(reader, request, {});
  assert.equal(await active.navigationModule('./model', root + 'page.ts'), root + 'model.ts');
});

test('脚本空白修改复用导入路径，新增缺失依赖和配置变化仍重新解析', async () => {
  const { root, documents, versions, reads, reader, request } = fixture({
    'page.ts': `import {title} from './model';Page({data:{title}});`,
    'model.ts': `import './later';export const title='甲';`,
  });
  const first = await new ScriptProject(reader, request, {}).create();
  assert.ok(first); const firstReads = reads.length;
  reads.length = 0;
  documents.set(root + 'page.ts', documents.get(root + 'page.ts') + '\n'); versions.set(root + 'page.ts', 1);
  const next = await new ScriptProject(reader, request, {}).create();
  assert.ok(next); assert.notEqual(next!.program, first!.program);
  assert.ok(reads.length < firstReads / 2, '导入不变时不重复扩展名和缺失路径探测');
  documents.set(root + 'later.ts', `export const ready=true;`); versions.set(root + 'later.ts', 1); versions.set(root, 1);
  const added = await new ScriptProject(reader, request, {}).create();
  assert.ok(added!.program.getSourceFile(root + 'later.ts'), '阴性模块缓存跟随文件创建失效');
  documents.set(root + 'tsconfig.json', '{"compilerOptions":{"strict":true}}'); versions.set(root + 'tsconfig.json', 1);
  assert.equal((await new ScriptProject(reader, request, {}).create())!.program.getCompilerOptions().strict, true);
});

test('多个组件共用脚本时，配置修订的核验次数不随缓存导入数增长', async () => {
  const models = Array.from({ length: 32 }, (_, index) => 'model' + index);
  const { root, reader, request } = fixture({
    'tsconfig.json': '{}', 'first.ts': "import './shared';", 'second.ts': "import './shared';",
    'shared.ts': models.map((name) => "import './" + name + "';").join('\n'),
    ...Object.fromEntries(models.map((name) => [name + '.ts', 'export {};'])),
  });
  let checks = 0;
  const tracking = createDependencyTracking((uri) => {
    if (uri === root + 'tsconfig.json') checks++;
    return reader.revision!(uri);
  });
  const tracked = { ...reader, revision: tracking.observe, capture: tracking.capture };
  try {
    await new ScriptProject(tracked, request, {}).create(root + 'first.ts');
    checks = 0;
    const second = await tracking.capture(() => new ScriptProject(tracked, request, {}).create(root + 'second.ts'));
    assert.ok(second.value?.program.getSourceFile(root + 'model31.ts'));
    assert.ok(second.dependencies.some((item) => item.uri === root + 'tsconfig.json'));
    assert.ok(second.dependencies.some((item) => item.uri === root + 'model31.ts'));
    assert.ok(checks < models.length, '配置修订重复读取 ' + checks + ' 次');
  } finally { tracking.dispose(); }
});

test('共享模块在建图期间出现首选文件时，后续读取不能覆盖首次观察的修订', async () => {
  const { root, documents, versions, reader, request } = fixture({
    'first.ts': "import './shared';", 'second.ts': "import './shared';",
    'shared.ts': "import './model';", 'model.tsx': 'export {};',
  });
  let building: ScriptProject | undefined;
  const changing: WorkspaceReader = { ...reader, read: async (uri) => {
    if (building && uri === root + 'model.tsx' && !documents.has(root + 'model.ts')) {
      documents.set(root + 'model.ts', 'export {};');
      versions.set(root + 'model.ts', 1);
      await building.navigationSource(root + 'model.ts');
    }
    return reader.read(uri);
  } };
  assert.ok(await new ScriptProject(changing, request, {}).create(root + 'first.ts'));
  building = new ScriptProject(changing, request, {});
  // 提前读入入口，沿用按需导航已有的快照，直接验证本次建图。
  await building.navigationSource(root + 'second.ts');
  assert.equal(await building.create(root + 'second.ts'), undefined);
  const fresh = await new ScriptProject(changing, request, {}).create(root + 'second.ts');
  assert.ok(fresh);
  assert.ok(fresh.program.getSourceFile(root + 'model.ts'));
  assert.equal(fresh.program.getSourceFile(root + 'model.tsx'), undefined);
});

test('独立导航命中同一模块时，每个查询仍观察首选缺失文件与实际目标', async () => {
  const { root, reader, request } = fixture({ 'model.tsx': 'export {};' });
  const tracking = createDependencyTracking(reader.revision!);
  const project = new ScriptProject({ ...reader, revision: tracking.observe, capture: tracking.capture }, request, {});
  const navigate = () => project.navigationModule('./model', root + 'page.ts');
  try {
    assert.equal(await navigate(), root + 'model.tsx');
    const second = await tracking.capture(navigate);
    assert.equal(second.value, root + 'model.tsx');
    const observed = second.dependencies.map((item) => item.uri);
    assert.ok(observed.includes(root + 'model.ts'));
    assert.ok(observed.includes(root + 'model.tsx'));
  } finally { tracking.dispose(); }
});

test('共享配置快照后，独立导航仍追踪继承配置和模块自己的首选候选', async () => {
  const { root, documents, versions, reader, request } = fixture({
    'tsconfig.json': '{"extends":"./base.json"}',
    'base.json': '{"compilerOptions":{"baseUrl":".","paths":{"@/*":["src/*"]}}}',
    'src/item.tsx': 'export const tag = "旧候选";',
  });
  const tracking = createDependencyTracking(reader.revision!);
  const tracked = { ...reader, revision: tracking.observe, capture: tracking.capture };
  const project = new ScriptProject(tracked, request, {});
  const navigate = () => tracking.capture(() => project.navigationModule('@/item', root + 'page.ts'));
  try {
    assert.equal((await navigate()).value, root + 'src/item.tsx');
    const hit = await navigate();
    const dependencies = new Map(hit.dependencies.map((item) => [item.uri, item.revision]));
    for (const path of ['tsconfig.json', 'base.json', 'src/item.ts', 'src/item.tsx']) assert.equal(dependencies.get(root + path), '0', path);
    documents.set(root + 'base.json', documents.get(root + 'base.json') + '\n');
    versions.set(root + 'base.json', 1);
    documents.set(root + 'src/item.ts', 'export const tag = "新候选";');
    versions.set(root + 'src/item.ts', 1);
    const fresh = new ScriptProject(tracked, request, {});
    const updated = await tracking.capture(() => fresh.navigationModule('@/item', root + 'page.ts'));
    assert.equal(updated.value, root + 'src/item.ts');
    assert.ok(updated.dependencies.some((item) => item.uri === root + 'base.json' && item.revision === '1'));
  } finally { tracking.dispose(); }
});

test('组件图连续入缓存时保留最近两个页面，切页淘汰后仍按脚本修订重建', async () => {
  const cards = Array.from({ length: 9 }, (_, index) => 'card' + index + '.ts');
  const { root, reader, request, documents, versions } = fixture({
    'page.ts': 'Page({data:{title:"首页"}});', 'second.ts': 'Page({data:{title:"第二页"}});', 'third.ts': 'Page({data:{title:"第三页"}});',
    ...Object.fromEntries(cards.map((name) => [name, 'Component({properties:{count:Number}});'])),
  });
  const page = (name: string, text = '{{title}}', settings = {}) => new ScriptProject(reader, {
    ...request, document: { ...request.document, uri: root + name + '.wxml', text },
  }, settings).create();
  const scanComponents = async () => {
    for (const card of cards) assert.ok(await new ScriptProject(reader, request, { preferImplementations: true }).create(root + card));
  };
  const first = await page('page'), second = await page('second');
  assert.ok(first && second);
  // 同一页面的两种设置只占一个页面保护位置。
  const variant = await page('page', '{{title}}', { maxFiles: 200 });
  assert.ok(variant);
  await scanComponents();
  assert.equal((await page('page', '{{title}}<!-- 草稿 -->', { maxFiles: 200 }))?.program, variant.program);
  assert.equal((await page('second', '{{title}}<!-- 草稿 -->'))?.program, second.program);
  const third = await page('third');
  assert.ok(third);
  await scanComponents();
  assert.equal((await page('third'))?.program, third.program);
  assert.equal((await page('second'))?.program, second.program);
  assert.notEqual((await page('page', '{{title}}', { maxFiles: 200 }))?.program, variant.program);
  documents.set(root + 'second.ts', 'Page({data:{title:42}});');
  versions.set(root + 'second.ts', 1);
  const changed = await page('second');
  assert.notEqual(changed?.program, second.program);
  assert.match(changed?.entry.text ?? '', /title:42/);
});

test('具名模板连续查询复用调用图，调用者编辑和新增页面使索引失效', async () => {
  const { root, documents, reads, reader } = fixture({
    'page.wxml': `<import src="./shared.wxml"/><template is="item" data="{{label:title}}"/>`,
    'shared.wxml': `<template name="item">{{label}}</template>`,
  });
  const revisions = createWorkspaceRevisions(), tracking = createDependencyTracking(revisions.revision);
  const shared: WorkspaceReader = { ...reader, revision: tracking.observe, capture: tracking.capture,
    read: async (uri) => { tracking.observe(uri); return reader.read(uri); },
    findFiles: async () => [...documents.keys()].filter((uri) => uri.endsWith('.wxml')) };
  const text = documents.get(root + 'shared.wxml')!;
  const request: LanguageRequest = { document: { uri: root + 'shared.wxml', text, languageId: 'wxml', version: 1 }, offset: text.indexOf('label') + 2, cancellation: { isCancellationRequested: false } };
  const expression = expressionAt(text, request.offset)!;
  const templates = createTemplateResolver(shared, { resolve: (_request, current) => (current.contexts ?? []).map((context) => ({ uri: context.uri, range: { start: 0, end: 1 }, originRange: expression.range })) });
  try {
    const first = await templates.resolve(request, expression);
    assert.ok(first.some((item) => item.uri === root + 'page.wxml'));
    reads.length = 0;
    assert.deepEqual(await templates.resolve(request, expression), first);
    assert.deepEqual(reads, [], '相同快照不枚举或重读整份模板图');
    documents.set(root + 'page.wxml', '<view/>'); revisions.changed(root + 'page.wxml', root);
    assert.deepEqual(await templates.resolve(request, expression), []);
    documents.set(root + 'new.wxml', `<import src="./shared.wxml"/><template is="item"/>`); revisions.changed(root + 'new.wxml', root, true);
    assert.ok((await templates.resolve(request, expression)).some((item) => item.uri === root + 'new.wxml'));
  } finally { tracking.dispose(); }
});
