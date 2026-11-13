import type { TextRange } from '../../api';
import type { Scope, StyleIndex, StyleSymbol, Token } from './types';

/** 悬浮按需提取声明，不增加普通跳转的语法索引体积。 */
export interface StyleDeclaration {
  readonly index: StyleIndex;
  readonly symbol: StyleSymbol;
  readonly full: TextRange;
  readonly value?: TextRange;
  readonly body?: TextRange;
  readonly parameters?: readonly TextRange[];
  readonly defaultValue?: boolean;
  /** 引用之前存在条件写入，声明中的字面量不能作为确定结果。 */
  readonly uncertain?: true;
}

/** 二分定位复用词元，避免每个变量引用都从文件开头扫描。 */
export function tokenAt(tokens: readonly Token[], offset: number): number {
  let low = 0, high = tokens.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (tokens[middle]!.start < offset) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** 只在当前括号层级切分参数，字符串及插值保持完整。 */
export function argumentsIn(tokens: readonly Token[], start: number): { ranges: TextRange[]; end: number } | undefined {
  if (tokens[start]?.value !== '(') return undefined;
  const ranges: TextRange[] = [];
  let depth = 0, first = start + 1;
  for (let at = start + 1; at < tokens.length; at++) {
    const token = tokens[at]!;
    if (token.kind === 'string') continue;
    if (token.value === ')' && depth === 0 || token.value === ',' && depth === 0) {
      if (at > first) ranges.push({ start: tokens[first]!.start, end: tokens[at - 1]!.end });
      if (token.value === ')') return { ranges, end: at };
      first = at + 1;
    } else if (['(', '[', '{'].includes(token.value)) depth++;
    else if ([')', ']', '}'].includes(token.value)) depth--;
  }
  return undefined;
}

/** 找到变量值或混入正文的原文范围，声明名始终保留原位置。 */
export function declarationOf(index: StyleIndex, symbol: StyleSymbol): StyleDeclaration {
  const { tokens } = index;
  const at = tokenAt(tokens, symbol.range.start);
  if (symbol.kind === 'variable') {
    const parameter = symbol.range.start < symbol.scope.start;
    let end = at + 1, depth = 0;
    for (; end < tokens.length; end++) {
      const token = tokens[end]!;
      if (token.kind === 'string') continue;
      if (!depth && ([';', '}'].includes(token.value) || parameter && [',', ')'].includes(token.value))) break;
      if (['(', '['].includes(token.value)) depth++;
      else if ([')', ']'].includes(token.value)) depth--;
    }
    let valueEnd = end;
    while (valueEnd > at + 2 && ['default', 'global'].includes(tokens[valueEnd - 1]?.value ?? '') && tokens[valueEnd - 2]?.value === '!') valueEnd -= 2;
    const value = tokens[at + 1]?.value === ':' && valueEnd > at + 2
      ? { start: tokens[at + 2]!.start, end: tokens[valueEnd - 1]!.end } : undefined;
    return { index, symbol, full: { start: symbol.range.start, end: tokens[end]?.value === ';' ? tokens[end]!.end : tokens[end - 1]?.end ?? symbol.range.end },
      ...(value ? { value } : {}), defaultValue: tokens.slice(valueEnd, end).some((token) => token.value === 'default') };
  }
  const parameters = argumentsIn(tokens, at + 1);
  const open = parameters ? parameters.end + 1 : at + 1;
  if (tokens[open]?.value !== '{') return { index, symbol, full: symbol.range };
  let depth = 1, close = open + 1;
  for (; close < tokens.length; close++) {
    if (tokens[close]!.kind === 'string') continue;
    if (tokens[close]!.value === '{') depth++;
    if (tokens[close]!.value === '}') depth--;
    if (!depth) break;
  }
  return { index, symbol, full: { start: tokens[at - 1]?.value.startsWith('@') || index.dialect === 'less' && ['.', '#'].includes(tokens[at - 1]?.value ?? '') ? tokens[at - 1]!.start : symbol.range.start,
    end: tokens[close]?.end ?? index.text.length }, body: { start: tokens[open]!.end, end: tokens[close]?.start ?? index.text.length }, parameters: parameters?.ranges ?? [] };
}

/** 只读取紧邻声明的注释，避免把前一条语句的说明串进来。 */
export function declarationComment(declaration: StyleDeclaration): string {
  const { text } = declaration.index;
  const before = text.slice(Math.max(0, declaration.full.start - 8000), declaration.full.start);
  const gap = before.match(/\s*$/)![0];
  const trimmed = before.slice(0, before.length - gap.length);
  let comment = '';
  if ((gap.match(/\n/g)?.length ?? 0) <= 1) {
    if (trimmed.endsWith('*/')) {
      const start = trimmed.lastIndexOf('/*');
      if (start >= 0) comment = trimmed.slice(start + 2, -2).replace(/^\*+/, '').split(/\r?\n/).map((line) => line.replace(/^\s*\* ?/, '')).join('\n').trim();
    } else {
      const lines = trimmed.split(/\r?\n/), collected: string[] = [];
      for (let at = lines.length - 1; at >= 0 && /^\s*\/\//.test(lines[at]!); at--) collected.unshift(lines[at]!.replace(/^\s*\/{2,3}\s?/, ''));
      comment = collected.join('\n').trim();
    }
  }
  const tail = text.slice(declaration.full.end).split(/\r?\n/, 1)[0] ?? '';
  const inline = tail.match(/^\s*(?:\/\/(.*)|\/\*\s*(.*?)\s*\*\/)/);
  return [comment, inline?.[1]?.trim() ?? inline?.[2]?.trim()].filter(Boolean).join('\n');
}

/** 控制流中的声明依赖运行条件，悬浮只保留其原始表达式。 */
export function conditionalDeclaration(declaration: StyleDeclaration): boolean {
  return conditionalParent(declaration.index, declaration.symbol.declarationScope ?? declaration.symbol.scope) !== undefined;
}

/** 条件块可能修改外层变量，离开条件块后也不能宣称旧值确定。 */
export function uncertainAssignment(declaration: StyleDeclaration, offset: number): boolean {
  return declaration.index.symbols.some((symbol) => {
    if (symbol.kind !== 'variable' || symbol.name !== declaration.symbol.name || symbol.range.start <= declaration.symbol.range.start || symbol.range.start > offset) return false;
    const outer = conditionalParent(declaration.index, symbol.declarationScope ?? symbol.scope);
    return outer !== undefined && outer.start <= offset && offset <= outer.end;
  });
}

/** 返回最外层控制流所属作用域，不把未调用函数中的写入当作已执行。 */
function conditionalParent(index: StyleIndex, initial: Scope): Scope | undefined {
  let scope = initial, parent: Scope | undefined;
  while (scope.parent) {
    const at = tokenAt(index.tokens, scope.start);
    let first = at - 1;
    while (first >= 0 && ![';', '{', '}'].includes(index.tokens[first]!.value)) first--;
    if (index.tokens.slice(first + 1, at).some((token) => ['@if', '@else', '@each', '@for', '@while'].includes(token.value))) parent = scope.parent;
    scope = scope.parent;
  }
  return parent;
}
