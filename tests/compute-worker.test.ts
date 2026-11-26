import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import type { LanguageRequest, WorkspaceReader } from '../src/api';
import { createWorkspaceRevisions } from '../src/core/workspace-revisions';
import { createDependencyTracking } from '../src/adapters/vscode/dependency-tracking';
import { createComputeServices } from '../src/compute-services';
import { createScriptResolver, createComponentScriptResolver, createDataPathPlugin, createWxsPlugin } from '../src/languages/typescript';
import { createProjectFileResolver } from '../src/resolution';
import { createRenameFeatures } from '../src/languages/wxml/rename';
import { createComponentResolver } from '../src/languages/wxml/components';
import { templateExpressions } from '../src/languages/wxml/expression';
import { createTemplateResolver, componentContexts } from '../src/languages/wxml/template-project';
import { nameDiagnosticBatchSize, templateDiagnostics } from '../src/languages/wxml/checks';
import { createCssModule } from '../src/languages/css';
import type { ComputeHost } from '../src/adapters/worker/transport';
import type { ComputeRequest } from '../src/compute-protocol';

/** 使用真实构建线程和虚拟文件系统，核对线程边界与原始语义。 */
function fixture(input: Record<string, string>, events = false, settings?: Pick<ComputeHost, 'settings' | 'settingsRevision'>) {
  const root = 'memfs:///worker/';
  const documents = new Map(Object.entries(input).map(([uri, text]) => [root + uri, text]));
  const revisions = createWorkspaceRevisions(), tracking = createDependencyTracking(revisions.revision), errors: unknown[] = [];
  let version = 1;
  const listeners = new Set<Parameters<NonNullable<WorkspaceReader['onDidChange']>>[0]>();
  const source: WorkspaceReader = { root: () => root, revision: tracking.observe, capture: tracking.capture,
    ...(events ? { onDidChange: (listener: Parameters<NonNullable<WorkspaceReader['onDidChange']>>[0]) => { listeners.add(listener); return { dispose: () => { listeners.delete(listener); } }; } } : {}),
    read: async (uri) => { tracking.observe(uri); const text = documents.get(uri); return text === undefined ? undefined : { text, version }; },
    directory: async (uri) => [...documents.keys()].some((name) => name.startsWith(uri.replace(/\/?$/, '/'))),
    entries: async (uri) => {
      const prefix = uri.replace(/\/?$/, '/'), entries = new Map<string, import('../src/api').WorkspaceDirectoryEntry>();
      for (const file of documents.keys()) if (file.startsWith(prefix)) {
        const relative = file.slice(prefix.length), separator = relative.indexOf('/');
        const name = separator < 0 ? relative : relative.slice(0, separator);
        entries.set(decodeURIComponent(name), { name: decodeURIComponent(name), kind: separator < 0 ? 'file' : 'directory' });
      }
      return entries.size ? [...entries.values()] : undefined;
    },
    findFiles: async (_uri, pattern, limit, scope) => [...documents.keys()].filter((uri) => uri.startsWith(scope?.root ?? root) && (pattern.includes('d.ts') ? uri.endsWith('.d.ts') : uri.endsWith('.wxml'))).slice(0, limit),
  };
  const reader: WorkspaceReader = { ...source, fileResolver: (uri, cancellation) => createProjectFileResolver(source, uri, cancellation) };
  const compute = createComputeServices({ reader, filename: fileURLToPath(new URL('../dist/compute-worker.cjs', import.meta.url)), roots: () => [root], settings: () => ({ script: {}, component: {}, dataPath: {}, wxs: {}, navigation: {} }), ...settings, logger: { info() {}, error: (...args) => errors.push(args) } });
  /** 光标使用真实 UTF-16 偏移，覆盖中文、换行和模板括号。 */
  const request = (name: string, offset: number, deferred = false): LanguageRequest => ({ document: { uri: root + name, languageId: name.endsWith('.wxml') ? 'wxml' : name.endsWith('.wxs') ? 'wxs' : 'typescript', text: documents.get(root + name)!, version }, offset, deferCompletionDetails: deferred, cancellation: { isCancellationRequested: false } });
  /** 内容事件通过修订端口通知线程，版本更新必须刷新返回坐标。 */
  const change = (name: string, text: string) => { documents.set(root + name, text); version++; revisions.changed(root + name, root); for (const listener of listeners) listener(root + name, 'content'); };
  /** 新建未保存文件的打开和关闭同时改变目录可见性。 */
  const draft = (name: string, text?: string) => {
    if (text === undefined) documents.delete(root + name); else documents.set(root + name, text);
    version++; revisions.changed(root + name, root, true);
    for (const listener of listeners) listener(root + name, text === undefined ? 'close' : 'open');
  };
  return { root, reader, documents, compute, request, change, draft, errors };
}

