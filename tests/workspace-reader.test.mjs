import assert from 'node:assert/strict';
import test from 'node:test';
import Module, { createRequire } from 'node:module';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** 通过编辑器端口控制搜索完成顺序、结构事件和文件提供器。 */
function fixture() {
  const documents = [], searches = [], providerReads = [];
  const env = {}, disposable = { dispose() {} };
  let created, configured;
  /** URI 保留本地路径和虚拟资源协议。 */
  const parse = (value) => {
    const url = new URL(value);
    return { scheme: url.protocol.slice(0, -1), authority: url.host, path: url.pathname, query: url.search,
      fragment: url.hash, fsPath: url.protocol === 'file:' ? fileURLToPath(url) : url.pathname, toString: () => url.href };
  };
  const root = parse('memfs:///work');
  const stub = { env, Uri: { parse }, EventEmitter: class { fire() {} dispose() {} },
    RelativePattern: class { constructor(baseUri, pattern) { Object.assign(this, { baseUri, pattern }); } },
    languages: { match: ({ pattern }, doc) => Number(pattern.pattern === '**/*.wxml' && doc.uri.path.endsWith('.wxml')) },
    workspace: { textDocuments: documents, getWorkspaceFolder: () => ({ uri: root }),
      findFiles: (_include, _exclude, limit) => new Promise((resolve, reject) => searches.push({ limit, resolve, reject })),
      fs: { readFile: async (uri) => { providerReads.push(uri.toString()); return new TextEncoder().encode('提供器内容'); } },
      onDidChangeTextDocument: () => disposable, onDidOpenTextDocument: () => disposable, onDidCloseTextDocument: () => disposable,
      onDidChangeConfiguration: (callback) => { configured = callback; return disposable; }, onDidChangeWorkspaceFolders: () => disposable,
      createFileSystemWatcher: () => ({ ...disposable, onDidChange: () => disposable, onDidDelete: () => disposable,
        onDidCreate: (callback) => { created = callback; return disposable; } }) } };
  const require = createRequire(import.meta.url), original = Module._load;
  const filename = require.resolve('../src/adapters/vscode/workspace-reader.ts');
  delete require.cache[filename];
  try {
    Module._load = function load(name, ...args) { return name === 'vscode' ? stub : original.call(this, name, ...args); };
    const { createWorkspaceReader } = require(filename);
    const subscriptions = [], reader = createWorkspaceReader(subscriptions);
    return { reader, documents, searches, providerReads, env, parse, createWorkspaceReader,
      search: (limit) => reader.findFiles(root.toString(), '**/*.wxml', limit),
      created: (name) => created(parse(root.toString() + '/' + name)),
      configure: (key) => configured({ affectsConfiguration: (section) => section === key }),
      dispose: () => subscriptions.forEach((item) => item.dispose()) };
  } finally { Module._load = original; }
}

test('不同上限共享文件枚举，保留草稿优先级，结构变化中的旧结果不能覆盖新清单', async () => {
  const host = fixture(), base = 'memfs:///work/';
  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((name) => host.parse(base + name + '.wxml'));
  try {
    const first = host.search(2), shared = host.search(1), larger = host.search(4);
    assert.deepEqual(host.searches.map((item) => item.limit), [2, 4]);
    host.searches[1].resolve([a, b, c]); await larger;
    host.searches[0].resolve([a, b]); await first;
    assert.deepEqual(await shared, [a.toString()]);
    host.documents.push({ uri: d });
    assert.deepEqual(await host.search(8), [d, a, b, c].map(String));
    assert.deepEqual(await host.search(1), [d.toString()]);
    assert.equal(host.searches.length, 2);
    host.documents.length = 0;
    host.created('e.wxml');
    const stale = host.search(1);
    host.created('f.wxml');
    const fresh = host.search(2);
    host.searches[3].resolve([c]); await fresh;
    host.searches[2].resolve([a]); await stale;
    assert.deepEqual(await host.search(8), [c.toString()]);
    assert.equal(host.searches.length, 4);
    host.created('g.wxml');
    const failed = host.search(2);
    host.searches[4].reject(new Error('枚举中断'));
    await assert.rejects(failed, /枚举中断/);
    const retry = host.search(2); host.searches[5].resolve([b]); await retry;
    assert.deepEqual(await host.search(8), [b.toString()]);
    host.configure('search');
    const configured = host.search(8);
    host.searches[6].resolve([c]); assert.deepEqual(await configured, [c.toString()]);
    host.created('h.wxml'); host.documents.push({ uri: d }, { uri: b });
    assert.deepEqual(await host.search(2), [d, b].map(String));
    assert.equal(host.searches.length, 7);
  } finally { host.dispose(); }
});

test('本地快照与编辑器解码一致，草稿优先，远程及虚拟资源走文件提供器', async () => {
  const host = fixture(), directory = await mkdtemp(join(tmpdir(), 'miniapp-reader-'));
  try {
    const file = join(directory, '本地 文件.wxml'), uri = pathToFileURL(file).href;
    await writeFile(file, '\uFEFF<view>正文</view>');
    assert.deepEqual(await host.reader.read(uri), { text: '<view>正文</view>' });
    assert.deepEqual(host.providerReads, []);
    const reader = host.createWorkspaceReader();
    host.documents.push({ uri: host.parse(uri), version: 7, getText: () => '未保存' });
    assert.deepEqual(await reader.read(uri), { text: '未保存', version: 7 });
    host.documents.length = 0;
    const virtual = 'memfs:///work/file.wxml';
    assert.deepEqual(await reader.read(virtual), { text: '提供器内容' });
    host.env.remoteName = 'ssh-remote';
    assert.deepEqual(await reader.read(uri), { text: '提供器内容' });
    assert.deepEqual(host.providerReads, [virtual, uri]);
  } finally { host.dispose(); await rm(directory, { recursive: true, force: true }); }
});
