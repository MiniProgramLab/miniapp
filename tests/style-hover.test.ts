import assert from 'node:assert/strict';
import test from 'node:test';
import type { Definition, Hover, LanguageRequest, WorkspaceReader } from '../src/api';
import { createCssModule } from '../src/languages/css';
import { clearStylesheetCache } from '../src/languages/css/parser';
import type { CssOptions } from '../src/languages/css/types';

/** 使用通用虚拟工作区验证悬浮，竖线仅表示查询位置。 */
function fixture(files: Record<string, string>, entry = 'index.scss', discover = false, options: CssOptions = {}) {
  const root = 'memfs://styles/';
  const documents = new Map(Object.entries(files).map(([name, text]) => [root + name, text.replace('|', '')]));
  const source = files[entry]!;
  const request: LanguageRequest = { document: { uri: root + entry, languageId: entry.split('.').pop()!, version: 1, text: source.replace('|', '') }, offset: source.indexOf('|'), cancellation: { isCancellationRequested: false } };
  const reads: string[] = [];
  const directories: string[] = [];
  const reader: WorkspaceReader = { root: () => root, read: async (uri) => { reads.push(uri); const text = documents.get(uri); return text === undefined ? undefined : { text }; },
    ...(discover ? {
      async entries(uri: string) {
        directories.push(uri);
        const prefix = uri.replace(/\/$/, '') + '/', entries = new Map<string, { name: string; kind: 'file' | 'directory' }>();
        for (const name of documents.keys()) if (name.startsWith(prefix)) {
          const relative = name.slice(prefix.length), slash = relative.indexOf('/'), own = slash < 0 ? relative : relative.slice(0, slash);
          entries.set(own, { name: own, kind: slash < 0 ? 'file' : 'directory' });
        }
        return [...entries.values()];
      },
      async findFiles(_uri: string, pattern: string, limit: number, scope?: { root: string }) {
        const prefix = (scope?.root ?? root).replace(/\/$/, '') + '/';
        return [...documents.keys()].filter((uri) => uri.startsWith(prefix) && /\.(?:scss|less)$/.test(uri) && (pattern.startsWith('**/') || !uri.slice(prefix.length).includes('/'))).slice(0, limit);
      },
    } : {}),
  };
  const module = createCssModule(reader, () => options);
  const features = module.plugin.setup({ logger: { info() {}, error() {} }, subscriptions: { add: (value) => value } });
  /** 原生跳转和悬浮调用同一插件，允许从上一跳继续查询声明右侧。 */
  const definitions = (query = request): Promise<readonly Definition[]> => Promise.resolve(features.definition!.provide(query));
  return { documents, request, reads, directories, definitions, hover: () => Promise.resolve(features.hover!.provide(request)) };
}

/** 展开代码与说明分开断言，避免测试只检查原声明中的相同文本。 */
function expanded(hover: Hover | undefined): string {
  assert.ok(hover);
  return hover.code!.at(-1)!.value;
}

test('SCSS 多重别名只显示各层注释与最终值，不重复标题或声明路径', async () => {
  const graph = fixture({ 'index.scss': '/// 原色\n$seed: #123456;\n/** 语义色 */\n$semantic: $seed;\n// 卡片背景\n$surface: $semantic;\na { color: $sur|face; }' });
  const hover = await graph.hover();
  assert.equal(expanded(hover), '$surface: #123456;');
  for (const value of ['原色', '语义色', '卡片背景']) assert.ok(hover!.description.includes(value));
  assert.equal(hover!.title, '');
  assert.ok(!hover!.description.includes('memfs://'));
  assert.ok(!hover!.description.includes('$surface'));
  assert.equal(graph.request.document.text.slice(hover!.range.start, hover!.range.end), '$surface');
});

