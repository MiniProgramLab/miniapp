import { tokenAt } from './lexer';
import type { Definition, Hover, LanguageRequest, TextRange, WorkspaceReader } from '../../api';
import { referenceAt, symbolName } from './parser';
import { argumentsIn, conditionalDeclaration, declarationComment, declarationOf, uncertainAssignment } from './preview';
import type { StyleDeclaration } from './preview';
import { StyleProject } from './project';
import { styleDeclarationSymbol } from './symbol-index';
import type { CssOptions, ImportEdge, StyleIndex, SymbolReference } from './types';

/** 展开结果保留引用链及不确定状态，不执行工作区中的 Sass。 */
interface PreviewValue {
  readonly text: string;
  readonly declarations: readonly StyleDeclaration[];
  readonly complete: boolean;
}

/** 实参按调用处求值，混入正文仍按定义处的词法作用域解析。 */
interface MixinContext {
  readonly declaration: StyleDeclaration;
  readonly bindings: ReadonlyMap<string, PreviewValue>;
  readonly globalOffset: number;
  readonly globalSource: StyleIndex;
  /** 默认参数逐个建立绑定，版本防止同一上下文内借用旧参数值。 */
  bindingVersion: number;
}

/** 单次请求记录已访问导入边，用于模块配置及传统导入的父作用域。 */
interface ImportLink {
  readonly from: StyleIndex;
  readonly edge: ImportEdge;
  readonly targets: readonly StyleIndex[];
}

/** 不确定的值保留原文，避免把动态表达式伪装成编译结果。 */
function unresolved(text: string): PreviewValue {
  return { text, declarations: [], complete: false };
}

/** 定义转换回已有索引中的声明，偏移始终属于目标文件。 */
async function declarations(project: StyleProject, definitions: readonly Definition[]): Promise<StyleDeclaration[]> {
  const result: StyleDeclaration[] = [];
  for (const definition of definitions) {
    const index = await project.index(definition.uri);
    const symbol = index && styleDeclarationSymbol(index, definition.range.start, definition.range.end);
    if (index && symbol) result.push(declarationOf(index, symbol));
  }
  return result;
}

