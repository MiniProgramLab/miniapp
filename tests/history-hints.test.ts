import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import type { LanguageRequest, WorkspaceReader } from '../src/api';
import type { HistoryHintPreferences, HistoryHintQuery } from '../src/api/history';
import { createHistoryHintService, createHistoryServices } from '../src/history-service';
import { historyScript } from '../src/languages/typescript/history-hints';
import { createComputeServices } from '../src/compute-services';
import { fileURLToPath } from 'node:url';

/** 原生提示开关覆盖参数、变量及返回类型。 */
const preferences: HistoryHintPreferences = {
  includeInlayParameterNameHints: 'all', includeInlayParameterNameHintsWhenArgumentMatchesName: true,
  includeInlayFunctionParameterTypeHints: true, includeInlayVariableTypeHints: true,
  includeInlayVariableTypeHintsWhenTypeMatchesName: true, includeInlayPropertyDeclarationTypeHints: true,
  includeInlayFunctionLikeReturnTypeHints: true, includeInlayEnumMemberValueHints: true,
};

/** 历史源、当前源和版本分别保留，读错版本会得到不同参数名。 */
function fixture() {
  const root = 'file:///history/';
  const documents = new Map<string, string>([
    ['old:dependency.ts', 'export function send(previous: number) { return previous; }'],
    ['new:dependency.ts', 'export function send(later: string) { return later; }'],
    ['current:dependency.ts', 'export function send(current: boolean) { return current; }'],
  ]);
  const reads: string[] = [], searches: string[] = [];
  const reader: WorkspaceReader = {
    root: () => root, revision: () => '1',
    async read(uri) {
      reads.push(uri);
      const parsed = new URL(uri);
      const info = parsed.protocol === 'git:' ? JSON.parse(decodeURIComponent(parsed.search.slice(1))) : undefined;
      const text = documents.get(`${info?.ref ?? 'current'}:${parsed.pathname.split('/').pop()}`);
      return text === undefined ? undefined : { text, version: 1 };
    },
    async findFiles(uri, pattern, limit, scope) {
      searches.push(uri);
      const parsed = new URL(uri), selected = new URL(scope!.root);
      assert.equal(parsed.protocol, 'git:');
      assert.equal(selected.protocol, 'git:');
      const data = JSON.parse(decodeURIComponent(parsed.search.slice(1)));
      assert.equal(JSON.parse(decodeURIComponent(selected.search.slice(1))).ref, data.ref);
      assert.equal(pattern, '**/*.d.ts');
      return [...documents.keys()].filter((key) => key.startsWith(data.ref + ':') && key.endsWith('.d.ts')).slice(0, limit).map((key) => {
        const file = new URL(uri); file.pathname = '/history/' + key.slice(data.ref.length + 1); return file.href;
      });
    },
  };
  const provide = createHistoryHintService(reader, () => ({}));
  /** Git 查询使用编码 URI，中文路径与百分号仍只解码一次。 */
  const query = (text: string, ref = 'old', languageId = 'typescript', name = 'entry.ts', generation = 1) => {
    const file = root + encodeURIComponent(name);
    const uri = 'git:' + new URL(file).pathname + '?' + encodeURIComponent(JSON.stringify({ path: '/history/' + name, ref }));
    const request: LanguageRequest = { document: { uri, text, languageId, version: 1 }, offset: 0, cancellation: { isCancellationRequested: false } };
    const options: HistoryHintQuery = { source: { uri, file, root: root.slice(0, -1), generation }, start: 0, end: text.length, preferences: { typescript: preferences, javascript: preferences } };
    return { request, options };
  };
  return { query, provide, reads, searches, documents, reader, services: createHistoryServices(reader, () => ({})) };
}

test('Git 左侧使用旧脚本及同版本依赖，连续版本互不污染', async () => {
  const item = fixture(), text = 'import { send } from "./dependency";\nconst result = send(12);';
  const old = item.query(text), latest = item.query(text, 'new');
  const before = await item.provide(old.request, old.options);
  assert.ok(before.some((hint) => hint.text === 'previous:' && hint.offset === text.indexOf('12')));
  assert.ok(before.some((hint) => hint.text === ': number'));
  assert.deepEqual(await item.provide(old.request, old.options), before);
  const after = await item.provide(latest.request, latest.options);
  assert.ok(after.some((hint) => hint.text === 'later:'));
  assert.ok(!after.some((hint) => hint.text.includes('previous') || hint.text.includes('current')));
  assert.ok(!item.reads.some((uri) => uri.startsWith('file:///history/')));
});