test('跨文件 import 和多层 forward 保留命名空间及公开前缀', async () => {
  const graph = fixture({ 'index.scss': '@use "theme" as ui; a { color: ui.$ui-sur|face; }', '_theme.scss': '@forward "semantic" as ui-* show $ui-surface;', '_semantic.scss': '@import "seed"; $surface: $alias;', '_seed.scss': '// 原始色值\n$seed:#abc; $alias:$seed;' });
  const hover = await graph.hover();
  assert.equal(expanded(hover), '$ui-surface: #abc;');
  assert.ok(!hover!.description.includes('_seed.scss'));
  assert.ok(hover!.description.includes('原始色值'));
  assert.equal(graph.reads.filter((uri) => uri.endsWith('/_seed.scss')).length, 1);
});

test('变量值遵循声明顺序，后续重新赋值不会改变已保存别名', async () => {
  assert.equal(expanded(await fixture({ 'index.scss': '$a: 1px; $b:$a; $a:2px; a { width:$b|; }' }).hover()), '$b: 1px;');
  assert.equal(expanded(await fixture({ 'index.scss': '$a: 1px; $a:$a; a { width:$a|; }' }).hover()), '$a: 1px;');
});

test('声明自身的悬浮支持多行值、末尾注释和嵌套分隔符', async () => {
  const hover = await fixture({ 'index.scss': '$base: 4px;\n$shad|ow: 0 $base rgba(0,0,0,.2),\n  0 0 $base red; // 阴影' }).hover();
  assert.equal(expanded(hover), '$shadow: 0 4px rgba(0,0,0,.2),\n  0 0 4px red;');
  assert.ok(hover!.description.includes('阴影'));
});

test('mixin 只显示注释和一份最终样式，不显示原声明及中间变量', async () => {
  const graph = fixture({ 'index.scss': '@import "tokens";\n/// 居中容器\n@mixin center { color:$alias; display:flex; }\na { @include cen|ter; }', '_tokens.scss': '$base: #fff; $alias:$base;' });
  const hover = await graph.hover();
  assert.ok(hover!.description.includes('居中容器'));
  assert.equal(hover!.code!.length, 1);
  assert.equal(hover!.code![0]!.caption, undefined);
  assert.ok(!hover!.code![0]!.value.includes('$alias'));
  assert.equal(expanded(hover), '@mixin center { color:#fff; display:flex; }');
});

test('mixin 实参、关键字、先前参数默认值和局部遮蔽正确展开', async () => {
  const hover = await fixture({ 'index.scss': '$unit:4px; $tone:red; @mixin box($size:$unit, $gap:$size, $color:$tone) { $local:$gap; width:$size; gap:$local; color:$color; .child { $size:2px; height:$size; } } a { $tone:blue; @include bo|x(8px, $color:green); }' }).hover();
  const result = expanded(hover);
  for (const text of ['width:8px', 'gap:8px', 'color:green', 'height:2px']) assert.ok(result.includes(text), result);
  assert.ok(!result.includes('$'), '最终样式不显示参数默认值或局部变量声明');
});

test('多行变量声明省略后仍按原作用域求值，普通 CSS 声明完整保留', async () => {
  const hover = await fixture({ 'index.scss': '$base:4px;\n@mixin box($gap:$base) {\n  $size:$gap;\n  width:$size;\n  $padding: 0\n    $size;\n  padding:$padding;\n  .child {\n    $size:2px;\n    height:$size;\n  }\n}\na { @include bo|x; }' }).hover();
  assert.equal(expanded(hover), '@mixin box {\n  width:4px;\n  padding:0\n    4px;\n  .child {\n    height:2px;\n  }\n}');
});

test('Less mixin 最终样式保留名称前缀并展开默认参数', async () => {
  const hover = await fixture({ 'index.less': '@base:4px; .box(@size:@base) { @gap:@size; padding:@gap; } .x { .bo|x(); }' }, 'index.less').hover();
  assert.ok(expanded(hover).startsWith('.box {'));
  assert.ok(expanded(hover).includes('padding:4px'));
  assert.ok(!expanded(hover).includes('@'));
});

