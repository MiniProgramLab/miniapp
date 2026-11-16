import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import * as modules from 'node:module';
import { compilerCacheDirectory, createCompilerCache } from '../src/adapters/worker/compiler-cache';

test('本地用户存储 URI 能启用缓存，虚拟协议和相对路径仍回退', () => {
  const fsPath = path.resolve('storage', 'bytecode');
  for (const scheme of ['file', 'vscode-userdata']) assert.equal(compilerCacheDirectory({ scheme, fsPath }), fsPath);
  assert.equal(compilerCacheDirectory({ scheme: 'memfs', fsPath }), undefined);
  assert.equal(compilerCacheDirectory({ scheme: 'file', fsPath: 'relative/cache' }), undefined);
});

test('字节码缓存按能力启用，不支持、禁用和目录失败都保留正常查询路径', () => {
  let attempts = 0, writes = 0;
  const runtime = { enableCompileCache(directory: string) { attempts++; return { directory }; }, flushCompileCache() { writes++; } };
  createCompilerCache(undefined, runtime)();
  assert.equal(attempts, 0);
  const flush = createCompilerCache('/cache', runtime); flush(); flush();
  assert.equal(attempts, 1); assert.equal(writes, 2);
  createCompilerCache('/cache', {})();
  createCompilerCache('/cache', { ...runtime, enableCompileCache: () => ({}) })();
  createCompilerCache('/cache', { ...runtime, enableCompileCache: () => { throw new Error('目录不可写'); } })();
  assert.equal(writes, 2);
});

test('字节码写出失败后停止写入，不向语义调用抛出异常', () => {
  let writes = 0;
  const flush = createCompilerCache('/cache', { enableCompileCache: (directory) => ({ directory }), flushCompileCache: () => { writes++; throw new Error('写入失败'); } });
  flush(); flush();
  assert.equal(writes, 1);
});

test('真实线程命中字节码缓存后，源码产物更新仍返回新结果', { skip: typeof modules.enableCompileCache !== 'function' }, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'miniapp-bytecode-'));
  const filename = path.join(directory, 'module.cjs'), cache = path.join(directory, 'storage', 'extension', 'bytecode');
  /** 每次创建独立线程，避免 require 内存缓存掩盖字节码失效。 */
  const load = async (): Promise<number> => {
    const worker = new Worker(`const {parentPort,workerData}=require('node:worker_threads');const modules=require('node:module');modules.enableCompileCache(workerData.cache);const value=require(workerData.filename);modules.flushCompileCache();parentPort.postMessage(value);`, { eval: true, workerData: { filename, cache } });
    try { return await new Promise((resolve, reject) => { worker.once('message', resolve); worker.once('error', reject); }); }
    finally { await worker.terminate(); }
  };
  try {
    await writeFile(filename, 'module.exports = 12;');
    assert.equal(await load(), 12); assert.equal(await load(), 12);
    assert.ok((await readdir(cache)).length);
    await writeFile(filename, 'module.exports = 34;');
    assert.equal(await load(), 34);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