test('历史枚举悬浮显示具体值和注释，F12 定位旧声明并复用完整导入图', async () => {
  const item = fixture();
  item.documents.set('old:modes.ts', 'export enum Mode {\n/** 旧版开关说明 */\nEnabled = "old-value"\n}');
  item.documents.set('current:modes.ts', 'export enum Mode {\n/** 当前开关说明 */\nEnabled = "new-value"\n}');
  const text = 'import { Mode as Switch } from "./modes";\nimport "./unrelated";\nconst value = Switch.Enabled;';
  const { request, options } = item.query(text);
  const selected = { ...request, offset: text.lastIndexOf('Enabled') + 2 };
  const hover = await item.services.semantic(selected, { source: options.source, mode: 'hover' });
  assert.match(hover.hover!.title, /Mode.Enabled = "old-value"/);
  assert.match(hover.hover!.description, /旧版开关说明/);
  assert.doesNotMatch(hover.hover!.title + hover.hover!.description, /new-value|当前开关说明/);
  assert.equal(text.slice(hover.hover!.range.start, hover.hover!.range.end), 'Enabled');
  const result = await item.services.semantic(selected, { source: options.source, mode: 'definition' });
  assert.equal(result.definitions.length, 1);
  const definition = result.definitions[0]!, uri = new URL(definition.uri);
  assert.equal(uri.protocol, 'git:');
  assert.equal(uri.pathname, '/history/modes.ts');
  assert.equal(JSON.parse(decodeURIComponent(uri.search.slice(1))).ref, 'old');
  assert.equal(item.documents.get('old:modes.ts')!.slice(definition.range.start, definition.range.end), 'Enabled');
  assert.equal(text.slice(definition.originRange.start, definition.originRange.end), 'Enabled');
  assert.ok(item.reads.some((uri) => uri.includes('unrelated')));
  const count = item.reads.length;
  assert.deepEqual(await item.services.semantic(selected, { source: options.source, mode: 'hover' }), hover);
  assert.equal(item.reads.length, count);
});

test('历史悬浮与导航保留副作用及普通导入携带的类型扩展', async () => {
  for (const imported of ['import "./augment";', 'import { marker } from "./augment";']) {
    const item = fixture();
    item.documents.set('old:model.ts', 'export interface Model { base: string }\nexport const model = {} as Model;');
    item.documents.set('old:augment.ts', 'import "./model";\nexport const marker = 1;\ndeclare module "./model" { interface Model {\n/** 历史扩展字段 */\nextra: number } }');
    item.documents.set('current:augment.ts', 'import "./model";\nexport const marker = 1;\ndeclare module "./model" { interface Model { extra: boolean } }');
    const text = imported + '\nimport { model } from "./model";\nconst result = model.extra;';
    const { request, options } = item.query(text);
    const selected = { ...request, offset: text.lastIndexOf('extra') + 1 };
    const hover = await item.services.semantic(selected, { source: options.source, mode: 'hover' });
    assert.match(hover.hover!.title, /Model.extra: number/);
    assert.match(hover.hover!.description, /历史扩展字段/);
    const result = await item.services.semantic(selected, { source: options.source, mode: 'definition' });
    assert.equal(new URL(result.definitions[0]!.uri).pathname, '/history/augment.ts');
    assert.equal(item.documents.get('old:augment.ts')!.slice(result.definitions[0]!.range.start, result.definitions[0]!.range.end), 'extra');
    assert.ok((await item.provide(request, options)).some((hint) => hint.text === ': number'));
  }
});