test('导入 mixin 使用定义模块的全局变量，不能借用调用者同名局部变量', async () => {
  const hover = await fixture({ 'index.scss': '@use "theme"; a { $tone: blue; @include theme.bo|x; }', '_theme.scss': '@mixin box($color:$tone) { color:$color; border-color:$tone; } $tone:red;' }).hover();
  const result = expanded(hover);
  assert.ok(result.includes('color:red'));
  assert.ok(result.includes('border-color:red'));
  assert.ok(!result.includes('blue'));
});

test('同模块 mixin 使用调用时的全局值，别名初始化仍遵循命令式语义', async () => {
  const hover = await fixture({ 'index.scss': '$tone:red; $alias:$tone; @mixin box { color:$tone; background:$alias; } $tone:blue; a { @include bo|x; }' }).hover();
  assert.ok(expanded(hover).includes('color:blue'));
  assert.ok(expanded(hover).includes('background:red'));
});

test('use with 及转发前缀配置能覆盖 !default 并继续展开引用', async () => {
  for (const [statement, module] of [['@use "tokens" as t with ($tone: #456);', ''], ['@use "theme" as t with ($ui-tone: #456);', '@forward "tokens" as ui-*;']] as const) {
    const name = module ? 'ui-tone' : 'tone';
    const hover = await fixture({ 'index.scss': `${statement} a { color:t.$${name}|; }`, '_theme.scss': module, '_tokens.scss': '$tone: #123 !default;' }).hover();
    assert.equal(expanded(hover), `$${name}: #456;`);
  }
  const hover = await fixture({ 'index.scss': '@use "tokens" as t with ($tone: #456); a { color:t.$ali|as; }', '_tokens.scss': '$tone:#123 !default; $alias:$tone;' }).hover();
  assert.equal(expanded(hover), '$alias: #456;');
});

test('!default 尊重之前已有的值，null 允许默认值生效', async () => {
  assert.equal(expanded(await fixture({ 'index.scss': '$tone:red; $tone:blue !default; a { color:$to|ne; }' }).hover()), '$tone: red;');
  assert.equal(expanded(await fixture({ 'index.scss': '$tone:null; $tone:blue !default; a { color:$to|ne; }' }).hover()), '$tone: blue;');
});

test('传统 import 中的变量可追溯到导入者之前的声明', async () => {
  const hover = await fixture({ 'index.scss': '$base:6px; @import "theme"; a { width:$ali|as; }', '_theme.scss': '$alias:$base;' }).hover();
  assert.equal(expanded(hover), '$alias: 6px;');
});

test('传统 import 的 mixin 能看到调用之前才导入或覆盖的全局值', async () => {
  const hover = await fixture({ 'index.scss': '@import "mixins"; @import "tokens"; $tone:blue; a { $tone:green; @include bo|x; }', '_mixins.scss': '$tone:red; @mixin box { color:$tone; gap:$gap; }', '_tokens.scss': '$gap:8px;' }).hover();
  assert.ok(expanded(hover).includes('color:blue'));
  assert.ok(expanded(hover).includes('gap:8px'));
  assert.ok(!expanded(hover).includes('green'));
});

test('独立打开样式子文件时从真实聚合入口恢复全局变量', async () => {
  const graph = fixture({ 'shared/typography.scss': '@mixin heading { line-height:$lea|ding; }', 'shared/entry.scss': '@import "palette"; @import "typography";', 'shared/_palette.scss': '// 标题行高\n$leading:46rpx;', 'unrelated.scss': '$leading:999px;' }, 'shared/typography.scss', true);
  const hover = await graph.hover();
  assert.equal(expanded(hover), '$leading: 46rpx;');
  assert.ok(hover!.description.includes('标题行高'));
  assert.deepEqual(graph.directories, ['memfs://styles/shared']);
  assert.ok(!hover!.description.includes('shared/entry.scss'));
});