test('设置修订复用快照，多资源槽替换和配置更新仍返回对应字段', async () => {
  let revision = 0, data = 'one';
  const counts = new Map<string, number>();
  const files = Object.fromEntries(Array.from({ length: 7 }, (_, at) => [`page${at}.ts`, `Screen({one:{model:{first${at}:1}},two:{model:{second${at}:1}}});`]));
  const graph = fixture(files, false, {
    settingsRevision: () => String(revision),
    settings: (uri) => { counts.set(uri, (counts.get(uri) ?? 0) + 1); return { script: { adapters: [{ name: 'Screen', kind: 'page', data }] } }; },
  });
  /** 相同表达式在多个页面间往返，确保槽位不改变资源归属。 */
  const complete = async (at: number) => (await graph.compute.scripts.complete!(graph.request(`page${at}.wxml`, 8), { text: 'model.', range: { start: 2, end: 8 }, bindings: [] })).map((item) => item.label);
  for (let at = 0; at < 7; at++) graph.documents.set(graph.root + `page${at}.wxml`, '{{model.}}');
  try {
    for (let at = 0; at < 7; at++) assert.deepEqual(await complete(at), [`first${at}`]);
    assert.deepEqual(await complete(0), ['first0']);
    assert.deepEqual(await complete(0), ['first0']);
    assert.equal(counts.get(graph.root + 'page0.wxml'), 1);
    data = 'two'; revision++;
    assert.deepEqual(await complete(0), ['second0']);
    assert.equal(counts.get(graph.root + 'page0.wxml'), 2);
    assert.deepEqual(graph.errors, []);
  } finally { graph.compute.dispose(); }
});

test('建图过程中设置修订改变时重试，不发布新旧设置混合的结果', async () => {
  let revision = 0, data = 'one', release!: () => void, entered!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const waiting = new Promise<void>((resolve) => { entered = resolve; });
  const graph = fixture({ 'page.wxml': '{{model.}}', 'page.ts': 'Screen({one:{model:{first:1}},two:{model:{second:1}}});' }, false, {
    settingsRevision: () => String(revision), settings: () => ({ script: { adapters: [{ name: 'Screen', kind: 'page', data }] } }),
  });
  const read = graph.reader.read;
  graph.reader.read = async (uri) => { if (uri.endsWith('/page.ts')) { entered(); await gate; } return read(uri); };
  try {
    const query = graph.compute.scripts.complete!(graph.request('page.wxml', 8), { text: 'model.', range: { start: 2, end: 8 }, bindings: [] });
    await waiting; data = 'two'; revision++; release();
    assert.deepEqual((await query).map((item) => item.label), ['second']);
    assert.deepEqual(graph.errors, []);
  } finally { release(); graph.compute.dispose(); }
});

test('线程优先处理交互端口，已取消的各类请求全部结束且不读取文件', { timeout: 5000 }, async () => {
  const worker = new Worker(fileURLToPath(new URL('../dist/compute-worker.cjs', import.meta.url)), { workerData: {} });
  const cancelled = new SharedArrayBuffer(4); Atomics.store(new Int32Array(cancelled), 0, 1);
  const methods = ['navigation.diagnostics.provide', 'script.rename', 'wxs.hover.provide', 'history.semantic', 'script.diagnoseExpressions'];
  const requests: ComputeRequest[] = methods.map((method, at) => ({ kind: 'query', id: at + 1, method, args: [],
    document: { uri: 'memfs:///queue/page.wxml', text: '{{value}}', version: 1, languageId: 'wxml' }, offset: 3,
    settings: {}, roots: [], baseline: [], deferCompletionDetails: false, navigation: false, cancellation: cancelled }));
  try {
    const results = new Promise<number[]>((resolve, reject) => {
      const ids: number[] = [];
      worker.on('error', reject);
      worker.on('message', (message) => {
        if (message.kind !== 'result') { reject(new Error('已取消请求不应读取文件')); return; }
        if (message.error) { reject(new Error(message.error)); return; }
        ids.push(message.id); if (ids.length === requests.length) resolve(ids);
      });
    });
    worker.postMessage(requests);
    assert.deepEqual(await results, [3, 4, 2, 1, 5]);
  } finally { await worker.terminate(); }
});

