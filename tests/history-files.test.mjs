import assert from 'node:assert/strict';
import test from 'node:test';
import Module, { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** 最小编辑器 URI 端口，Git 进程和文件名编码仍使用真实实现。 */
class Uri {
  constructor(value) { this.url = new URL(value); }
  static parse(value) { return new Uri(value); }
  static file(value) { return new Uri(pathToFileURL(value).href); }
  static joinPath(base, value) { return Uri.file(join(base.fsPath, value)); }
  get scheme() { return this.url.protocol.slice(0, -1); }
  get path() { return decodeURIComponent(this.url.pathname); }
  get fsPath() { return this.scheme === 'file' ? fileURLToPath(this.url) : this.path; }
  get query() { return decodeURIComponent(this.url.search.slice(1)); }
  with(parts) {
    const value = new URL(this.url);
    if (parts.path !== undefined) value.pathname = parts.path.split('/').map(encodeURIComponent).join('/');
    if (parts.query !== undefined) value.search = encodeURIComponent(parts.query);
    return new Uri(value.href);
  }
  toString() { return this.url.href; }
}

test('Git 声明枚举隔离提交、暂存区与当前目录，保留特殊文件名及范围上限', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'miniapp-history-files-'));
  const root = Uri.file(directory), require = createRequire(import.meta.url), original = Module._load;
  const api = { git: { path: 'git' }, getRepository: () => ({ rootUri: root }) };
  const stub = { Uri, extensions: { getExtension: () => ({ activate: async () => ({ getAPI: () => api }) }) } };
  /** 仅替换编辑器端口，版本内容来自临时 Git 仓库。 */
  const filename = require.resolve('../src/adapters/vscode/history-files.ts');
  let search;
  try {
    delete require.cache[filename];
    Module._load = function load(name, ...args) { return name === 'vscode' ? stub : original.call(this, name, ...args); };
    search = require(filename).findHistoryDeclarations;
  } finally { Module._load = original; }
  /** 单次身份参数不会改动全局 Git 配置。 */
  const git = (...args) => execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  /** 查询和范围都携带同一版本与代次。 */
  const query = (ref, path = directory) => root.with({ path, query: JSON.stringify({ path, ref, miniappSnapshot: 1 }) }).toString().replace(/^file:/, 'git:');
  try {
    git('init', '-q');
    await mkdir(join(directory, 'types[特殊]'));
    await mkdir(join(directory, 'node_modules'));
    for (const name of ['旧 声明%\n.d.ts', 'types[特殊]/inner.d.ts', 'node_modules/ignored.d.ts', 'entry.ts']) await writeFile(join(directory, name), '// 声明');
    git('add', '-f', '.'); git('-c', 'user.name=测试', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fix: 枚举测试');
    const commit = git('rev-parse', 'HEAD').trim();
    await rm(join(directory, '旧 声明%\n.d.ts'));
    await writeFile(join(directory, 'new.d.ts'), '// 新声明');
    /** 输出 URI 必须保留 ref，文件名中的空格、百分号与换行不能拆断。 */
    const names = async (ref, limit = 20, scope = directory) => (await search(query(ref), '**/*.d.ts', limit, { root: query(ref, scope) })).map((value) => {
      const data = JSON.parse(Uri.parse(value).query);
      assert.equal(data.ref, ref);
      assert.equal(data.miniappSnapshot, 1);
      return data.path.slice(directory.length + 1);
    });
    assert.deepEqual((await names(commit)).sort(), ['types[特殊]/inner.d.ts', '旧 声明%\n.d.ts'].sort());
    assert.deepEqual((await names('~')).sort(), (await names(commit)).sort());
    assert.deepEqual(await names(commit, 20, join(directory, 'types[特殊]')), ['types[特殊]/inner.d.ts']);
    assert.equal((await names(commit, 1)).length, 1);
    git('add', '-A');
    assert.deepEqual((await names('~')).sort(), ['new.d.ts', 'types[特殊]/inner.d.ts']);
    assert.deepEqual(await names(''), await names('~'));
    assert.deepEqual((await names(commit)).sort(), ['types[特殊]/inner.d.ts', '旧 声明%\n.d.ts'].sort());
    assert.deepEqual(await search(query(commit), '**/*.d.ts', 10, { root: query(commit, join(directory, '..')) }), []);
    assert.deepEqual(await search(query('--help'), '**/*.d.ts', 10), []);
    assert.deepEqual(await search(query(commit), '**/*.ts', 10), []);
    await assert.rejects(search(query('missing-ref'), '**/*.d.ts', 10), /枚举失败/);
  } finally { delete require.cache[filename]; await rm(directory, { recursive: true, force: true }); }
});
