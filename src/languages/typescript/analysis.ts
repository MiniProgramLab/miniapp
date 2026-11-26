import ts from 'typescript';
import type { CodeAction, Diagnostic, ExpressionInfo, LanguageRequest, SemanticType, TemplateExpression, TemplateScope, TextEdit, TextRange } from '../../api';
import { ScriptProject } from './project';
import type { queryContext } from './query';
import { evaluate, parse } from './template-values';
import type { Value, Values } from './values';
import { semanticType } from './semantic-types';
import { componentFunctions } from './events';

/** 模板字面量只投影静态类型，不将其虚拟语法树交给脚本检查器。 */
export function valueType(values: Values, items: readonly Value[], depth = 0): SemanticType {
  if (depth > 5 || !items.length) return { kind: 'unknown', display: 'unknown' };
  const types = items.flatMap((item) => values.resolve(item)).map((item): SemanticType => {
    if (!item.template && !item.members && !item.items) return semanticType(values.checker, item.runtimeType ?? item.type ?? values.checker.getTypeAtLocation(item.node), item.node);
    const node = item.node;
    if (ts.isStringLiteralLike(node)) return { kind: 'string', display: 'string', literal: node.text };
    if (ts.isNumericLiteral(node)) return { kind: 'number', display: 'number', literal: Number(node.text) };
    if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword) return { kind: 'boolean', display: 'boolean', literal: node.kind === ts.SyntaxKind.TrueKeyword };
    if (node.kind === ts.SyntaxKind.NullKeyword) return { kind: 'null', display: 'null' };
    if (item.items) return { kind: 'array', display: 'array', element: valueType(values, item.items, depth + 1) };
    const properties = Object.fromEntries([...(item.members ?? [])].slice(0, 100).map(([name, members]) => [name, valueType(values, members, depth + 1)]));
    return { kind: 'object', display: `{ ${Object.entries(properties).map(([name, type]) => `${name}: ${type.display}`).join('; ')} }`, properties };
  });
  const unique = [...new Map(types.map((type) => [type.display, type])).values()];
  return unique.length === 1 ? unique[0]! : { kind: 'unknown', display: unique.map((type) => type.display).join(' | ') || 'unknown', ...(unique.length ? { alternatives: unique } : {}) };
}

/** 编辑距离只在已知作用域中比较，用于提示少量可确认的拼写候选。 */
function distance(left: string, right: string): number {
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let row = 1; row <= left.length; row++) {
    const next = [row];
    for (let column = 1; column <= right.length; column++) next.push(Math.min(next[column - 1]! + 1, previous[column]! + 1, previous[column - 1]! + (left[row - 1] === right[column - 1] ? 0 : 1)));
    previous = next;
  }
  return previous[right.length]!;
}

/** 在当前文件的真实注册对象中插入方法，保留已有字段、注释及换行格式。 */
function createHandler(project: ScriptProject, context: NonNullable<Awaited<ReturnType<typeof queryContext>>>, name: string, range: TextRange): CodeAction | undefined {
  const { values, program } = context;
  for (const registered of context.registrations) for (const resolved of values.resolve(registered)) {
    if (!ts.isObjectLiteralExpression(resolved.node) || resolved.node.getSourceFile() !== program.entry) continue;
    const fields = values.fields(resolved);
    const adapter = ts.isCallExpression(registered.node) ? values.adapter(registered.node) : undefined;
    const methodPath = adapter?.methods ?? 'methods';
    const page = ts.isCallExpression(registered.node) && values.callName(registered.node) === 'Page' || methodPath === '.';
    const existing = fields.get('methods')?.flatMap((item) => values.resolve(item)).find((item) => ts.isObjectLiteralExpression(item.node));
    if (!page && fields.get('methods')?.length && !existing || !existing && methodPath.includes('.') && methodPath !== '.') continue;
    const object = (page ? resolved.node : existing?.node ?? resolved.node) as ts.ObjectLiteralExpression;
    const source = object.getSourceFile();
    const text = source.text;
    const close = object.end - 1;
    const line = text.lastIndexOf('\n', close - 1) + 1;
    const ownLine = /^[\t ]*$/.test(text.slice(line, close));
    const indent = ownLine ? text.slice(line, close) : text.slice(text.lastIndexOf('\n', object.getStart(source)) + 1, object.getStart(source)).match(/^[\t ]*/)?.[0] ?? '';
    const newline = text.includes('\r\n') ? '\r\n' : '\n';
    const js = /\.[cm]?jsx?$/i.test(source.fileName);
    const parameter = js ? '_event' : '_event: unknown';
    const inner = indent + (!page && !existing ? '    ' : '  ');
    const method = [`${inner}/** 处理模板绑定的事件。 */`, `${inner}${name}(${parameter}) {`, `${inner}  // 在此处理事件。`, `${inner}},`].join(newline);
    const content = !page && !existing ? `${indent}  ${JSON.stringify(methodPath)}: {${newline}${method}${newline}${indent}  },` : method;
    const version = project.documents.get(source.fileName)?.version;
    /** 所有插入都带完整快照，避免磁盘内容变化后仍沿用旧坐标。 */
    const edit = (start: number, newText: string): TextEdit => ({ uri: source.fileName, range: { start, end: start }, newText, oldText: '', expectedText: text, ...(version === undefined ? {} : { version }) });
    const position = ownLine ? line : close;
    let insertion = (ownLine ? '' : newline) + content + newline + (ownLine ? '' : indent);
    const edits: TextEdit[] = [];
    const last = object.properties.at(-1);
    if (last && !object.properties.hasTrailingComma) {
      if (last.end === position) insertion = ',' + insertion;
      else edits.push(edit(last.end, ','));
    }
    edits.push(edit(position, insertion));
    return { title: `创建事件处理方法 ${name}`, kind: 'quickfix', range, edits };
  }
  return undefined;
}