test('分批诊断与逐项结果和坐标一致，含模板传参、循环、事件与 WXS', async () => {
  const text = '<wxs module="kit">module.exports.get=function(x){return x}</wxs><template name="row">{{ok}} {{absent}}</template>'
    + '<template is="row" data="{{ok:title}}"/><view wx:for="{{rows}}">{{item.label}} {{kit.get(title)}}</view>'
    + '<view bindtap="missing">{{typo}}</view>'.repeat(68);
  const graph = fixture({ 'page.wxml': text, 'page.ts': "Page({data:{rows:[{label:'一'}],title:'甲'}});" }, true);
  try {
    const request = { ...graph.request('page.wxml', 0), analysisScope: {} };
    const single = createTemplateResolver(graph.reader, createScriptResolver(graph.reader));
    const expected = await templateDiagnostics(request, { resolve: single.resolve, analyze: single.analyze! });
    assert.ok(expected.some((item) => item.code === 'unknown-handler'));
    assert.ok(expected.some((item) => text.slice(item.range.start, item.range.end) === 'absent'));
    const sizes: number[] = [];
    const resolver = createTemplateResolver(graph.reader, { ...graph.compute.scripts, diagnoseExpressions(current, expressions) {
      sizes.push(expressions.length);
      return graph.compute.scripts.diagnoseExpressions!(current, expressions);
    } });
    assert.deepEqual(await templateDiagnostics(request, resolver), expected);
    assert.ok(sizes.some((size) => size > 32) && sizes.every((size) => size <= nameDiagnosticBatchSize), '普通页名称诊断合并线程往返，具名模板和第二批仍保留原坐标');
    assert.deepEqual(graph.errors, []);
  } finally { graph.compute.dispose(); }
});

test('模板导入和样式目录按依赖失效，改前缀复用结果，改别名或样式立即生效', async () => {
  const config = (folder: string) => JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { 'parts/*': [folder + '/*'] } } });
  const caller = '<import src="parts/item"/><template is="item" data="{{title:label}}"/>';
  const template = '<template name="item">{{title}}</template>';
  const graph = fixture({ 'page.wxml': caller, 'one/item.wxml': template, 'two/item.wxml': template, 'tsconfig.json': config('one'),
    'page.scss': '@import "./common"; .local {}', '_common.scss': '.local-first {}' }, true);
  let paths = 0, reads = 0;
  const reader: WorkspaceReader = { ...graph.reader,
    read: (uri) => { reads++; return graph.reader.read(uri); },
    fileResolver: (uri, token) => {
      const resolver = graph.compute.fileResolver(uri, token);
      return { get dependencies() { return resolver.dependencies!; }, candidates: (...args) => { paths++; return resolver.candidates(...args); } };
    } };
  /** 具名模板按实际调用方的 data 范围核对，样式按当前前缀补全。 */
  const contexts = (folder: string) => componentContexts(reader, graph.request(folder + '/item.wxml', template.indexOf('title')));
  const classes = createCssModule(reader).classes;
  const complete = (prefix: string) => classes.completeClass!(graph.request('page.wxml', 0), prefix, { start: 1, end: prefix.length + 1 });
  try {
    const first = await contexts('one');
    assert.equal(first[0]?.uri, graph.root + 'page.wxml');
    graph.change('page.wxml', '\n' + caller);
    paths = 0;
    assert.equal((await contexts('one'))[0]!.scopes.find((scope) => scope.data)!.data!.range.start, first[0]!.scopes.find((scope) => scope.data)!.data!.range.start + 1);
    assert.equal(paths, 0);
    graph.change('tsconfig.json', config('two'));
    assert.deepEqual(await contexts('one'), []);
    assert.equal((await contexts('two'))[0]?.uri, graph.root + 'page.wxml');
    assert.deepEqual((await complete('lo')).map((item) => item.label), ['local', 'local-first']);
    graph.change('page.wxml', '<view class="loc"/>');
    paths = reads = 0;
    assert.deepEqual((await complete('loc')).map((item) => item.range.end), [4, 4]);
    assert.equal(paths, 0); assert.equal(reads, 0);
    graph.change('_common.scss', '.local-second {}');
    assert.deepEqual((await complete('local-')).map((item) => item.label), ['local-second']);
    graph.draft('page.wxss', '.local-draft {}');
    assert.deepEqual((await complete('local-')).map((item) => item.label), ['local-draft', 'local-second']);
    assert.deepEqual(graph.errors, []);
  } finally { graph.compute.dispose(); }
});

