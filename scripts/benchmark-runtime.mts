import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { LanguageRequest, WorkspaceReader } from '../src/api';
import { createWorkspaceRevisions } from '../src/core/workspace-revisions';
import { createDependencyTracking } from '../src/adapters/vscode/dependency-tracking';
import { checkWorkspace } from '../src/core/workspace-check';
import { createProjectFileResolver } from '../src/resolution';
import { metadataDiagnostics } from '../src/languages/wxml/metadata';
import { clearTagCache, scanTags, tagAt } from '../src/languages/wxml/parser';
import { expressionAt, templateExpressions } from '../src/languages/wxml/expression';
import { templateDiagnostics } from '../src/languages/wxml/checks';
import { createScriptResolver } from '../src/languages/typescript';
import { createNavigatorPlugin, createTemplateResolver } from '../src/languages/wxml';
import { provideAutoClosingTag, provideLinkedTags } from '../src/languages/wxml/tag-editing';
import { structure } from '../src/languages/wxml/structure';
import { createCssModule } from '../src/languages/css';

/** 合成工作区只通过公共端口访问，不依赖业务文件名或本机工程。 */
function workspace(files: Record<string, string>, entry: string, offset = 0) {
  const root = 'memfs://runtime/', documents = new Map(Object.entries(files).map(([name, text]) => [root + name, text]));
  const revisions = createWorkspaceRevisions(), tracking = createDependencyTracking(revisions.revision);
  let reads = 0;
  const reader: WorkspaceReader = { root: () => root, revision: tracking.observe, capture: tracking.capture,
    read: async (uri) => { tracking.observe(uri); reads++; const text = documents.get(uri); return text === undefined ? undefined : { text }; },
    findFiles: async (_uri, pattern, limit, scope) => { tracking.observe(scope?.root ?? root); return [...documents.keys()].filter((uri) => uri.startsWith(scope?.root ?? root) && (pattern.includes('wxml') ? uri.endsWith('.wxml') : uri.endsWith('.d.ts'))).slice(0, limit); } };
  const request: LanguageRequest = { document: { uri: root + entry, text: documents.get(root + entry)!, version: 1, languageId: entry.endsWith('.scss') ? 'scss' : 'wxml' }, offset, cancellation: { isCancellationRequested: false } };
  return { reader, request, reads: () => reads };
}

/** 首次与连续操作分别计时，逐次核对结果，回收后记录保留堆内存。 */
async function measure(name: string, run: () => unknown | Promise<unknown>, reads = () => 0, repetitions = 30) {
  global.gc?.();
  const heap = process.memoryUsage().heapUsed, before = reads(), start = performance.now();
  const expected = await run(), firstMs = performance.now() - start, firstReads = reads() - before;
  const samples: number[] = [], warmReads = reads();
  for (let index = 0; index < repetitions; index++) {
    const start = performance.now(), result = await run();
    samples.push(performance.now() - start);
    assert.deepEqual(result, expected);
  }
  global.gc?.(); samples.sort((a, b) => a - b);
  return { name, firstMs: +firstMs.toFixed(3), medianMs: +samples[Math.floor(samples.length / 2)]!.toFixed(3), p95Ms: +samples[Math.min(samples.length - 1, Math.floor(samples.length * .95))]!.toFixed(3),
    firstReads, warmReads: reads() - warmReads, heapRetainedMiB: +((process.memoryUsage().heapUsed - heap) / 1048576).toFixed(3),
    resultHash: createHash('sha256').update(JSON.stringify(expected) ?? 'undefined').digest('hex').slice(0, 16) };
}

const results = [];
const text = '<view class="row" wx:if="{{ready}}"><text>{{title}}</text></view>'.repeat(1800);
clearTagCache(); [...scanTags(text)];
results.push(await measure('wxml.tagAt.hot', () => { let total = 0; for (let index = 0; index < 100; index++) total += tagAt(text, text.length - 5)?.start ?? 0; return total; }));
templateExpressions(text);
results.push(await measure('wxml.expressionAt.hot', () => { let total = 0; for (let index = 0; index < 100; index++) total += expressionAt(text, text.lastIndexOf('title'))?.range.start ?? 0; return total; }));

