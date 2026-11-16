import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';

test('准备编译器不读取工程，也不提前加载编辑和工作区扫描模块', () => {
  // 独立进程避免其它测试已加载模块干扰初始化边界。
  const output = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import {createRequire} from 'node:module';
    const require=createRequire(import.meta.url);
    const {prepareScriptCompiler,createScriptResolver}=require('./src/languages/typescript/index.ts');
    let reads=0;
    createScriptResolver({read:async()=>{reads++;return undefined;}});
    const before=Object.keys(require.cache).some(path=>path.endsWith('/typescript/lib/typescript.js'));
    await Promise.all([prepareScriptCompiler(),prepareScriptCompiler()]);
    console.log(JSON.stringify({before,reads,files:Object.keys(require.cache).filter(path=>path.includes('/languages/typescript/')).map(path=>path.split('/').pop())}));
  `], { cwd: new URL('..', import.meta.url), encoding: 'utf8' });
  const result = JSON.parse(output);
  assert.equal(result.before, false);
  assert.equal(result.reads, 0);
  assert.ok(result.files.includes('query.ts'));
  for (const file of ['rename.ts', 'refactor.ts', 'dataset.ts', 'routes.ts', 'instances.ts', 'wxs-checks.ts', 'config-edits.ts']) assert.ok(!result.files.includes(file), file);
});