test('线程首次补全、详情、悬浮和跳转与原始解析器完全一致，草稿版本及时刷新', async () => {
  const graph = fixture({ 'tsconfig.json': '{"compilerOptions":{"strict":true}}',
    'page.ts': `import type {Model} from './model';Page({data:{record:{} as Model}});`,
    'model.ts': 'interface Base {/** 字段说明 */title:string;count:number};export type Model={[K in keyof Base as `field_${K & string}`]?:Base[K]};',
    'page.wxml': '{{record.field_title}}',
  });
  try {
    const inline = createScriptResolver(graph.reader), request = graph.request('page.wxml', 15, true);
    const expression = { text: 'record.field_title', range: { start: 2, end: 20 }, bindings: [] };
    const items = await graph.compute.scripts.complete!(request, expression), expected = await inline.complete!(request, expression);
    assert.deepEqual(items.map(({ resolve: _resolve, ...item }) => item), expected.map(({ resolve: _resolve, ...item }) => item));
    assert.ok(items.length);
    assert.deepEqual(await items[0]!.resolve!({ isCancellationRequested: false }), await expected[0]!.resolve!({ isCancellationRequested: false }));
    assert.deepEqual(await graph.compute.scripts.hover!(request, expression), await inline.hover!(request, expression));
    assert.deepEqual(await graph.compute.scripts.resolve(request, expression), await inline.resolve(request, expression));
    graph.change('model.ts', '\ninterface Base {/** 草稿说明 */title:number;count:number};export type Model={[K in keyof Base as `field_${K & string}`]?:Base[K]};');
    const updated = await graph.compute.scripts.hover!(graph.request('page.wxml', 15), expression);
    assert.equal(updated?.type, 'number | undefined'); assert.match(updated!.description, /草稿说明/);
    const targets = await graph.compute.scripts.resolve(graph.request('page.wxml', 15), expression);
    assert.equal(targets[0]!.version, 2); assert.equal(graph.documents.get(targets[0]!.uri)!.slice(targets[0]!.range.start, targets[0]!.range.end), 'title');
    assert.deepEqual(graph.errors, []);
  } finally { graph.compute.dispose(); }
});

test('提前准备只加载编译器，不读取工程，首次查询继续使用最新草稿', async () => {
  const graph = fixture({ 'page.ts': `Page({data:{title:'旧标题'}});`, 'page.wxml': '{{title}}' });
  const original = graph.reader.read;
  let reads = 0;
  graph.reader.read = (uri) => { reads++; return original(uri); };
  try {
    graph.compute.prepare();
    const worker = (graph.compute.transport as unknown as { worker: import('node:worker_threads').Worker }).worker;
    const ready = await new Promise<{ kind: string; error?: string }>((resolve, reject) => { worker.once('message', resolve); worker.once('error', reject); });
    assert.equal(ready.kind, 'ready'); assert.equal(ready.error, undefined); assert.equal(reads, 0);
    graph.change('page.ts', `Page({data:{/** 新标题说明 */title:1}});`);
    const request = graph.request('page.wxml', 5), expression = { text: 'title', range: { start: 2, end: 7 }, bindings: [] };
    assert.deepEqual(await graph.compute.scripts.hover!(request, expression), await createScriptResolver(graph.reader).hover!(request, expression));
    assert.deepEqual(graph.errors, []);
  } finally { graph.compute.dispose(); }
});

test('组件与路径计算保留宿主依赖修订，变化后不复用旧类型或旧位置', async () => {
  const graph = fixture({ 'package.json': '{}', 'page.wxml': '<card title/>', 'card.ts': `Component({properties:{/** 标题 */title:String}});` });
  try {
    const remote = graph.compute.components(graph.reader), inline = createComponentScriptResolver(graph.reader), request = graph.request('page.wxml', 9);
    assert.deepEqual(await remote.inspect(request, graph.root + 'card.ts'), await inline.inspect(request, graph.root + 'card.ts'));
    const paths = graph.compute.fileResolver(request.document.uri), result = await paths.resolve!('./card', request.document.uri, 'script');
    assert.ok(result.candidates.some((uri) => uri.endsWith('/card')));
    assert.ok(result.dependencies.every((item) => item.revision === graph.reader.revision!(item.uri)));
    graph.change('card.ts', '\nComponent({properties:{/** 新说明 */title:Number}});');
    const updated = await remote.inspect(graph.request('page.wxml', 9), graph.root + 'card.ts');
    assert.equal(updated!.properties[0]!.type, 'number'); assert.equal(updated!.properties[0]!.definitions[0]!.version, 2);
    assert.deepEqual(graph.errors, []);
  } finally { graph.compute.dispose(); }
});