test('历史模块声明按同版本枚举，支持旧文件、合并声明、缓存和暂存代次隔离', async () => {
  const item = fixture();
  item.documents.set('old:removed.d.ts', 'declare module "modes" { export enum Mode {\n/** 历史声明注释 */\nEnabled = "declared-old" } }');
  item.documents.set('old:merged.d.ts', 'declare module "modes" { export enum Mode { Other = "merged-old" } }');
  item.documents.set('current:added.d.ts', 'declare module "modes" { export enum Mode { Enabled = "wrong-current" } }');
  const text = 'import { Mode } from "modes";\nconst mode = Mode.Enabled;\nMode.Other;';
  const run = async (ref = 'old', generation = 1) => {
    const { request, options } = item.query(text, ref, 'typescript', 'entry.ts', generation);
    const selected = { ...request, offset: text.indexOf('Mode.Enabled') + 7 };
    const hover = await item.services.semantic(selected, { source: options.source, mode: 'hover' });
    const definition = await item.services.semantic(selected, { source: options.source, mode: 'definition' });
    return { request, options, hover, definition };
  };
  const old = await run();
  assert.match(old.hover.hover!.title, /declared-old/);
  assert.match(old.hover.hover!.description, /历史声明注释/);
  assert.equal(new URL(old.definition.definitions[0]!.uri).pathname, '/history/removed.d.ts');
  const merged = await item.services.semantic({ ...old.request, offset: text.lastIndexOf('Other') + 1 }, { source: old.options.source, mode: 'hover' });
  assert.match(merged.hover!.title, /merged-old/);
  const count = item.searches.length;
  assert.deepEqual((await run()).hover, old.hover);
  assert.equal(item.searches.length, count);
  item.documents.set('~:staged.d.ts', 'declare module "modes" { export enum Mode { Enabled = "staged-old" } }');
  assert.match((await run('~')).hover.hover!.title, /staged-old/);
  item.documents.delete('~:staged.d.ts');
  item.documents.set('~:renamed.d.ts', 'declare module "modes" { export enum Mode { Enabled = "staged-new" } }');
  const indexed = await run('~', 2);
  assert.match(indexed.hover.hover!.title, /staged-new/);
  assert.equal(new URL(indexed.definition.definitions[0]!.uri).pathname, '/history/renamed.d.ts');
  assert.deepEqual((await run()).hover, old.hover);
  assert.ok(!item.reads.some((uri) => uri.startsWith('file:') && !uri.includes('/node_modules/')));
});

test('历史 Vue 悬浮与本地定义保留脚本原文偏移，模板区域不返回脚本提示', async () => {
  const item = fixture();
  const text = '<template>{{ local }}</template>\r\n<script setup lang="ts">\r\n/** 本地说明 */\r\nconst local = "旧值";\r\nconsole.log(local);\r\n</script>';
  const { request, options } = item.query(text, 'old', 'vue', '组件.vue');
  const selected = { ...request, offset: text.lastIndexOf('local') + 1 };
  const hover = await item.services.semantic(selected, { source: options.source, mode: 'hover' });
  assert.match(hover.hover!.title, /local.*旧值/);
  assert.match(hover.hover!.description, /本地说明/);
  const result = await item.services.semantic(selected, { source: options.source, mode: 'definition' });
  assert.equal(result.definitions[0]!.uri.split('?')[0], options.source.uri.split('?')[0]);
  assert.equal(result.definitions[0]!.range.start, text.indexOf('local ='));
  assert.deepEqual(await item.services.semantic({ ...selected, offset: text.indexOf('local') }, { source: options.source, mode: 'hover' }), { definitions: [] });
  assert.deepEqual(await item.services.semantic({ ...selected, cancellation: { isCancellationRequested: true } }, { source: options.source, mode: 'hover' }), { definitions: [] });
});

test('局部参数遮蔽导入时保留真实类型依赖，空白悬浮不建立文件图', async () => {
  const item = fixture();
  item.documents.set('old:modes.ts', 'export enum Mode { Enabled = "wrong" }');
  item.documents.set('old:box.ts', 'export interface Box {\n/** 字段注释 */\nEnabled: string;\n}');
  const text = 'import { Mode } from "./modes";\nimport { Box } from "./box";\nfunction read(Mode: Box) { return Mode.Enabled; }';
  const { request, options } = item.query(text);
  const query = { source: options.source, mode: 'hover' as const };
  const hover = await item.services.semantic({ ...request, offset: text.lastIndexOf('Enabled') + 2 }, query);
  assert.match(hover.hover!.title, /Box.Enabled: string/);
  assert.match(hover.hover!.description, /字段注释/);
  const count = item.reads.length;
  assert.deepEqual(await item.services.semantic({ ...request, offset: text.indexOf('\n') }, query), { definitions: [] });
  assert.equal(item.reads.length, count);
});