// 在结构已解析的长页面中查询末尾标签，分别记录路由选择和标签配对的耗时。
const links = '<view><navigator url="/detail?id={{id}}">详情</navigator></view>\n'.repeat(1500) + '<footer>';
const page = workspace({ 'page.wxml': links }, 'page.wxml').request;
const route = createNavigatorPlugin({ query: async (_request, access) => ({
  definitions: [], completions: [], diagnostics: [], hover: { title: access.method, description: access.urls[0]!.text, range: access.range },
}) }).setup({ logger: { info() {}, error() {} }, subscriptions: { add: (item) => item } });
const url = { ...page, offset: links.lastIndexOf('/detail') };
const closing = { ...page, offset: links.lastIndexOf('</navigator>') + 3 };
const insertion = { ...page, offset: links.length };
structure(links);
results.push(await measure('wxml.navigator.hover.hot', async () => {
  const hover = await route.hover!.provide(url);
  assert.ok(hover);
  return hover;
}));
results.push(await measure('wxml.tags.edit.hot', () => {
  const linked = provideLinkedTags(closing), insert = provideAutoClosingTag(insertion);
  assert.ok(linked); assert.equal(insert, '</footer>');
  return { linked, insert };
}));

const types = Array.from({ length: 200 }, (_, index) => `/** 字段说明 */ field${index}:string;`).join('\n');
const typed = workspace({ 'page.wxml': '{{model.}}', 'page.ts': `import type {Model} from './types';Page({data:{model:{} as Model}});`, 'types.ts': 'interface Base {' + types + '} export type Model = {[K in keyof Base as `mapped_${K & string}`]:Base[K]} & {enabled:boolean};' }, 'page.wxml', 8);
const scripts = createScriptResolver(typed.reader);
results.push(await measure('typescript.mapped.completion', async () => (await scripts.complete!({ ...typed.request, deferCompletionDetails: true }, { text: 'model.', range: { start: 2, end: 8 }, bindings: [] })).map((item) => item.label), typed.reads));

const markup = Array.from({ length: 400 }, (_, index) => `{{model.mapped_field${index % 200}}}`).join('\n');
const diagnosis = { ...typed.request, document: { ...typed.request.document, text: markup } };
results.push(await measure('typescript.batch.diagnostics', async () => (await scripts.diagnoseExpressions!({ ...diagnosis, analysisScope: {} }, templateExpressions(markup))).map((items) => items?.map((item) => item.code)), typed.reads, 12));

const scopedMarkup = '<view wx:for="{{groups}}" wx:for-item="group"><view wx:for="{{group.rows}}" wx:for-item="row">' + '{{row.label}}'.repeat(400) + '</view></view>';
const scoped = workspace({ 'page.wxml': scopedMarkup, 'page.ts': "Page({data:{groups:[{rows:[{label:'甲'}]}]}});" }, 'page.wxml');
const scopedScripts = createScriptResolver(scoped.reader), scopedExpressions = templateExpressions(scopedMarkup);
results.push(await measure('typescript.scoped.diagnostics', async () => (await scopedScripts.diagnoseExpressions!({ ...scoped.request, analysisScope: {} }, scopedExpressions)).map((items) => items?.map((item) => item.code)), scoped.reads, 12));

// 每轮改动页面末尾的注释，使模板索引失效；诊断仍须在相同源码位置报告同一处错误。
const repeatedRows = '<view wx:for="{{groups}}" wx:for-item="group"><view wx:for="{{group.rows}}" wx:for-item="row">'
  + '<view><text>{{row.label}}</text><text>{{group.title}}</text></view>'.repeat(850)
  + '</view></view>{{absent}}<template name="empty"><view/></template>';
const edited = workspace({ 'page.wxml': repeatedRows, 'page.ts': "Page({data:{groups:[{title:'组', rows:[{label:'行'}]}]}});" }, 'page.wxml');
const editedScripts = createTemplateResolver(edited.reader, createScriptResolver(edited.reader));
let editVersion = 0;
/** 修改后的快照分别用于测量表达式收集及包含脚本语义的整轮名称诊断。 */
const nextEdit = () => ({
  ...edited.request, analysisScope: {}, document: { ...edited.request.document, text: repeatedRows + '<!--' + ++editVersion + '-->', version: editVersion },
});
results.push(await measure('wxml.edited.expressions', () => templateExpressions(nextEdit().document.text), undefined, 15));
results.push(await measure('wxml.edited.nameDiagnostics', async () => {
  const findings = await templateDiagnostics(nextEdit(), editedScripts);
  assert.equal(findings.length, 1);
  assert.equal(repeatedRows.slice(findings[0]!.range.start, findings[0]!.range.end), 'absent');
  return findings;
}, edited.reads, 15));