test('组件诊断查询仅返回选中的类型和事件，线程缓存与完整元数据互不混用', async () => {
  const graph = fixture({ 'page.wxml': '<card title/>', 'card.ts': `Component({properties:{/** 标题 */title:String,needed:{type:Number,required:true},optional:Boolean},methods:{fire(){
    this.triggerEvent('change',1);this.triggerEvent('change','文本');this.triggerEvent('ignore',false);
  }}});` });
  try {
    const remote = graph.compute.components(graph.reader), inline = createComponentScriptResolver(graph.reader), request = graph.request('page.wxml', 9);
    const uri = graph.root + 'card.ts', inspection = { diagnostics: { properties: ['title'], events: ['change'] }, registrations: false };
    const projected = await remote.inspect(request, uri, false, inspection);
    assert.deepEqual(projected, await inline.inspect(request, uri, false, inspection));
    assert.deepEqual(projected?.properties.map(({ name, valueType, required }) => [name, valueType?.kind, required]), [['title', 'string', false], ['needed', undefined, true]]);
    assert.deepEqual(projected?.events?.map(({ name, details, definitions }) => [name, details.map((detail) => detail.kind), definitions]), [['change', ['number', 'string'], []]]);
    const full = await remote.inspect(request, uri);
    assert.match(full?.properties[0]?.description ?? '', /标题/);
    assert.deepEqual(full?.properties.map(({ name }) => name), ['title', 'needed', 'optional']);
    assert.deepEqual(full?.events?.map(({ name, definitions }) => [name, definitions.length]), [['change', 2], ['ignore', 1]]);
    assert.deepEqual(graph.errors, []);
  } finally { graph.compute.dispose(); }
});

test('首次模板索引成批解析跨目录调用，同名本地文件仍让配置别名优先', async () => {
  const template = '<template name="tile">{{value}}</template>';
  const input: Record<string, string> = { 'shared/tile.wxml': template, 'package.json': '{"workspaces":["packages/*"]}',
    'tsconfig.json': '{"compilerOptions":{"baseUrl":".","paths":{"tile":["shared/tile"]}}}' };
  const pages = Array.from({ length: 40 }, (_, index) => `views/${index}/page.wxml`);
  for (const page of pages) {
    input[page] = '<import src="tile"/><template is="tile" data="{{value:title}}"/>';
    input[page.replace('page.wxml', 'tile.wxml')] = template;
  }
  const graph = fixture(input, true);
  const batches: number[] = [];
  let packageSearches = 0;
  const find = graph.reader.findFiles!;
  graph.reader.findFiles = (...args) => { if (args[1].endsWith('package.json')) packageSearches++; return find(...args); };
  const reader: WorkspaceReader = { ...graph.reader, fileResolver: (uri, token) => {
    const files = graph.compute.fileResolver(uri, token);
    return { ...files, get dependencies() { return files.dependencies!; }, candidatesBatch: (queries, kind) => {
      batches.push(queries.length);
      return files.candidatesBatch!(queries, kind);
    } };
  } };
  try {
    const contexts = await componentContexts(reader, graph.request('shared/tile.wxml', template.indexOf('value')));
    assert.deepEqual(contexts.map((item) => item.uri), pages.map((page) => graph.root + page));
    assert.equal(batches.reduce((sum, size) => sum + size, 0), pages.length);
    assert.ok(batches.length > 1 && batches.length < pages.length);
    assert.equal(packageSearches, 0);
    graph.change('tsconfig.json', '{}');
    assert.deepEqual(await componentContexts(reader, graph.request('shared/tile.wxml', template.indexOf('value'))), []);
    const local = await componentContexts(reader, graph.request('views/7/tile.wxml', template.indexOf('value')));
    assert.deepEqual(local.map((item) => item.uri), [graph.root + 'views/7/page.wxml']);
    assert.deepEqual(graph.errors, []);
  } finally { graph.compute.dispose(); }
});

test('同目录模板删除后恢复包入口解析，继续展开枚举以外的多层 include', async () => {
  const template = '<template name="item">{{value}}</template>';
  const caller = '<import src="parts/item"/><template is="item" data="{{value:title}}"/>';
  const graph = fixture({ 'views/page.wxml': '<include src="./partials/body"/>', 'views/partials/body.wxml': '<include src="./inner"/>',
    'views/partials/inner.wxml': caller, 'views/partials/parts/item.wxml': template,
    'node_modules/parts/package.json': '{"miniprogram":"mini"}', 'node_modules/parts/mini/item.wxml': template }, true);
  const local = 'views/partials/parts/item.wxml', packaged = 'node_modules/parts/mini/item.wxml';
  const reader: WorkspaceReader = { ...graph.reader, fileResolver: graph.compute.fileResolver,
    findFiles: async () => [graph.root + 'views/page.wxml', ...(graph.documents.has(graph.root + local) ? [graph.root + local] : [])] };
  /** 同一个包模板入口分别核对本地文件存在、删除和重新打开后的上下文。 */
  const contexts = () => componentContexts(reader, graph.request(packaged, template.indexOf('value')));
  try {
    assert.deepEqual(await contexts(), []);
    graph.draft(local);
    assert.deepEqual((await contexts()).map((item) => item.uri), ['views/partials/inner.wxml', 'views/partials/body.wxml', 'views/page.wxml'].map((name) => graph.root + name));
    graph.draft(local, template);
    assert.deepEqual(await contexts(), []);
    assert.deepEqual(graph.errors, []);
  } finally { graph.compute.dispose(); }
});