/** 注册集合属于同一入口和 Program，脚本或适配配置改变后会更换。 */
const pageUpdates = new WeakMap<readonly Value[], { openScope: boolean; updated: ReadonlySet<string>; steps: number }>();

/** 收集页面和 Behavior 中可见的静态更新字段及动态写入。 */
function pageUpdateSummary(project: ScriptProject, values: Values, registrations: readonly Value[]) {
  const cached = pageUpdates.get(registrations);
  if (cached && values.reuseSteps(cached.steps)) return cached;
  const before = values.resolutionSteps;
  let openScope = false;
  const updated = new Set<string>();
  for (const registered of registrations) {
    const functions = new Set(componentFunctions(values, registered));
    for (const resolved of values.resolve(registered)) {
      const fields = values.fields(resolved);
      for (const list of fields.get('behaviors') ?? []) for (const inherited of values.elements(list)) {
        if (!values.resolve(inherited).some((value) => ts.isObjectLiteralExpression(value.node) || values.fields(value).size)) openScope = true;
      }
    }
    /** 普通嵌套函数的 this 不属于页面，箭头回调沿用所在方法的上下文。 */
    const updates = (node: ts.Node, scope = false): void => {
      if (ts.isFunctionLike(node)) {
        if (functions.has(node)) scope = true;
        else if (!ts.isArrowFunction(node) || !scope) return;
      }
      if (scope && ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.expression.kind === ts.SyntaxKind.ThisKeyword && node.expression.name.text === 'setData') {
        const data = node.arguments[0];
        if (!data || !ts.isObjectLiteralExpression(data)) openScope = true;
        else for (const property of data.properties) {
          const name = 'name' in property ? values.name(property.name) : undefined;
          if (!name) openScope = true;
          else updated.add(name.split(/[.\[]/)[0]!);
        }
      }
      ts.forEachChild(node, (child) => updates(child, scope));
    };
    for (const callback of functions) updates(callback);
  }
  const summary = { openScope, updated, steps: values.resolutionSteps - before };
  if (!values.exhausted && !project.cancelled && !project.exhausted) pageUpdates.set(registrations, summary);
  return summary;
}

/** 批量诊断沿用单点分析规则，按需计算修复和表达式类型。 */
export function analyzeTemplate(project: ScriptProject, request: LanguageRequest, expression: TemplateExpression, scopes: readonly TemplateScope[] | undefined, context: Awaited<ReturnType<typeof queryContext>>, diagnosticsOnly: boolean, includeType = !diagnosticsOnly, reuseClean = false): ExpressionInfo | undefined {
  if (!context || !context.registrations.length || context.values.exhausted || project.exhausted || project.cancelled) return undefined;
  const { values, roots } = context;
  const key = reuseClean && !scopes && !expression.contexts && !expression.bindings.length && expression.text.length <= 512
    && (expression.event || !expression.modules?.length || !expression.text.includes('('))
    ? JSON.stringify([expression.text, !!expression.event, !!expression.objectLiteral, expression.event ? [] : expression.modules?.map((module) => module.name) ?? []]) : undefined;
  const clean = key && key.length <= 1024 ? cleanExpressions(context.program.program) : undefined;
  const reused = key && clean?.get(key);
  if (typeof reused === 'number' && values.reuseSteps(reused)) return { type: { kind: 'unknown', display: 'unknown' }, diagnostics: [], actions: [] };
  const before = values.resolutionSteps;
  let updates: ReturnType<typeof pageUpdateSummary> | undefined;
  const prefix = expression.objectLiteral ? 2 : 1;
  const source = parse(expression.objectLiteral ? `{${expression.text}}` : expression.text);
  if ((source as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics?.length) return undefined;
  const diagnostics: Diagnostic[] = [];
  const actions: CodeAction[] = [];
  /** 一个错误只比较对应作用域的名称，不按全文猜测相似字符串。 */
  const missing = (node: ts.Identifier, names: () => readonly string[], member = false): void => {
    const range = { start: expression.range.start + node.getStart(source) - prefix, end: expression.range.start + node.end - prefix };
    const message = member ? `当前对象未声明成员 ${node.text}。` : expression.event ? `当前页面未声明事件处理方法 ${node.text}。` : `当前模板作用域未声明 ${node.text}。`;
    diagnostics.push({ range, message, severity: 'warning', code: member ? 'unknown-member' : expression.event ? 'unknown-handler' : 'unknown-variable' });
    if (diagnosticsOnly) return;
    const candidates = names().map((name) => ({ name, distance: distance(node.text, name) })).filter((item) => item.distance <= Math.min(2, Math.floor(node.text.length / 2))).sort((left, right) => left.distance - right.distance).slice(0, 3);
    for (const candidate of candidates) actions.push({ title: `改为 ${candidate.name}`, kind: 'quickfix', range, edits: [{ uri: request.document.uri, range, oldText: node.text, newText: candidate.name, version: request.document.version }] });
    if (expression.event && !member && /^[$\p{ID_Start}_][$\p{ID_Continue}]*$/u.test(expression.text.trim())) {
      const action = createHandler(project, context, node.text, range);
      if (action) actions.push(action);
    }
  };
  /** 成员只在所有已知分支均不存在时报告；对象键与普通字符串没有变量语义。 */
  const visit = (node: ts.Node): void => {
    if (project.cancelled) return;
    if (ts.isPropertyAccessExpression(node)) {
      visit(node.expression);
      if (!ts.isIdentifier(node.name)) return;
      const parents = evaluate(node.expression, roots, values);
      // 成员存在性只读取名称，避免为每条诊断展开对象全部字段的类型与声明。
      const names = new Set([node.name.text]);
      const found = parents.some((item) => values.fields(item, new Set(), names, false).has(node.name.text));
      // 已有候选声明就不会报告缺失。仅在全部分支缺少该字段时检查开放类型和索引签名。
      if (found || !parents.length) return;
      const known = parents.every((item) => {
        if (item.members) return true;
        const resolved = values.resolve(item);
        return resolved.length && resolved.every((value) => {
          const type = value.runtimeType ?? value.type ?? values.checker.getTypeAtLocation(value.node);
          return !(type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.TypeParameter)) && !values.checker.getIndexTypeOfType(type, ts.IndexKind.String);
        });
      });
      if (known) {
        missing(node.name, () => [...new Set(parents.flatMap((item) => [...values.fields(item, new Set(), undefined, false).keys()]))], true);
      }
      return;
    }
    if (ts.isPropertyAssignment(node)) { visit(node.initializer); return; }
    if (ts.isIdentifier(node)) {
      if (roots.has(node.text) || expression.modules?.some((module) => module.name === node.text) || ['undefined', 'NaN', 'Infinity'].includes(node.text)) return;
      if (!scopes?.some((scope) => scope.data)) {
        // 静态根和显式传参无需遍历页面方法；只有未声明根可能受 setData 写入影响。
        updates ??= pageUpdateSummary(project, values, context.registrations);
        if (updates.openScope || !expression.event && updates.updated.has(node.text)) return;
      }
      missing(node, () => [...roots.keys()]);
      return;
    }
    if (ts.isFunctionLike(node)) return;
    ts.forEachChild(node, visit);
  };
  const statement = source.statements[0];
  const node = statement && ts.isExpressionStatement(statement) ? statement.expression : undefined;
  if (node) visit(node);
  // 仅有模块声明的普通插值无需计算最终类型，实际 WXS 调用继续沿用原求值预算。
  const type = node && (includeType || expression.event || expression.modules?.length && expression.text.includes('(')) ? valueType(values, evaluate(node, roots, values)) : { kind: 'unknown' as const, display: 'unknown' };
  /** 已存在的标量或对象字段不能充当处理函数，未知类型和通用 Function 保持兼容。 */
  const nonCallable = (type: SemanticType): boolean => type.alternatives ? type.alternatives.every(nonCallable) : type.kind !== 'unknown' && type.kind !== 'function' && type.display !== 'Function';
  if (expression.event && !diagnostics.length && nonCallable(type)) {
    diagnostics.push({ range: expression.range, message: `${expression.text.trim()} 的类型为 ${type.display}，不能作为事件处理方法。`, severity: 'warning', code: 'invalid-handler' });
  }
  if (key && clean && node && !diagnostics.length && !values.exhausted && !project.cancelled) {
    clean.set(key, values.resolutionSteps - before);
    if (clean.size > 512) clean.delete(clean.keys().next().value!);
  }
  return { type, diagnostics, actions };
}

/** 只复用已通过的普通页面名称检查，保留错误的即时坐标与脚本 Program 隔离。 */
const cleanByProgram = new WeakMap<ts.Program, Map<string, number>>();

/** 快照回收时同时释放短表达式结论，当前批次仍按原预算计费。 */
function cleanExpressions(program: ts.Program): Map<string, number> {
  let cache = cleanByProgram.get(program);
  if (!cache) { cache = new Map(); cleanByProgram.set(program, cache); }
  return cache;
}