test('在连字符变量中间查询定义时保留整个名称并定位实际声明', async () => {
  const graph = fixture({ 'styles/_part.scss': '@mixin text { line-height:$line-he|ight; }', 'styles/all.scss': '@import "scale"; @import "part";', 'styles/_scale.scss': '// 行高\n$line-height:46rpx;' }, 'styles/_part.scss', true);
  const locations = await graph.definitions();
  assert.equal(locations.length, 1);
  const target = locations[0]!;
  assert.equal(target.uri, 'memfs://styles/styles/_scale.scss');
  assert.equal(graph.documents.get(target.uri)!.slice(target.range.start, target.range.end), '$line-height');
  assert.equal(graph.request.document.text.slice(target.originRange.start, target.originRange.end), '$line-height');
  assert.equal(expanded(await graph.hover()), '$line-height: 46rpx;');
});

test('定义跳转保留不同导入上下文的所有声明，不任意挑选入口', async () => {
  const graph = fixture({ 'part.scss': '@mixin text { height:$si|ze; }', 'compact.scss': '$size:12px; @import "part";', 'large.scss': '$size:24px; @import "part";' }, 'part.scss', true);
  const definitions = await graph.definitions();
  assert.deepEqual(new Set(definitions.map((item) => item.uri)), new Set(['memfs://styles/compact.scss', 'memfs://styles/large.scss']));
  for (const item of definitions) assert.equal(graph.documents.get(item.uri)!.slice(item.range.start, item.range.end), '$size');
});

test('独立子文件的定义目标随草稿位置变化，别名右侧仍可继续跳转', async () => {
  const graph = fixture({ 'part.scss': '@mixin text { height:$he|ight; }', 'all.scss': '@import "scale"; @import "part";', '_scale.scss': '$base:46rpx; $height:$base;' }, 'part.scss', true);
  const first = (await graph.definitions())[0]!;
  const text = '\n\n' + graph.documents.get(first.uri)!;
  graph.documents.set(first.uri, text);
  const changed = (await graph.definitions())[0]!;
  assert.equal(changed.range.start, first.range.start + 2);
  assert.equal(text.slice(changed.range.start, changed.range.end), '$height');
  const followed = await graph.definitions({ ...graph.request, document: { uri: first.uri, text, version: 2, languageId: 'scss' }, offset: text.lastIndexOf('$base') + 2 });
  assert.equal(followed.length, 1);
  assert.equal(text.slice(followed[0]!.range.start, followed[0]!.range.end), '$base');
});

test('定义跳转遵守模块隔离并支持正文后声明的全局变量', async () => {
  const isolated = fixture({ 'part.scss': '@mixin text { height:$si|ze; }', 'entry.scss': '$size:12px; @use "part";' }, 'part.scss', true);
  assert.deepEqual(await isolated.definitions(), []);
  const deferred = fixture({ 'index.scss': '@mixin text { height:$si|ze; } $size:12px;' });
  const definition = (await deferred.definitions())[0]!;
  assert.equal(definition.range.start, deferred.request.document.text.lastIndexOf('$size'));
  assert.equal(deferred.directories.length, 0);
});

test('独立 mixin 声明悬浮的多个变量共用导入上下文查找', async () => {
  const graph = fixture({ 'shared/type.scss': '@mixin hea|ding { font-size:$size; line-height:$leading; }', 'shared/all.scss': '@import "values"; @import "type";', 'shared/_values.scss': '$size:30rpx; $leading:46rpx;' }, 'shared/type.scss', true);
  const hover = await graph.hover();
  assert.equal(expanded(hover), '@mixin heading { font-size:30rpx; line-height:46rpx; }');
  assert.equal(graph.directories.length, 1);
});