test('WXS 和数据路径提供器使用同一线程，返回原有补全详情及定义', async () => {
  const graph = fixture({ 'page.wxs': `var tools=require('./tools.wxs');tools.format`, 'tools.wxs': '/** 工具说明 */function format(value){return value}module.exports={format:format};', 'page.ts': `Page({data:{title:'标题'},save(){this.setData({'title':1})}});` });
  const context = { logger: { info() {}, error() {} }, subscriptions: { add: <T>(item: T): T => item } };
  try {
    for (const [plugin, service, name, offset] of [[createWxsPlugin(graph.reader), 'wxs', 'page.wxs', 40], [createDataPathPlugin(graph.reader), 'dataPath', 'page.ts', graph.documents.get(graph.root + 'page.ts')!.lastIndexOf('title') + 2]] as const) {
      const original = plugin.setup(context), remote = graph.compute.plugin(plugin, service, ['completion', 'definition', 'hover']).setup(context);
      const request = graph.request(name, offset);
      assert.deepEqual(await remote.definition!.provide(request), await original.definition!.provide(request));
      assert.deepEqual(await remote.hover!.provide(request), await original.hover!.provide(request));
      assert.deepEqual(await remote.completion!.provide(request), await original.completion!.provide(request));
    }
    assert.deepEqual(graph.errors, []);
  } finally { graph.compute.dispose(); }
});

test('线程并发建图中首个调用者取消，不中断仍在等待的补全', async () => {
  const graph = fixture({ 'page.ts': `import type {Model} from './model';Page({data:{record:{} as Model}});`, 'model.ts': `export type {Model} from './details';`, 'details.ts': 'export interface Model {title:string}', 'page.wxml': '{{record.}}' });
  let entered!: () => void, release!: () => void;
  const ready = new Promise<void>((resolve) => { entered = resolve; }), gate = new Promise<void>((resolve) => { release = resolve; });
  const original = graph.reader.read;
  graph.reader.read = async (uri) => { if (uri.endsWith('/model.ts')) { entered(); await gate; } return original(uri); };
  try {
    const cancellation = { isCancellationRequested: false }, expression = { text: 'record.', range: { start: 2, end: 9 }, bindings: [] };
    const first = graph.compute.scripts.complete!({ ...graph.request('page.wxml', 9, true), cancellation }, expression);
    const second = graph.compute.scripts.complete!(graph.request('page.wxml', 9, true), expression);
    await ready; cancellation.isCancellationRequested = true;
    // 等待共享取消位同步后再读取下一级依赖，覆盖合并建图的首调用者取消。
    await new Promise<void>((resolve) => setTimeout(resolve, 25)); release();
    assert.deepEqual(await first, []); assert.deepEqual((await second).map((item) => item.label), ['title']); assert.deepEqual(graph.errors, []);
  } finally { release(); graph.compute.dispose(); }
});

test('文件在线程读取途中变更时重新获取快照，保持新类型与说明一致', async () => {
  const graph = fixture({ 'page.ts': `import type {Model} from './model';Page({data:{record:{} as Model}});`, 'model.ts': 'export interface Model {/** 旧说明 */title:string}', 'page.wxml': '{{record.title}}' });
  const original = graph.reader.read;
  let changed = false;
  graph.reader.read = async (uri) => {
    const snapshot = await original(uri);
    if (uri.endsWith('/model.ts') && !changed) { changed = true; graph.change('model.ts', 'export interface Model {/** 新说明 */title:number}'); }
    return snapshot;
  };
  try {
    const expression = { text: 'record.title', range: { start: 2, end: 14 }, bindings: [] }, request = graph.request('page.wxml', 12);
    const [value, items, targets] = await Promise.all([graph.compute.scripts.hover!(request, expression), graph.compute.scripts.complete!({ ...request, deferCompletionDetails: true }, expression), graph.compute.scripts.resolve(request, expression)]);
    assert.equal(value?.type, 'number'); assert.match(value!.description, /新说明/);
    assert.ok(items.some((item) => item.label === 'title'));
    assert.deepEqual(targets, await createScriptResolver(graph.reader).resolve(graph.request('page.wxml', 12), expression));
    assert.deepEqual(graph.errors, []);
  } finally { graph.compute.dispose(); }
});