test('Vue 只提示顶层脚本，CRLF、中文、双脚本和模板伪脚本不影响坐标', async () => {
  const item = fixture();
  const text = '<!-- <script>bad()</script> -->\r\n<template><template v-if="ok">{{ "<script>" }}</template></template>\r\n<script lang="ts">\r\nimport { send } from "./dependency";\r\n</script>\r\n<script setup lang="ts">\r\n// 中文😀\r\nconst value = send(42);\r\n</script>\r\n<style>.x { color: red; }</style>';
  const { request, options } = item.query(text, 'old', 'vue', '组件%.vue');
  const hints = await item.provide(request, options);
  assert.ok(hints.some((hint) => hint.text === 'previous:' && hint.offset === text.indexOf('42')));
  assert.ok(hints.every((hint) => hint.offset >= text.indexOf('import') && hint.offset < text.lastIndexOf('</script>')));
  assert.equal(historyScript('<template><script>bad()</script></template>', 'vue'), undefined);
  assert.equal(historyScript('<script src="./external.ts"></script>', 'vue'), undefined);
  assert.equal(historyScript('<script lang="coffee">x</script>', 'vue'), undefined);
});

test('范围、开关、取消、仓库状态更新和不同文本均重新核对', async () => {
  const item = fixture(), text = 'import { send } from "./dependency";\nsend(8);';
  const { request, options } = item.query(text);
  assert.deepEqual(await item.provide({ ...request, cancellation: { isCancellationRequested: true } }, options), []);
  assert.deepEqual(await item.provide(request, { ...options, start: 0, end: 5 }), []);
  const disabled = { ...preferences, includeInlayParameterNameHints: 'none' as const };
  assert.ok(!(await item.provide(request, { ...options, preferences: { typescript: disabled, javascript: disabled } })).some((hint) => hint.kind === 'parameter'));
  await item.provide(request, options);
  item.documents.set('old:dependency.ts', 'export function send(staged: number) { return staged; }');
  const next = item.query(text, 'old', 'typescript', 'entry.ts', 2);
  assert.ok((await item.provide(next.request, next.options)).some((hint) => hint.text === 'staged:'));
  const changed = item.query('function local(localName: string) {}\nlocal("x");');
  assert.ok((await item.provide(changed.request, changed.options)).some((hint) => hint.text === 'localName:'));
});

test('标准库参数仍由官方 TypeScript 推断，不为特定调用硬编码', async () => {
  const item = fixture(), libraryUri = pathToFileURL(require.resolve('typescript/lib/lib.es5.d.ts')).href;
  const reader: WorkspaceReader = { root: () => 'file:///history/', read: async (uri) => uri === libraryUri ? { text: await readFile(new URL(uri), 'utf8'), version: 1 } : undefined };
  const provide = createHistoryHintService(reader, () => ({ libraryUri }));
  const text = 'Object.assign({}, { a: 1 });\n[1, 2].map((n) => n + 1);\nconst values: number[] = []; values.push(3);';
  const { request, options } = item.query(text);
  const hints = await provide(request, options);
  assert.ok(hints.some((hint) => hint.text === 'callbackfn:'));
  assert.ok(hints.some((hint) => hint.text === '...items:'));
});

test('历史 paths 配置、含空格百分号的导入及 JSX 继续按原语言解析', async () => {
  const item = fixture();
  item.documents.set('old:tsconfig.json', '{"compilerOptions":{"baseUrl":".","paths":{"@old/*":["./*"]}}}');
  item.documents.set('old:token%20%25.ts', 'export function label(caption: string) { return caption; }');
  const text = 'import { label } from "@old/token %";\nconst node = <div />;\nlabel("内容");';
  const { request, options } = item.query(text, 'old', 'typescriptreact', 'entry.tsx');
  assert.ok((await item.provide(request, options)).some((hint) => hint.text === 'caption:'));
  const js = item.query('<script setup>\n/** @param {number} amount */\nfunction pay(amount) {}\npay(3);\n</script>', 'old', 'vue', 'entry.vue');
  assert.ok((await item.provide(js.request, js.options)).some((hint) => hint.text === 'amount:'));
});