/** 变量与混入的静态预览只沿真实引用访问文件，结果不跨草稿缓存。 */
export async function provideStyleHover(reader: WorkspaceReader, request: LanguageRequest, options: CssOptions): Promise<Hover | undefined> {
  if (request.cancellation.isCancellationRequested) return undefined;
  const links: ImportLink[] = [];
  const project = new StyleProject(reader, request, options, (from, edge, targets) => links.push({ from, edge, targets }));
  const index = await project.index(request.document.uri);
  if (!index || !['scss', 'less'].includes(index.dialect)) return undefined;
  const direct = index.symbols.find((symbol) => ['variable', 'mixin', 'function'].includes(symbol.kind) && request.offset >= symbol.range.start && request.offset <= symbol.range.end);
  const reference = direct ? { name: direct.name, kind: direct.kind, range: direct.range } : referenceAt(index, request.offset);
  if (!reference || !['variable', 'mixin', 'function'].includes(reference.kind)) return undefined;
  const notes = new Set<string>();
  let visits = 0, work = 0;
  /** 同次悬浮只复用确定值，保留原始求值成本和深度用于预算核验。 */
  const memo = new Map<string, { value: PreviewValue; visits: number; work: number; depth: number; weight: number }>();
  const contexts = new WeakMap<MixinContext, number>();
  const frames: { start: number; maximum: number }[] = [];
  let contextSerial = 0, memoWeight = 0;

  /** 引用次数、文本量、深度及取消共同约束单次悬浮的成本。 */
  function available(depth: number, size = 0): boolean {
    for (const frame of frames) frame.maximum = Math.max(frame.maximum, depth);
    work += size;
    if (request.cancellation.isCancellationRequested) return false;
    if (++visits <= 256 && depth <= 40 && work <= 200_000) return true;
    notes.add('展开达到预算，剩余表达式保留原文。');
    return false;
  }

  /** 与定义跳转共用作用域查询，仅在求值时附加条件写入状态。 */
  async function lookup(source: StyleIndex, ref: SymbolReference, offset: number, context?: MixinContext): Promise<StyleDeclaration[]> {
    const globalOffset = context?.declaration.index.uri === source.uri ? context.globalOffset : offset;
    const values = await declarations(project, await project.resolveContextualSymbol(source, ref, offset, {
      globalOffset, deferred: context !== undefined,
      ...(context?.declaration.index.uri === source.uri && context.globalSource.uri !== source.uri
        ? { environment: { index: context.globalSource, offset: context.globalOffset } } : {}),
    }));
    return values.map((item) => uncertainAssignment(item, item.index.uri === source.uri ? item.symbol.scope.start === 0 ? globalOffset : offset : item.index.text.length)
      ? { ...item, uncertain: true } : item);
  }

  const found = direct ? [declarationOf(index, direct)] : await lookup(index, reference, request.offset);
  if (!found.length) return undefined;
  if (found.length > 1) notes.add('存在多个导入上下文，分别显示可确定的值。');

  /** 模块 with 配置沿转发前缀传递，只覆盖带 !default 的变量。 */
  async function configured(source: StyleIndex, name: string, trail: ReadonlySet<string>, depth: number, seen = new Set<string>()): Promise<PreviewValue | undefined> {
    const key = source.uri + ':' + name;
    if (seen.has(key) || depth > 40) return undefined;
    seen.add(key);
    for (const link of [...links]) {
      if (link.edge.kind === 'import' || !link.targets.some((target) => target.uri === source.uri)) continue;
      const start = tokenAt(link.from.tokens, link.edge.range.end);
      let withAt = start;
      while (withAt < link.from.tokens.length && ![';', '{', '}'].includes(link.from.tokens[withAt]!.value) && link.from.tokens[withAt]!.value !== 'with') withAt++;
      const args = link.from.tokens[withAt]?.value === 'with' ? argumentsIn(link.from.tokens, withAt + 1) : undefined;
      for (const range of args?.ranges ?? []) {
        const at = tokenAt(link.from.tokens, range.start), token = link.from.tokens[at]!;
        if (symbolName(token.value.slice(1), source.dialect) !== name || link.from.tokens[at + 1]?.value !== ':') continue;
        const first = link.from.tokens[at + 2];
        if (first) return expand(link.from, { start: first.start, end: range.end }, link.edge.range.start - 1, undefined, trail, depth + 1);
      }
      if (link.edge.kind === 'forward') {
        const inherited = await configured(link.from, link.edge.prefix + name, trail, depth + 1, seen);
        if (inherited) return inherited;
      }
    }
    return undefined;
  }

  /** 参数环境、导入关系与递归路径均核对后，才复用完整的展开结果。 */
  async function valueOf(declaration: StyleDeclaration, context: MixinContext | undefined, trail: ReadonlySet<string>, depth: number): Promise<PreviewValue> {
    if (context && !contexts.has(context)) contexts.set(context, ++contextSerial);
    const key = JSON.stringify([declaration.index.uri, declaration.symbol.range.start, context ? contexts.get(context) : 0, context?.bindingVersion, links.length]);
    const cached = memo.get(key);
    if (cached && !declaration.uncertain && !request.cancellation.isCancellationRequested && visits + cached.visits <= 256 && work + cached.work <= 200_000 && depth + cached.depth <= 40
      && !cached.value.declarations.some((item) => trail.has(item.index.uri + ':' + item.symbol.range.start))) {
      visits += cached.visits; work += cached.work;
      for (const frame of frames) frame.maximum = Math.max(frame.maximum, depth + cached.depth);
      return cached.value;
    }
    const beforeVisits = visits, beforeWork = work, imports = links.length;
    const frame = { start: depth, maximum: depth }; frames.push(frame);
    try {
      const value = await computeValue(declaration, context, trail, depth);
      if (value.complete && !declaration.uncertain && !request.cancellation.isCancellationRequested && links.length === imports) {
        const weight = value.text.length + value.declarations.length * 32;
        memoWeight += weight - (memo.get(key)?.weight ?? 0);
        memo.set(key, { value, visits: visits - beforeVisits, work: work - beforeWork, depth: frame.maximum - frame.start, weight });
        while (memo.size > 128 || memoWeight > 500_000) {
          const oldest = memo.keys().next().value!; memoWeight -= memo.get(oldest)!.weight; memo.delete(oldest);
        }
      }
      return value;
    } finally { frames.pop(); }
  }

  /** 变量初始化固定在声明之前；混入局部变量额外使用调用时的全局环境。 */
  async function computeValue(declaration: StyleDeclaration, context: MixinContext | undefined, trail: ReadonlySet<string>, depth: number): Promise<PreviewValue> {
    const { symbol, index: source, value } = declaration;
    const raw = value ? source.text.slice(value.start, value.end) : source.text.slice(symbol.range.start, symbol.range.end);
    if (declaration.uncertain) return unresolved(source.text.slice(symbol.range.start, symbol.range.end));
    const key = source.uri + ':' + symbol.range.start;
    if (!available(depth, raw.length)) return unresolved(raw);
    if (trail.has(key)) { notes.add('检测到循环引用，循环处保留原文。'); return unresolved(raw); }
    if (symbol.range.start < symbol.scope.start) return context?.declaration.index.uri === source.uri && symbol.scope.start + 1 === context.declaration.body?.start
      ? context.bindings.get(symbol.name) ?? unresolved(raw) : unresolved(raw);
    if (conditionalDeclaration(declaration) || !value) return unresolved(raw);
    const next = new Set(trail).add(key);
    if (declaration.defaultValue) {
      const override = await configured(source, symbol.name, next, depth + 1);
      if (override) return { ...override, declarations: [declaration, ...override.declarations] };
      const previous = await lookup(source, { name: symbol.name, kind: 'variable', range: symbol.range }, symbol.range.start - 1, context);
      if (previous.length === 1) {
        const prior = await valueOf(previous[0]!, context, next, depth + 1);
        if (!prior.complete || prior.text.trim() !== 'null') return { ...prior, declarations: [declaration, ...prior.declarations] };
      }
    }
    const activeContext = symbol.scope.start === 0 ? undefined : context;
    const result = await expand(source, value, source.dialect === 'less' ? value.start : symbol.range.start - 1, activeContext, next, depth + 1);
    return { ...result, declarations: [declaration, ...result.declarations] };
  }

  /** 对真实变量词元求值，多个来源不能任意挑选为确定值。 */
  async function variable(source: StyleIndex, ref: SymbolReference, offset: number, context: MixinContext | undefined, trail: ReadonlySet<string>, depth: number): Promise<PreviewValue> {
    if (!ref.namespace && context?.declaration.index.uri === source.uri && offset < context.declaration.full.start) {
      const bound = context.bindings.get(ref.name);
      if (bound) return bound;
    }
    const values = await lookup(source, ref, offset, context);
    if (values.length > 1) notes.add('不同导入上下文存在多个变量声明，无法确定唯一结果。');
    if (values.length !== 1) return unresolved(source.text.slice(ref.range.start, ref.range.end));
    if (conditionalDeclaration(values[0]!)) return unresolved(source.text.slice(ref.range.start, ref.range.end));
    return valueOf(values[0]!, context, trail, depth + 1);
  }

  /** 替换变量引用及简单插值，最终样式省略中间变量声明。 */
  async function expand(source: StyleIndex, range: TextRange, offset: number | undefined, context: MixinContext | undefined, trail: ReadonlySet<string>, depth: number, hideVariables = false): Promise<PreviewValue> {
    const raw = source.text.slice(range.start, range.end);
    if (!available(depth, raw.length)) return unresolved(raw);
    const changes: { start: number; end: number; text: string }[] = [];
    const chain: StyleDeclaration[] = [];
    // 只隐藏展示内容，后续属性求值仍读取原索引中的变量和作用域。
    const hidden = hideVariables ? new Map<number, TextRange>() : undefined;
    if (hidden) for (const symbol of source.symbols) {
      if (symbol.kind !== 'variable' || symbol.range.start < range.start || symbol.range.end > range.end || symbol.range.start < symbol.scope.start) continue;
      const full = declarationOf(source, symbol).full;
      const lineStart = source.text.lastIndexOf('\n', full.start - 1) + 1;
      const newline = source.text.indexOf('\n', full.end);
      const lineEnd = newline < 0 ? source.text.length : newline + 1;
      const wholeLine = lineStart >= range.start && lineEnd <= range.end && /^[\t ]*$/.test(source.text.slice(lineStart, full.start))
        && /^[\t \r]*$/.test(source.text.slice(full.end, newline < 0 ? source.text.length : newline));
      hidden.set(symbol.range.start, wholeLine ? { start: lineStart, end: lineEnd } : { start: full.start, end: Math.min(full.end, range.end) });
    }
    let complete = true;
    for (let at = tokenAt(source.tokens, range.start); at < source.tokens.length; at++) {
      const token = source.tokens[at]!;
      if (token.start >= range.end) break;
      if (visits > 256 || request.cancellation.isCancellationRequested) { complete = false; break; }
      if (token.end > range.end) continue;
      const omitted = hidden?.get(token.start);
      if (omitted) {
        changes.push({ ...omitted, text: '' });
        while (source.tokens[at + 1] && source.tokens[at + 1]!.start < omitted.end) at++;
        continue;
      }
      let replacements: { ref: SymbolReference; start: number; end: number }[] = [];
      if (token.kind === 'word' && (source.dialect === 'scss' ? token.value.startsWith('$') : token.value.startsWith('@'))) {
        if (source.tokens[at + 1]?.value === ':') continue;
        const ref = referenceAt(source, token.start, at);
        if (ref?.kind === 'variable') replacements = [{ ref, start: ref.namespace ? source.tokens[at - 2]!.start : token.start, end: token.end }];
      } else if (token.kind === 'string' && source.dialect === 'scss') {
        const text = source.text.slice(token.start, token.end);
        for (const match of text.matchAll(/#\{\s*(?:([\w-]+)\.)?\$([\w-]+)\s*\}/g)) {
          if (match.index > 0 && text[match.index - 1] === '\\') continue;
          const start = token.start + match.index;
          replacements.push({ ref: { name: symbolName(match[2]!, source.dialect), kind: 'variable', range: { start, end: start + match[0].length }, ...(match[1] ? { namespace: symbolName(match[1], source.dialect) } : {}) }, start, end: start + match[0].length });
        }
      }
      for (const replacement of replacements) {
        const value = await variable(source, replacement.ref, offset ?? token.start, context, trail, depth + 1);
        complete &&= value.complete;
        chain.push(...value.declarations);
        if (value.complete || value.declarations.length) changes.push({ start: replacement.start, end: replacement.end, text: value.text });
      }
    }
    let text = raw;
    for (const change of changes.reverse()) text = text.slice(0, change.start - range.start) + change.text + text.slice(change.end - range.start);
    if (text.length > 24_000) { notes.add('预览过长，已截断。'); text = text.slice(0, 24_000) + '\n…'; complete = false; }
    return { text, declarations: chain, complete };
  }

  /** 默认参数按定义处解析，位置及关键字实参按调用处解析。 */
  async function mixinContext(declaration: StyleDeclaration): Promise<MixinContext> {
    const bindings = new Map<string, PreviewValue>();
    let globalSource = declaration.index;
    const visited = new Set<string>();
    // 传统导入共享模块全局环境，@use 与 @forward 在模块边界停止。
    while (!visited.has(globalSource.uri)) {
      visited.add(globalSource.uri);
      const parents = links.filter((link) => link.edge.kind === 'import' && link.targets.some((target) => target.uri === globalSource.uri));
      if (parents.length !== 1 || globalSource.uri === index!.uri) break;
      globalSource = parents[0]!.from;
    }
    const context: MixinContext = { declaration, bindings, globalSource, globalOffset: globalSource.uri === index!.uri && !direct ? request.offset : globalSource.text.length, bindingVersion: 0 };
    const call = argumentsIn(index!.tokens, tokenAt(index!.tokens, reference!.range.end));
    const supplied = direct ? [] : call?.ranges ?? [];
    const positional: PreviewValue[] = [], keywords = new Map<string, PreviewValue>();
    for (const range of supplied) {
      const at = tokenAt(index!.tokens, range.start), token = index!.tokens[at]!;
      const keyword = token.value.startsWith('$') && index!.tokens[at + 1]?.value === ':';
      const value = await expand(index!, keyword ? { start: index!.tokens[at + 2]?.start ?? range.end, end: range.end } : range, request.offset, undefined, new Set(), 0);
      if (keyword) keywords.set(symbolName(token.value.slice(1), declaration.index.dialect), value);
      else positional.push(value);
    }
    let position = 0;
    for (const range of declaration.parameters ?? []) {
      const at = tokenAt(declaration.index.tokens, range.start), token = declaration.index.tokens[at]!;
      const name = symbolName(token.value.slice(1), declaration.index.dialect);
      let value = positional[position++] ?? keywords.get(name);
      if (!value && declaration.index.tokens[at + 1]?.value === ':') {
        // 默认值可引用先前参数及定义模块的全局变量。
        const first = declaration.index.tokens[at + 2];
        if (first) value = await expand(declaration.index, { start: first.start, end: range.end }, declaration.full.start - 1, context, new Set(), 0);
      }
      if (value) { bindings.set(name, value); context.bindingVersion++; }
    }
    return context;
  }

  const code: NonNullable<Hover['code']>[number][] = [], details: string[] = [];
  for (const declaration of found.slice(0, 4)) {
    const comment = declarationComment(declaration);
    if (comment) details.push(comment);
    const chain: StyleDeclaration[] = [];
    if (declaration.symbol.kind === 'variable') {
      const value = conditionalDeclaration(declaration) || declaration.index.uri === index.uri && uncertainAssignment(declaration, request.offset)
        ? unresolved(index.text.slice(reference.range.start, reference.range.end)) : await valueOf(declaration, undefined, new Set(), 0);
      chain.push(...value.declarations);
      code.push({ language: declaration.index.dialect, value: `${index.text.slice(reference.range.start, reference.range.end)}: ${value.text};` });
      if (!value.complete) notes.add('未能静态确定的部分保留原表达式。');
    } else {
      if (declaration.body) {
        const context = await mixinContext(declaration);
        const value = await expand(declaration.index, declaration.body, undefined, context, new Set(), 0, true);
        chain.push(...value.declarations);
        const name = declaration.index.text.slice(declaration.full.start, declaration.symbol.range.end);
        code.push({ language: declaration.index.dialect, value: name + ' {' + value.text + '}' });
        if (!value.complete) notes.add('未能静态确定的部分保留原表达式。');
      }
    }
    // 追溯链只用于取得注释与值，悬浮不重复显示名称及文件位置。
    const unique = [...new Map(chain.map((item) => [item.index.uri + ':' + item.symbol.range.start, item])).values()].slice(0, 24);
    for (const item of unique) {
      const explanation = declarationComment(item);
      if (explanation) details.push(explanation);
    }
  }
  if (request.cancellation.isCancellationRequested) return undefined;
  if (!project.complete) notes.add('样式解析达到预算，以上仅为已找到的候选值，部分导入上下文尚未检查。');
  return { title: '', description: [...new Set([...details, ...notes])].join('\n\n'), range: reference.range,
    code: [...new Map(code.map((item) => [JSON.stringify([item.language, item.value]), item])).values()] };
}