test('线程重启后补全详情可重新计算，失效句柄不会借用另一个候选', async () => {
  const graph = fixture({ 'page.ts': `Page({data:{/** 标题说明 */title:'标题',count:1}});`, 'page.wxml': '{{title}}' });
  try {
    const items = await graph.compute.scripts.complete!(graph.request('page.wxml', 5, true), { text: 'title', range: { start: 2, end: 7 }, bindings: [] });
    const expected = await items[0]!.resolve!({ isCancellationRequested: false });
    await (graph.compute.transport as unknown as { worker: { terminate(): Promise<number> } }).worker.terminate();
    assert.deepEqual(await items[0]!.resolve!({ isCancellationRequested: false }), expected); assert.deepEqual(graph.errors, []);
  } finally { graph.compute.dispose(); }
});

test('未保存模块打开与关闭同步刷新目录缓存，不复用缺失模块的旧结论', async () => {
  const graph = fixture({ 'page.ts': `import type {Model} from './generated/model';Page({data:{record:{} as Model}});`, 'page.wxml': '{{record.}}' }, true);
  const expression = { text: 'record.', range: { start: 2, end: 9 }, bindings: [] };
  try {
    const before = await graph.compute.scripts.complete!(graph.request('page.wxml', 9, true), expression);
    assert.ok(!before.some((item) => item.label === 'title'));
    graph.draft('generated/model.ts', 'export interface Model {/** 草稿字段 */title:string}');
    const items = await graph.compute.scripts.complete!(graph.request('page.wxml', 9, true), expression);
    assert.ok(items.some((item) => item.label === 'title'));
    graph.draft('generated/model.ts');
    const after = await graph.compute.scripts.complete!(graph.request('page.wxml', 9, true), expression);
    assert.ok(!after.some((item) => item.label === 'title')); assert.deepEqual(graph.errors, []);
  } finally { graph.compute.dispose(); }
});

test('线程持续不可用时沿用原解析器，已返回的补全详情仍能解析', async () => {
  const graph = fixture({ 'page.ts': `Page({data:{/** 标题说明 */title:'标题',count:1}});`, 'page.wxml': '{{title}}' });
  try {
    const request = graph.request('page.wxml', 5, true), expression = { text: 'title', range: { start: 2, end: 7 }, bindings: [] };
    const items = await graph.compute.scripts.complete!(request, expression);
    const expected = await items[0]!.resolve!({ isCancellationRequested: false });
    const transport = graph.compute.transport as unknown as { host: { filename: string }; worker: { terminate(): Promise<number> } };
    await transport.worker.terminate(); transport.host.filename += '.missing';
    assert.deepEqual(await items[0]!.resolve!({ isCancellationRequested: false }), expected);
    assert.deepEqual(await graph.compute.scripts.hover!(request, expression), await createScriptResolver(graph.reader).hover!(request, expression));
    assert.equal(graph.errors.length, 1);
  } finally { graph.compute.dispose(); }
});

test('JSONC 路由清单在线程解析，保留中文页面路径、注释与原始范围', async () => {
  const text = '{// 页面说明\n"pages":["pages/中文/index"],"tabBar":{"list":[{"pagePath":"pages/中文/index"}]}}';
  const graph = fixture({ 'app.json': text });
  try {
    const { createRouteDocumentResolver } = await import('../src/resolution');
    const syntax = createRouteDocumentResolver();
    assert.deepEqual(await graph.compute.routeDocuments.manifest(graph.root + 'app.json', text), await syntax.manifest(graph.root + 'app.json', text));
    assert.deepEqual(await graph.compute.routeDocuments.accesses(graph.request('app.json', 40)), await syntax.accesses(graph.request('app.json', 40)));
    assert.deepEqual(graph.errors, []);
  } finally { graph.compute.dispose(); }
});

