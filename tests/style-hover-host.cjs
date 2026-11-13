const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vscode = require('vscode');

/** 真实宿主验证样式悬浮的注册、代码渲染及未保存依赖更新。 */
exports.run = async function run() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'miniapp-style-hover-'));
  try {
    await fs.writeFile(path.join(directory, '_tokens.scss'), '/// 基础色\n$seed:#abcdef; $alias:$seed;\n$size:30rpx; $leading:46rpx;');
    await fs.writeFile(path.join(directory, '_mixins.scss'), '@import "tokens";\n/// [混入说明](command:bad) <b>注释</b>\n@mixin card($size:8px) { color:$alias; padding:$size; content:"```"; }');
    await fs.writeFile(path.join(directory, '_typography.scss'), '/// 标题样式\n@mixin heading { font-size:$size; line-height:$leading; }');
    await fs.writeFile(path.join(directory, '_bundle.scss'), '@import "tokens"; @import "typography";');
    await fs.writeFile(path.join(directory, 'index.scss'), '@import "mixins"; .item { background:$alias; @include card(12px); }');
    const source = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(directory, 'index.scss')));
    assert.equal(vscode.workspace.getConfiguration('scss', source.uri).get('hover.documentation'), false, '内置属性文档默认关闭，避免与变量说明混合');
    assert.equal(vscode.workspace.getConfiguration('less', source.uri).get('hover.documentation'), false);
    await vscode.extensions.getExtension('vscode.css-language-features')?.activate();
    /** 通过编辑器公共命令查询，保留所有内置扩展的正常悬浮。 */
    async function query(name, expected, document = source) {
      const offset = document.getText().lastIndexOf(name) + 1;
      const results = await vscode.commands.executeCommand('vscode.executeHoverProvider', document.uri, document.positionAt(offset));
      assert.ok(!results.some((item) => item.contents.some((content) => /Shorthand property|Widely available|Syntax:/.test(content.value ?? ''))), '内置属性说明不应混入变量悬浮');
      const result = results.find((item) => item.contents.some((content) => content.value?.includes(expected)));
      assert.ok(result, `未找到样式展开值 ${expected}`);
      for (const content of result.contents) { assert.equal(content.isTrusted, false); assert.equal(content.supportHtml, false); }
      assert.equal(document.getText(result.range), name);
      const text = result.contents.map((content) => content.value).join('\n');
      assert.ok(!text.includes('file://') && !text.includes(directory), '悬浮只显示注释和值，不显示声明路径');
      return text;
    }
    const variable = await query('$alias', '$alias: #abcdef;');
    assert.ok(variable.includes('基础色'));
    assert.ok(variable.trimStart().startsWith('基础色'), '变量名只在代码中出现，不再显示独立标题');
    const mixin = await query('card', 'padding:12px');
    assert.ok(mixin.includes('color:#abcdef'));
    assert.equal(mixin.match(/@mixin card/g)?.length, 1, '每次悬浮只展示一份最终样式');
    assert.ok(!/\$alias|\$size|原始声明|变量展开预览/.test(mixin), '悬浮不显示中间变量和分组标题');
    assert.ok(mixin.includes('\\[混入说明\\]'));
    assert.ok(mixin.includes('````scss'), '源码反引号不能结束外层围栏');
    const typography = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(directory, '_typography.scss')));
    await query('$leading', '$leading: 46rpx;', typography);
    const heading = await query('heading', 'line-height:46rpx;', typography);
    assert.ok(heading.includes('font-size:30rpx;'), '独立子文件的 mixin 正文也应恢复聚合入口环境');
    const tokens = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(directory, '_tokens.scss')));
    /** 检查 ⌘ 单击使用的完整链接范围，再执行原生 F12 导航命令。 */
    async function definitionAtLeading() {
      const position = typography.positionAt(typography.getText().lastIndexOf('$leading') + 4);
      const definitions = await vscode.commands.executeCommand('vscode.executeDefinitionProvider', typography.uri, position);
      const target = definitions.find((item) => (item.targetUri ?? item.uri).toString() === tokens.uri.toString());
      assert.ok(target, '独立子文件的变量必须提供跨文件定义链接');
      assert.equal(typography.getText(target.originSelectionRange), '$leading', '点击范围必须包含完整变量名');
      const range = target.targetSelectionRange ?? target.range;
      assert.equal(tokens.getText(range), '$leading', '目标范围必须落在实际变量声明');
      return { position, range };
    }
    const original = await definitionAtLeading();
    const editor = await vscode.window.showTextDocument(typography, { preview: false, preserveFocus: false });
    editor.selection = new vscode.Selection(original.position, original.position);
    await vscode.commands.executeCommand('editor.action.revealDefinition');
    assert.equal(vscode.window.activeTextEditor.document.uri.toString(), tokens.uri.toString(), 'F12 必须实际打开变量定义文件');
    assert.ok(vscode.window.activeTextEditor.selection.active.isEqual(original.range.start), 'F12 光标必须落在变量声明的名称开头');
    const insertLines = new vscode.WorkspaceEdit();
    insertLines.insert(tokens.uri, new vscode.Position(0, 0), '\n\n');
    assert.equal(await vscode.workspace.applyEdit(insertLines), true);
    assert.equal((await definitionAtLeading()).range.start.line, original.range.start.line + 2, '未保存草稿中的定义位置必须同步更新');
    const edit = new vscode.WorkspaceEdit();
    const start = tokens.getText().indexOf('#abcdef');
    edit.replace(tokens.uri, new vscode.Range(tokens.positionAt(start), tokens.positionAt(start + 7)), '#123456');
    assert.equal(await vscode.workspace.applyEdit(edit), true);
    assert.equal(tokens.isDirty, true);
    await query('$alias', '$alias: #123456;');
    const leadingAt = tokens.getText().indexOf('46rpx'), changeLeading = new vscode.WorkspaceEdit();
    changeLeading.replace(tokens.uri, new vscode.Range(tokens.positionAt(leadingAt), tokens.positionAt(leadingAt + 5)), '50rpx');
    assert.equal(await vscode.workspace.applyEdit(changeLeading), true);
    await query('$leading', '$leading: 50rpx;', typography);
    console.log('样式真实宿主验收通过：独立子文件的原生 F12 导航、完整定义链接、悬浮最终值及未保存依赖。');
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
};
