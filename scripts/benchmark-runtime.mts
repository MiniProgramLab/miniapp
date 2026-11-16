import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { LanguageRequest, WorkspaceReader } from '../src/api';
import { createWorkspaceRevisions } from '../src/core/workspace-revisions';
import { createDependencyTracking } from '../src/adapters/vscode/dependency-tracking';
import { clearTagCache, scanTags, tagAt } from '../src/languages/wxml/parser';
import { expressionAt, templateExpressions } from '../src/languages/wxml/expression';
import { createScriptResolver } from '../src/languages/typescript';
import { createTemplateResolver } from '../src/languages/wxml';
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
console.log(JSON.stringify({ gc: !!global.gc, results }, null, 2));