test('直接可见的局部变量不触发反向发现，也不借用其它文件的同名值', async () => {
  const graph = fixture({ 'shared/type.scss': '@mixin heading { $size:12px; width:$si|ze; }', 'shared/all.scss': '$size:999px; @import "type";' }, 'shared/type.scss', true);
  assert.equal(expanded(await graph.hover()), '$size: 12px;');
  assert.equal(graph.directories.length, 0);
});

test('没有真实导入关系时不猜测相邻变量，use 和 forward 不泄露调用者作用域', async () => {
  for (const directive of ['', '@use "type";', '@forward "type";']) {
    const graph = fixture({ 'type.scss': '@mixin heading { width:$si|ze; }', 'values.scss': '$size:999px;', 'entry.scss': `$size:12px; ${directive}` }, 'type.scss', true);
    assert.equal(await graph.hover(), undefined);
  }
});

test('不同传统导入上下文的值分别展示，不任意取一个作为最终值', async () => {
  const graph = fixture({ 'type.scss': '@mixin heading { width:$si|ze; }', 'small.scss': '$size:12px; @import "type";', 'large.scss': '$size:24px; @import "type";' }, 'type.scss', true);
  const hover = await graph.hover();
  assert.deepEqual(new Set(hover!.code!.map((item) => item.value)), new Set(['$size: 12px;', '$size: 24px;']));
  assert.ok(hover!.description.includes('多个导入上下文'));
});

test('反向上下文区分立即初始化与延迟执行的 mixin 全局变量', async () => {
  const files = { 'type.scss': '$alias:$size; @mixin heading { width:$alias; height:$size; }', 'entry.scss': '$size:10px; @import "type"; $size:20px;' };
  const graph = fixture({ ...files, 'type.scss': files['type.scss'].replace('heading', 'hea|ding') }, 'type.scss', true);
  const hover = await graph.hover();
  assert.ok(expanded(hover).includes('width:10px'));
  assert.ok(expanded(hover).includes('height:20px'));
});

test('聚合入口及变量草稿变化后不复用旧导入上下文结果', async () => {
  const graph = fixture({ 'type.scss': '@mixin heading { width:$si|ze; }', 'entry.scss': '@import "values"; @import "type";', '_values.scss': '$size:12px;' }, 'type.scss', true);
  assert.equal(expanded(await graph.hover()), '$size: 12px;');
  graph.documents.set('memfs://styles/_values.scss', '$size:24px;');
  assert.equal(expanded(await graph.hover()), '$size: 24px;');
  graph.documents.set('memfs://styles/entry.scss', '@use "values"; @use "type";');
  assert.equal(await graph.hover(), undefined);
});

test('聚合入口在其它目录时使用受限工作区发现，循环导入及时停止', async () => {
  const graph = fixture({ 'shared/type.scss': '@mixin heading { width:$si|ze; }', 'pages/entry.scss': '$size:12px; @import "../shared/type";' }, 'shared/type.scss', true);
  assert.equal(expanded(await graph.hover()), '$size: 12px;');
  const cycle = fixture({ 'type.scss': '@mixin heading { width:$si|ze; }', 'a.scss': '@import "b"; @import "type";', 'b.scss': '@import "a";' }, 'type.scss', true);
  assert.equal(await cycle.hover(), undefined);
  assert.ok(cycle.reads.length < 60);
});

test('导入上下文达到预算时明确标记部分候选，不能宣称结果完整', async () => {
  const graph = fixture({ 'type.scss': '@mixin heading { width:$si|ze; }', 'entry.scss': '$size:12px; @import "type";', 'other.scss': '$size:24px; @import "type";' }, 'type.scss', true, { maxFiles: 1 });
  const hover = await graph.hover();
  assert.ok(hover === undefined || hover.description.includes('预算'));
  assert.ok(graph.reads.length < 15);
});

