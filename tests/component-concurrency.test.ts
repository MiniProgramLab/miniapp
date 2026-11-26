import assert from 'node:assert/strict';
import test from 'node:test';
import type { LanguageRequest, WorkspaceReader } from '../src/api';
import { createWorkspaceRevisions } from '../src/core/workspace-revisions';
import { createComponentScriptResolver } from '../src/languages/typescript';
import { ScriptProject } from '../src/languages/typescript/project';
import { createComponentResolver } from '../src/languages/wxml';
import { createComponentCache } from '../src/languages/wxml/component-cache';

test('连续编辑使用的组件快照按实际持有的依赖清单计量', async () => {
  const reader: WorkspaceReader = { root: () => undefined, read: async () => undefined, revision: () => '0' };
  const cancellation = { isCancellationRequested: false };
  /** 模拟多组件页面连续两轮相同的查询，分别覆盖共享清单和独立清单。 */
  async function countBuilds(shared: boolean): Promise<number> {
    const cache = createComponentCache(reader);
    let builds = 0;
    for (let round = 0; round < 2; round++) {
      for (let component = 0; component < 35; component++) {
        await cache.provide(String(component), cancellation, async () => {
          builds++;
          const dependencies = Array.from({ length: 400 }, (_, index) => ({
            uri: `file:///workspace/packages/miniprogram/components/component-${component}/dependencies/source-${index}.ts`, revision: '0',
          }));
          const own = shared ? dependencies : dependencies.map((item) => ({ ...item, uri: item.uri + 'x' }));
          const info = { complete: true, description: '', definitions: [], properties: [], registrations: {}, dependencies: own };
          return { info, dependencies };
        });
      }
    }
    return builds;
  }
  assert.equal(await countBuilds(true), 35, '共享的依赖清单只占一份预算，第二轮应全部复用');
  assert.equal(await countBuilds(false), 70, '独立清单仍须分别计量，超过总预算的条目按访问顺序淘汰');
});

/** 等价 reader 包装共享修订域，独立调用者保留自己的取消状态。 */
test('不同 reader 包装合并同一类型图，取消首个请求不会中断其他请求', async () => {
  const root = 'file:///wrapped/';
  let reads = 0, entered!: () => void, release!: () => void;
  const ready = new Promise<void>((resolve) => { entered = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const reader: WorkspaceReader = { root: () => root, revision: () => '0', read: async (uri) => {
    if (uri !== root + 'page.ts') return undefined;
    reads++; entered(); await gate; return { text: `Page({data:{title:'标题'}});` };
  } };
  const cancellation = { isCancellationRequested: false };
  const request: LanguageRequest = { document: { uri: root + 'page.wxml', text: '{{title}}', version: 1, languageId: 'wxml' }, offset: 3, cancellation };
  const first = new ScriptProject({ ...reader, read: (uri) => reader.read(uri) }, request, {}).create();
  const second = new ScriptProject({ ...reader, read: (uri) => reader.read(uri) }, { ...request, cancellation: { isCancellationRequested: false } }, {}).create();
  await ready; cancellation.isCancellationRequested = true; release();
  assert.equal(await first, undefined); assert.ok(await second); assert.equal(reads, 1);
});

test('组件并发悬浮共享元数据，取消与补全详情保持准确', async () => {
  const root = 'file:///component-shared/';
  const documents = new Map([
    [root + 'app.json', '{}'], [root + 'package.json', '{}'],
    [root + 'page.json', '{"usingComponents":{"my-card":"./card/index"}}'],
    [root + 'card/index.ts', `Component({properties:{/** 标题一 */ title:{type:String,value:'默认'}}});`],
    [root + 'card/index.wxml', '<view/>'],
  ]);
  const revisions = createWorkspaceRevisions();
  const reader: WorkspaceReader = { root: () => root, revision: revisions.revision, read: async (uri) => { const text = documents.get(uri); return text === undefined ? undefined : { text, version: 1 }; } };
  let inspected = 0, entered!: () => void, release!: () => void;
  const ready = new Promise<void>((resolve) => { entered = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const components = createComponentResolver(reader, (snapshot) => {
    const actual = createComponentScriptResolver(snapshot);
    return { ...actual, inspect: async (request, uri, includeInstance, inspection) => {
      if (uri === root + 'card/index.ts') { inspected++; entered(); if (inspected === 1) await gate; }
      return actual.inspect(request, uri, includeInstance, inspection);
    } };
  });
  const text = '<my-card title/>';
  const cancellation = { isCancellationRequested: false };
  const request: LanguageRequest = { document: { uri: root + 'page.wxml', text, version: 1, languageId: 'wxml' }, offset: text.indexOf('title') + 2, cancellation };
  const hover = components.hover(request);
  const otherHover = components.hover({ ...request, cancellation: { isCancellationRequested: false } });
  await ready; cancellation.isCancellationRequested = true; release();
  assert.equal(await hover, undefined);
  assert.match((await otherHover)!.description, /标题一/);
  assert.equal(inspected, 1);
  const current = { ...request, cancellation: { isCancellationRequested: false } };
  assert.match((await components.hover(current))!.description, /标题一/); assert.equal(inspected, 1, '完整元数据可跨交互复用');
  assert.ok((await components.completion!(current)).some((item) => item.label === 'title' && item.documentation.includes('标题一')));
  const previous = inspected;
  documents.set(root + 'card/index.ts', `Component({properties:{/** 标题二 */ title:{type:Number,value:2}}});`); revisions.changed(root + 'card/index.ts', root);
  const updated = await components.hover(current);
  assert.match(updated!.description, /标题二/); assert.match(updated!.description, /number/); assert.equal(inspected, previous + 1);
  const definition = (await components.definition(current))[0]!;
  assert.equal(definition.uri, root + 'card/index.ts');
  assert.equal(documents.get(definition.uri)!.slice(definition.range.start, definition.range.end), 'title');
});