test('依赖文件预算耗尽时仍保留入口与标准库的参数提示', async () => {
  const item = fixture(), libraryUri = pathToFileURL(require.resolve('typescript/lib/lib.es2022.d.ts')).href;
  const libraryRoot = new URL('./', libraryUri).href;
  const reader: WorkspaceReader = { root: () => 'file:///history/', read: async (uri) => uri.startsWith(libraryRoot) ? { text: await readFile(new URL(uri), 'utf8'), version: 1 } : undefined };
  const provide = createHistoryHintService(reader, () => ({ libraryUri, prioritizeLibrary: true, maxFiles: 1, maxDepth: 1 }));
  const text = 'import { send } from "./missing";\nObject.assign({}, {});\n[1].map(n => n);';
  const { request, options } = item.query(text);
  const hints = await provide(request, options);
  assert.ok(hints.some((hint) => hint.text === 'target:'));
  assert.ok(hints.some((hint) => hint.text === 'source:'));
  assert.ok(hints.some((hint) => hint.text === 'callbackfn:'));
});

test('线程历史查询与直接查询一致，热查询复用图且不读当前源码', async (context) => {
  const item = fixture(), errors: unknown[] = [];
  item.documents.set('old:types.d.ts', 'declare module "modes" { export enum Mode { Enabled = "worker-old" } }');
  /** 主线程只提供已知历史文件，额外读取会暴露版本混用。 */
  const reader: WorkspaceReader = { root: () => 'file:///history/', revision: () => '1', findFiles: item.reader.findFiles!, read: async (uri) => {
    const parsed = new URL(uri);
    if (parsed.protocol === 'file:' && parsed.pathname.includes('/node_modules/')) return undefined;
    if (parsed.protocol !== 'git:') throw new Error('不允许回退到当前工程源码。');
    const data = JSON.parse(decodeURIComponent(parsed.search.slice(1)));
    const text = item.documents.get(`${data.ref}:${parsed.pathname.split('/').pop()}`);
    return text === undefined ? undefined : { text, version: 1 };
  } };
  const compute = createComputeServices({ reader, roots: () => ['file:///history/'], settings: () => ({ history: {} }), filename: fileURLToPath(new URL('../dist/compute-worker.cjs', import.meta.url)), logger: { info() {}, error: (...args) => errors.push(args) } });
  context.after(() => compute.dispose());
  const text = '<script setup lang="ts">\nimport { send } from "./dependency";\nimport { Mode } from "modes";\nMode.Enabled;\nsend(9);\n</script>';
  const { request, options } = item.query(text, 'old', 'vue', 'entry.vue');
  const memory = process.memoryUsage().rss, start = performance.now();
  const hints = await compute.historyHints(request, options), cold = performance.now() - start;
  assert.deepEqual(hints, await item.provide(request, options));
  assert.ok(hints?.some((hint) => hint.text === 'previous:'));
  const selected = { ...request, offset: text.lastIndexOf('send(9)') + 1 };
  const semantic = { source: options.source, mode: 'hover' as const };
  const hover = await compute.historySemantic(selected, semantic);
  assert.deepEqual(hover, await item.services.semantic(selected, semantic));
  assert.match(hover!.hover!.title, /send\(previous: number\)/);
  const ambientRequest = { ...request, offset: text.indexOf('Enabled') + 1 };
  const ambientHover = await compute.historySemantic(ambientRequest, semantic);
  assert.deepEqual(ambientHover, await item.services.semantic(ambientRequest, semantic));
  assert.match(ambientHover!.hover!.title, /worker-old/);
  const definition = await compute.historySemantic(selected, { ...semantic, mode: 'definition' });
  assert.equal(new URL(definition!.definitions[0]!.uri).protocol, 'git:');
  const times: number[] = [];
  for (let index = 0; index < 30; index++) {
    const start = performance.now();
    assert.deepEqual(await compute.historyHints(request, options), hints);
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  context.diagnostic(JSON.stringify({ coldMs: +cold.toFixed(2), warmMedianMs: +times[15]!.toFixed(2), rssDeltaMiB: +((process.memoryUsage().rss - memory) / 1048576).toFixed(2) }));
  assert.deepEqual(errors, []);
});