test('不同样式方言不共享导入作用域，取消后不再枚举文件', async () => {
  const graph = fixture({ 'type.scss': '@mixin heading { width:$si|ze; }', 'entry.less': '@size:12px; @import "type.scss";' }, 'type.scss', true);
  assert.equal(await graph.hover(), undefined);
  assert.ok(!graph.reads.some((uri) => uri.endsWith('.less')));
  const cancelled = fixture({ 'type.scss': '@mixin heading { width:$si|ze; }' }, 'type.scss', true);
  (cancelled.request.cancellation as { isCancellationRequested: boolean }).isCancellationRequested = true;
  assert.equal(await cancelled.hover(), undefined);
  assert.equal(cancelled.directories.length, 0);
});

test('聚合入口中的条件写入不能被误认为子文件的确定值', async () => {
  const hover = await fixture({ 'type.scss': '@mixin heading { width:$si|ze; }', 'entry.scss': '$size:12px; @if $unknown { $size:24px; } @import "type";' }, 'type.scss', true).hover();
  assert.ok(!expanded(hover).includes(': 12px;'));
  assert.ok(!expanded(hover).includes(': 24px;'));
  assert.ok(hover!.description.includes('保留原表达式'));
});

test('普通字符串和注释保持原文，简单插值可以展开', async () => {
  const hover = await fixture({ 'index.scss': '$x:4px; @mixin box { content:"$x"; width:#{$x}; // $x\n height:$x; } a { @include bo|x; }' }).hover();
  const result = expanded(hover);
  assert.ok(result.includes('content:"$x"'));
  assert.ok(result.includes('width:4px'));
  assert.ok(result.includes('// $x'));
  assert.ok(result.includes('height:4px'));
});

test('缺失变量、无实参的必需参数和条件分支保留原式', async () => {
  const hover = await fixture({ 'index.scss': '@mixin box($size) { width:$size; color:$missing; @if $unknown { $tone:red; color:$tone; } } a { @include bo|x; }' }).hover();
  assert.ok(expanded(hover).includes('width:$size'));
  assert.ok(expanded(hover).includes('color:$missing'));
  assert.ok(expanded(hover).includes('color:$tone'));
  assert.ok(hover!.description.includes('保留原表达式'));
});

test('Less 递归变量存在环时停止，并保留原值说明', async () => {
  const hover = await fixture({ 'index.less': '@a:@b; @b:@a; .x { color:@a|; }' }, 'index.less').hover();
  assert.ok(hover!.description.includes('循环引用'));
  assert.ok(expanded(hover).includes('@'));
});

test('未知条件下对外层变量的赋值不会误显示旧常量或分支常量', async () => {
  for (const flag of ['', ' !global']) {
    const hover = await fixture({ 'index.scss': `$tone:red; @if $unknown { $tone:blue${flag}; } a {color:$to|ne;}` }).hover();
    assert.ok(!expanded(hover).includes(': red;'));
    assert.ok(!expanded(hover).includes(': blue;'));
    assert.ok(hover!.description.includes('保留原表达式'));
  }
});

test('SCSS 下划线标识符等价，私有和隐藏成员不产生伪悬浮', async () => {
  assert.equal(expanded(await fixture({ 'index.scss': '$base_size:8px; $alias:$base-size; a { width:$ali|as; }' }).hover()), '$alias: 8px;');
  assert.equal(await fixture({ 'index.scss': '@use "tokens"; a { color:tokens.$_to|ne; }', '_tokens.scss': '$_tone:red;' }).hover(), undefined);
  assert.equal(await fixture({ 'index.scss': '@use "theme"; a { color:theme.$to|ne; }', '_theme.scss': '@forward "tokens" hide $tone;', '_tokens.scss': '$tone:red;' }).hover(), undefined);
});

test('注释不跨空行和其它声明错误附着，源码始终保留为纯数据', async () => {
  const hover = await fixture({ 'index.scss': '// 不属于此变量\n\n$a:1;\n/// [链接](command:bad) <b>注释</b> ```\n$b:$a; a { width:$b|; }' }).hover();
  assert.ok(!hover!.description.includes('不属于此变量'));
  assert.ok(hover!.description.includes('[链接](command:bad) <b>注释</b> ```'));
});

