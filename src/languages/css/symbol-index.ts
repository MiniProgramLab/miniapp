import type { StyleIndex, StyleSymbol, SymbolKind } from './types';

/** 索引随共享语法数组释放，不保存文件版本或跨请求求值结果。 */
const indexes = new WeakMap<readonly StyleSymbol[], { named: ReadonlyMap<string, readonly StyleSymbol[]>; kinds: ReadonlyMap<SymbolKind, readonly StyleSymbol[]>; positions: readonly StyleSymbol[] }>();

/** 名称、种类及声明位置只在首次实际查询时各索引一次。 */
function indexOf(index: StyleIndex) {
  let cached = indexes.get(index.symbols);
  if (cached) return cached;
  const named = new Map<string, StyleSymbol[]>(), kinds = new Map<SymbolKind, StyleSymbol[]>();
  for (const symbol of index.symbols) {
    const key = symbol.kind + '\0' + symbol.name;
    const names = named.get(key) ?? [], group = kinds.get(symbol.kind) ?? [];
    names.push(symbol); group.push(symbol);
    named.set(key, names); kinds.set(symbol.kind, group);
  }
  // 位置只保存排序后的引用数组，避免为每个声明额外分配 Map 和小数组。
  cached = { named, kinds, positions: [...index.symbols].sort((left, right) => left.range.start - right.range.start) }; indexes.set(index.symbols, cached); return cached;
}

/** 保留原声明顺序，词法可见性与 Sass/Less 覆盖规则仍由查询端判断。 */
export function styleSymbols(index: StyleIndex, kind: SymbolKind, name?: string): readonly StyleSymbol[] {
  const symbols = indexOf(index);
  return (name === undefined ? symbols.kinds.get(kind) : symbols.named.get(kind + '\0' + name)) ?? [];
}

/** 定义范围可能对应多个种类，只在同起点的小集合内继续核对。 */
export function styleDeclarationSymbol(index: StyleIndex, start: number, end: number): StyleSymbol | undefined {
  const positions = indexOf(index).positions;
  let left = 0, right = positions.length;
  while (left < right) { const middle = (left + right) >>> 1; if (positions[middle]!.range.start < start) left = middle + 1; else right = middle; }
  for (let at = left; at < positions.length && positions[at]!.range.start === start; at++) if (positions[at]!.range.end === end) return positions[at];
  return undefined;
}