test('并发文档槽替换、同版本正文变化和线程重启均保留各请求的原文', async () => {
  const graph = fixture({}, true);
  try {
    const { createRouteDocumentResolver } = await import('../src/resolution');
    const syntax = createRouteDocumentResolver();
    /** 兼容版本零的虚拟快照不依赖文件系统修订。 */
    const request = (folder: number, page: string): LanguageRequest => ({ ...graph.request('app.json', 0),
      document: { uri: graph.root + folder + '/app.json', languageId: 'json', version: 0, unversioned: true, text: JSON.stringify({ pages: [page] }) } });
    const first = request(0, '首项'), next = request(0, '次项');
    const batch = [first, first, next, next, ...Array.from({ length: 5 }, (_, i) => request(i + 1, '页面' + i)), first];
    const expected = await Promise.all(batch.map((r) => syntax.accesses(r)));
    assert.deepEqual(await Promise.all(batch.map((r) => graph.compute.routeDocuments.accesses(r))), expected);
    await (graph.compute.transport as unknown as { worker: { terminate(): Promise<number> } }).worker.terminate();
    assert.deepEqual(await graph.compute.routeDocuments.accesses(first), expected[0]);
    assert.deepEqual(graph.errors, []);
  } finally { graph.compute.dispose(); }
});

test('同次高亮共用分析，脚本中途变化时丢弃旧范围', async () => {
  const text = '{{name}}<view wx:for="{{rows}}" wx:for-item="name">{{name}}</view>{{name}}';
  const graph = fixture({ 'page.wxml': text, 'page.ts': "Page({data:{name:'甲',rows:[1]}});" }, true);
  const scripts = createTemplateResolver(graph.reader, graph.compute.scripts);
  const scopes = new Set<object | undefined>();
  let change = false;
  const highlights = createRenameFeatures(graph.reader, {
    ...scripts, async symbols(request, expression) {
      scopes.add(request.analysisScope);
      const result = await scripts.symbols!(request, expression);
      if (change) { change = false; graph.change('page.ts', 'Page({data:{rows:[1]}});'); }
      return result;
    },
  }).highlights;
  try {
    const request = graph.request('page.wxml', 3);
    const ranges = await highlights.provide(request);
    assert.deepEqual(ranges.map((item) => item.start), [2, text.lastIndexOf('name')]);
    assert.equal(scopes.size, 1);
    assert.ok(!scopes.has(undefined));
    change = true;
    assert.deepEqual(await highlights.provide(request), []);
    assert.equal(scopes.size, 2);
    assert.deepEqual(await highlights.provide(graph.request('page.wxml', 3)), []);
    assert.deepEqual(graph.errors, []);
  } finally { graph.compute.dispose(); }
});

test('组件参数分批保持类型错误、模板传参与源码顺序，支持逐项端口', async () => {
  const text = '<template name="row"><my-card count="{{value}}"/></template>'
    + '<template is="row" data="{{value:title}}"/>' + '<my-card count="{{title}}"/><my-card count="{{count}}"/>'.repeat(36)
    + '<my-card count="{{missing}}"/>';
  const graph = fixture({ 'page.wxml': text, 'page.ts': "Page({data:{title:'甲',count:1}});",
    'page.json': '{"usingComponents":{"my-card":"./card"}}', 'card.ts': 'Component({properties:{count:Number}});' }, true);
  const components = createComponentResolver(graph.reader, (reader) => createComponentScriptResolver(reader));
  const groups: number[] = [];
  const resolver = createTemplateResolver(graph.reader, { ...graph.compute.scripts, expressionTypes(request, expressions) {
    groups.push(expressions.length);
    return graph.compute.scripts.expressionTypes!(request, expressions);
  } });
  try {
    const request = graph.request('page.wxml', 0);
    const expected = await components.diagnostics!(request, { resolve: resolver.resolve, analyze: resolver.analyze!, signature: resolver.signature! });
    const actual = await components.diagnostics!(request, resolver);
    assert.equal(expected.filter((item) => item.code === 'property-type').length, 37);
    assert.deepEqual(actual, expected);
    assert.ok(groups.includes(32) && groups.every((count) => count <= 32));
    assert.deepEqual(graph.errors, []);
  } finally { graph.compute.dispose(); }
});

test('同一草稿的页面上下文跨诊断批次复用，依赖变化时重新检查', async () => {
  const graph = fixture({ 'page.wxml': '{{value}}', 'page.ts': 'Page({});' }, true);
  let probes = 0;
  const resolver = createTemplateResolver(graph.reader, {
    resolve: () => [],
    hasContext() { probes++; graph.reader.revision!(graph.root + 'page.ts'); return true; },
    expressionTypes: (_request, expressions) => expressions.map(() => undefined),
  });
  try {
    const request = { ...graph.request('page.wxml', 2), analysisScope: {} };
    const expressions = templateExpressions(request.document.text);
    await resolver.expressionTypes!(request, expressions);
    await resolver.expressionTypes!(request, expressions);
    assert.equal(probes, 1);
    graph.change('page.ts', 'Component({});');
    await resolver.expressionTypes!(request, expressions);
    assert.equal(probes, 2);
  } finally { graph.compute.dispose(); }
});
