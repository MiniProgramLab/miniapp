const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const vscode = require('vscode');

/** 真实 Git 差异视图只操作临时仓库，不改动用户工程。 */
exports.run = async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'miniapp-history-'));
  const vue = (await vscode.languages.getLanguages()).includes('vue');
  const file = vscode.Uri.file(path.join(directory, vue ? 'Example.vue' : 'Example.ts'));
  const script = 'import { send, Mode, model } from "./dependency";\nimport "./augment";\nimport { Ambient } from "ambient-mode";\nconst oldResult = send(12);\nconst mode = Mode.Enabled;\nconst extra = model.extra;\nconst ambient = Ambient.Enabled;\nObject.assign({}, { old: 1 });\n[1].map(n => n + 1);\n';
  const before = vue ? '<template><div /></template>\n<script setup lang="ts">\n' + script + '</script>\n' : script;
  const after = before.replace('oldResult', 'newResult').replace('send(12)', 'send(true)');
  /** Git 命令仅针对临时目录，身份使用单次参数。 */
  const git = (...args) => execFileSync('/usr/bin/git', ['-C', directory, ...args], { encoding: 'utf8' });
  try {
    git('init', '-q');
    await fs.writeFile(file.fsPath, before);
    await fs.writeFile(path.join(directory, 'dependency.ts'), 'export interface Model { base: string }\nexport const model = {} as Model;\nexport function send(previous: number) { return previous; }\nexport enum Mode {\n/** 历史枚举注释 */\nEnabled = "old-value"\n}\n');
    await fs.writeFile(path.join(directory, 'augment.ts'), 'import "./dependency";\ndeclare module "./dependency" { interface Model {\n/** 历史扩展注释 */\nextra: number } }');
    await fs.writeFile(path.join(directory, '旧 声明%.d.ts'), 'declare module "ambient-mode" { export enum Ambient {\n/** 历史声明注释 */\nEnabled = "ambient-old" } }');
    git('add', '.'); git('-c', 'user.name=测试', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fix: 历史快照');
    await fs.writeFile(file.fsPath, after);
    await fs.writeFile(path.join(directory, 'dependency.ts'), 'export function send(current: boolean) { return current; }\nexport enum Mode {\n/** 当前枚举注释 */\nEnabled = "new-value"\n}\n');
    await fs.writeFile(path.join(directory, 'augment.ts'), 'import "./dependency";\ndeclare module "./dependency" { interface Model { extra: boolean } }');
    await fs.unlink(path.join(directory, '旧 声明%.d.ts'));
    await fs.writeFile(path.join(directory, '新声明.d.ts'), 'declare module "ambient-mode" { export enum Ambient { Enabled = "ambient-new" } }');
    vscode.workspace.updateWorkspaceFolders(vscode.workspace.workspaceFolders?.length ?? 0, 0, { uri: vscode.Uri.file(directory) });
    await vscode.workspace.getConfiguration('typescript.inlayHints', file).update('parameterNames.enabled', 'all', vscode.ConfigurationTarget.Global);
    const api = (await vscode.extensions.getExtension('vscode.git').activate()).getAPI(1);
    await vscode.commands.executeCommand('git.openRepository', directory);
    const deadline = Date.now() + 10_000;
    while (!api.getRepository(file) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(api.getRepository(file), '临时 Git 仓库未打开。');
    await vscode.extensions.getExtension('miniprogramlab.miniapp').activate();
    const original = file.with({ scheme: 'git', query: JSON.stringify({ path: file.fsPath, ref: 'HEAD' }) });
    const document = await vscode.workspace.openTextDocument(original);
    assert.equal(document.languageId, vue ? 'vue' : 'typescript');
    assert.equal(document.getText(), before);
    await vscode.commands.executeCommand('vscode.diff', original, file, '历史脚本提示验证');
    const range = new vscode.Range(document.positionAt(0), document.positionAt(before.length));
    const start = performance.now();
    const hints = await vscode.commands.executeCommand('vscode.executeInlayHintProvider', original, range);
    const coldMs = performance.now() - start;
    assert.ok(hints.some((hint) => hint.label === 'previous:' && document.offsetAt(hint.position) === before.indexOf('12')), JSON.stringify(hints));
    assert.ok(hints.some((hint) => hint.label === 'target:'));
    assert.ok(hints.some((hint) => hint.label === 'source:'));
    assert.ok(hints.some((hint) => hint.label === 'callbackfn:'));
    assert.ok(!hints.some((hint) => hint.label === 'current:'));
    // 关闭行内提示后，枚举悬浮与历史定义跳转仍然可用。
    await vscode.workspace.getConfiguration('typescript.inlayHints', file).update('parameterNames.enabled', 'none', vscode.ConfigurationTarget.Global);
    const position = document.positionAt(before.indexOf('Mode.Enabled') + 'Mode.'.length + 2);
    const hover = await vscode.commands.executeCommand('vscode.executeHoverProvider', original, position);
    const hoverText = hover.flatMap((item) => item.contents.map((content) => typeof content === 'string' ? content : content.value)).join('\n');
    assert.match(hoverText, /Mode.Enabled = "old-value"/);
    assert.match(hoverText, /历史枚举注释/);
    assert.doesNotMatch(hoverText, /new-value|当前枚举注释/);
    const definitions = await vscode.commands.executeCommand('vscode.executeDefinitionProvider', original, position);
    const located = definitions.find((item) => (item.targetUri ?? item.uri).scheme === 'git' && (item.targetUri ?? item.uri).path.endsWith('/dependency.ts'));
    assert.ok(located, JSON.stringify(definitions));
    const target = await vscode.workspace.openTextDocument(located.targetUri ?? located.uri);
    assert.equal(JSON.parse(target.uri.query).ref, api.getRepository(file).state.HEAD.commit);
    assert.equal(target.getText(located.targetSelectionRange ?? located.range), 'Enabled');
    assert.match(target.getText(), /old-value/);
    /** 完整入口导入保留类型扩展，声明枚举从对应版本发现已删除文件。 */
    const checkSemantic = async (resource, needle, expected, definitionFile) => {
      const point = document.positionAt(before.indexOf(needle) + needle.lastIndexOf('.') + 2);
      const result = await vscode.commands.executeCommand('vscode.executeHoverProvider', resource, point);
      assert.match(result.flatMap((item) => item.contents.map((content) => typeof content === 'string' ? content : content.value)).join('\n'), expected);
      const definitions = await vscode.commands.executeCommand('vscode.executeDefinitionProvider', resource, point);
      const definition = definitions.find((item) => (item.targetUri ?? item.uri).scheme === 'git' && (item.targetUri ?? item.uri).path.endsWith('/' + definitionFile));
      assert.ok(definition, JSON.stringify(definitions));
      const found = await vscode.workspace.openTextDocument(definition.targetUri ?? definition.uri);
      assert.equal(found.getText(definition.targetSelectionRange ?? definition.range), needle.slice(needle.lastIndexOf('.') + 1));
    };
    await checkSemantic(original, 'model.extra', /Model.extra: number/, 'augment.ts');
    await checkSemantic(original, 'Ambient.Enabled', /Ambient.Enabled = "ambient-old"/, '旧 声明%.d.ts');
    for (const ref of ['~', '']) {
      const indexed = file.with({ scheme: 'git', query: JSON.stringify({ path: file.fsPath, ref }) });
      const indexedHover = await vscode.commands.executeCommand('vscode.executeHoverProvider', indexed, position);
      assert.match(indexedHover.flatMap((item) => item.contents.map((content) => typeof content === 'string' ? content : content.value)).join('\n'), /old-value/);
      await checkSemantic(indexed, 'Ambient.Enabled', /ambient-old/, '旧 声明%.d.ts');
    }
    await vscode.window.showTextDocument(document, { preview: false, selection: new vscode.Range(position, position) });
    await vscode.commands.executeCommand('workbench.action.focusActiveEditorGroup');
    await vscode.commands.executeCommand('editor.action.revealDefinition');
    const navigationDeadline = Date.now() + 5000;
    const expectedRange = located.targetSelectionRange ?? located.range;
    /** 编辑器先切换文档，再异步应用定义位置，两个条件都必须满足。 */
    const reached = () => vscode.window.activeTextEditor?.document.uri.toString() === target.uri.toString()
      && expectedRange.contains(vscode.window.activeTextEditor.selection.active);
    while (!reached() && Date.now() < navigationDeadline) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(vscode.window.activeTextEditor?.document.uri.toString(), target.uri.toString(), '真实 F12 必须打开历史枚举声明。');
    assert.ok(reached(), '真实 F12 必须将光标定位到历史枚举成员。');
    await vscode.commands.executeCommand('vscode.diff', original, file, '历史脚本提示验证');
    await vscode.workspace.getConfiguration('typescript.inlayHints', file).update('parameterNames.enabled', 'all', vscode.ConfigurationTarget.Global);
    const times = [];
    for (let index = 0; index < 10; index++) {
      const start = performance.now();
      const current = await vscode.commands.executeCommand('vscode.executeInlayHintProvider', original, range);
      assert.deepEqual(current.map((hint) => hint.label), hints.map((hint) => hint.label));
      times.push(performance.now() - start);
    }
    // 暂存依赖更新后读取新暂存值，HEAD 的悬浮和目标仍固定在原提交。
    git('add', '-A');
    await api.getRepository(file).status();
    const indexed = file.with({ scheme: 'git', query: JSON.stringify({ path: file.fsPath, ref: '~' }) });
    const indexedHover = await vscode.commands.executeCommand('vscode.executeHoverProvider', indexed, position);
    assert.match(indexedHover.flatMap((item) => item.contents.map((content) => typeof content === 'string' ? content : content.value)).join('\n'), /new-value/);
    await checkSemantic(indexed, 'Ambient.Enabled', /ambient-new/, '新声明.d.ts');
    await checkSemantic(original, 'Ambient.Enabled', /ambient-old/, '旧 声明%.d.ts');
    const frozenHover = await vscode.commands.executeCommand('vscode.executeHoverProvider', original, position);
    assert.match(frozenHover.flatMap((item) => item.contents.map((content) => typeof content === 'string' ? content : content.value)).join('\n'), /old-value/);
    assert.equal(await fs.readFile(file.fsPath, 'utf8'), after);
    assert.equal(document.getText(), before);
    console.log('历史差异宿主验证通过 ' + JSON.stringify({ coldMs: +coldMs.toFixed(2), warmMedianMs: +times.sort((a, b) => a - b)[5].toFixed(2), hints: hints.map((hint) => hint.label) }));
  } finally {
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    const folder = vscode.workspace.workspaceFolders?.find((folder) => folder.uri.fsPath === directory);
    if (folder) vscode.workspace.updateWorkspaceFolders(folder.index, 1);
    await fs.rm(directory, { recursive: true, force: true });
  }
};