const styleText = Array.from({ length: 1800 }, (_, index) => `$unused${index}:${index}px;`).join('\n')
  + '\n$seed:#fff; $a:$seed; $b:$a; $tone:$b;\n@mixin box {\n' + Array.from({ length: 16 }, (_, index) => `prop-${index}:$tone;`).join('\n') + '\n}\na {@include box;}';
const styles = workspace({ 'index.scss': styleText }, 'index.scss', styleText.lastIndexOf('box') + 1);
const feature = createCssModule(styles.reader).plugin.setup({ logger: { info() {}, error() {} }, subscriptions: { add: (value) => value } });
results.push(await measure('scss.mixin.hover', async () => { const hover = await feature.hover!.provide(styles.request); assert.ok(hover?.code?.[0]); return hover.code[0].value; }, styles.reads));

const pages = Object.fromEntries(Array.from({ length: 240 }, (_, index) => [`page${index}.wxml`, index < 8 ? '<import src="./shared"/><template is="row" data="{{title:label}}"/>' : '<view>{{other}}</view>']));
const pageScripts = Object.fromEntries(Array.from({ length: 8 }, (_, index) => [`page${index}.ts`, `Page({data:{/** 页面字段 */label:'${index}'}});`]));
const templates = workspace({ ...pages, ...pageScripts, 'shared.wxml': '<template name="row">{{title}}</template>' }, 'shared.wxml', 25);
const resolver = createTemplateResolver(templates.reader, createScriptResolver(templates.reader));
results.push(await measure('wxml.named.hover', async () => { const hover = await resolver.hover!(templates.request, { text: 'title', range: { start: 23, end: 28 }, bindings: [] }); assert.ok(hover); return { title: hover.title, type: hover.type, description: hover.description }; }, templates.reads, 12));

// 每次新建解析器，让页面诊断和导航对同一配置的复用也纳入基准。
const paths = workspace({ 'page.wxml': '<card/>', 'package.json': '{}', 'vite.config.ts': 'import base from "./base"; export default base;',
  'base.ts': 'export default {resolve:{alias:{"@card":"./components/card"}}};' }, 'page.wxml');
results.push(await measure('resolution.alias.newResolver', async () => {
  const uri = paths.request.document.uri;
  const targets = await createProjectFileResolver(paths.reader, uri).candidates('@card', uri, 'script');
  assert.ok(targets.some((target) => target.endsWith('/components/card')));
  return targets;
}, paths.reads));

// 重复标签使用普通属性和等价事件名，诊断仍逐个返回源码坐标。
const catalog = { tags: [{ name: 'card', description: '', attributes: [
  { name: 'bindtap', description: '', type: 'event' }, { name: 'old', description: '', type: 'string', deprecated: '已弃用' },
] }], globalAttributes: [{ name: 'title', description: '', type: 'string' }] };
const cards = '<card catch:tap="tap" title="标题"/>'.repeat(100) + '<card old="x"/>';
const metadata = workspace({ 'page.wxml': cards.repeat(10) }, 'page.wxml');
results.push(await measure('wxml.metadata.diagnostics', () => {
  const findings = metadataDiagnostics(metadata.request, catalog);
  assert.equal(findings.length, 10);
  return findings;
}));

// 报告包含许多无问题文件和一条真实诊断，检查 UTF-16 行列与覆盖数。
const cleanText = '<view/>\r\n'.repeat(1200), marked = cleanText + '😀错';
const checkFiles = Object.fromEntries(Array.from({ length: 32 }, (_, i) => [i + '.wxml', i === 31 ? marked : cleanText]));
const project = workspace(checkFiles, '31.wxml');
const files = Object.keys(checkFiles).map((name) => ({ uri: new URL(name, project.request.document.uri).href, languageId: 'wxml' }));
results.push(await measure('workspace.report.positions', async () => {
  const { report } = await checkWorkspace(project.reader, files, [{ id: 'fixture', name: '测试', languages: ['wxml'], active: () => true,
    provide: (request) => request.document.text.endsWith('错') ? [{ code: 'test', severity: 'warning', message: '测试', range: { start: marked.length - 1, end: marked.length } }] : [],
  }], { cancellation: project.request.cancellation });
  assert.equal(report.checked, files.length);
  assert.deepEqual(report.findings[0]?.position.start, { line: 1200, character: 2 });
  return report.findings;
}, project.reads, 12));
console.log(JSON.stringify({ gc: !!global.gc, results }, null, 2));