test('依赖编辑后立即重新求值，不复用过期的展开结果', async () => {
  const graph = fixture({ 'index.scss': '@import "tokens"; a { color:$ali|as; }', '_tokens.scss': '$base:red; $alias:$base;' });
  assert.equal(expanded(await graph.hover()), '$alias: red;');
  graph.documents.set('memfs://styles/_tokens.scss', '$base:blue; $alias:$base;');
  assert.equal(expanded(await graph.hover()), '$alias: blue;');
});

test('普通 CSS 属性及注释内不注册额外悬浮，取消不返回部分结果', async () => {
  assert.equal(await fixture({ 'index.css': 'a { col|or:red; }' }, 'index.css').hover(), undefined);
  assert.equal(await fixture({ 'index.scss': '$x:red; // $x|\na {color:$x}' }).hover(), undefined);
  const graph = fixture({ 'index.scss': '$x:red; a {color:$x|;}' });
  (graph.request.cancellation as { isCancellationRequested: boolean }).isCancellationRequested = true;
  assert.equal(await graph.hover(), undefined);
  assert.equal(graph.reads.length, 0);
});

test('深层别名受预算限制，返回可检查的部分表达式', async () => {
  const text = '$a0:1px;' + Array.from({ length: 70 }, (_, at) => `$a${at + 1}:$a${at};`).join('') + 'a {width:$a70|;}';
  const hover = await fixture({ 'index.scss': text }).hover();
  assert.ok(hover!.description.includes('预算'));
});

test('重复别名复用仍保留求值预算，不绕过大量声明的展开上限', async () => {
  const properties = Array.from({ length: 100 }, (_, at) => `prop-${at}:$tone;`).join('\n');
  const hover = await fixture({ 'index.scss': `$seed:4px; $alias:$seed; $tone:$alias; @mixin box {${properties}} a {@include bo|x;}` }).hover();
  const value = expanded(hover);
  assert.ok(value.includes('prop-0:4px;'));
  assert.ok(hover!.description.includes('预算'));
  assert.ok(value.includes('$tone'), '超出原始预算的部分仍保留表达式');
});

test('重复引用不串模块配置和参数默认值，也不重复显示中间声明', async () => {
  const hover = await fixture({ 'index.scss': '@use "theme" as ui with ($base:6px); a {@include ui.bo|x(9px);}',
    '_theme.scss': '$base:3px !default; $tone:$base; @mixin box($first:$tone,$second:$first) {width:$first; height:$second; gap:$tone; padding:$tone;}' }).hover();
  const value = expanded(hover);
  for (const declaration of ['width:9px;', 'height:9px;', 'gap:6px;', 'padding:6px;']) assert.ok(value.includes(declaration));
  assert.ok(!value.includes('$'));
});

test('冷缓存与热缓存查询都保持相同结果并报告实际耗时', async (context) => {
  const files: Record<string, string> = { 'index.scss': '@use "module0" as ui; a { @include ui.bo|x; }' };
  for (let at = 0; at < 11; at++) files[`_module${at}.scss`] = at < 10 ? `@forward "module${at + 1}";` : '$base:4px; $gap:$base; /// 布局\n@mixin box($size:$gap) { width:$size; padding:$gap; }';
  const graph = fixture(files);
  clearStylesheetCache();
  const coldStart = performance.now(), first = await graph.hover(), cold = performance.now() - coldStart;
  assert.ok(expanded(first).includes('padding:4px'));
  const timings: number[] = [];
  for (let at = 0; at < 25; at++) { const start = performance.now(); assert.equal(expanded(await graph.hover()), expanded(first)); timings.push(performance.now() - start); }
  timings.sort((a, b) => a - b);
  context.diagnostic(`11 层通用模块：冷查询 ${cold.toFixed(3)} ms，热查询中位 ${timings[12]!.toFixed(3)} ms。`);
});
