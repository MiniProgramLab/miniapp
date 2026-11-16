import ts from 'typescript';
import type { TextRange, WorkspaceText } from '../../api';
import type { ScriptDefinition } from './query';

/** 语法叶节点只用于投影坐标，不保存旧类型检查器或求值状态。 */
interface Anchor { before: TextRange; after: TextRange }

/** 标点之间只忽略空白，注释及换行边界仍参与比较。 */
function sameGap(before: string, after: string, first: boolean, eof: boolean): boolean {
  if (before === after) return true;
  const scan = (text: string) => {
    const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, text);
    const tokens: { kind: ts.SyntaxKind; text: string; newline: boolean }[] = [];
    let newline = false;
    for (let kind = scanner.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = scanner.scan()) {
      if ([ts.SyntaxKind.SingleLineCommentTrivia, ts.SyntaxKind.MultiLineCommentTrivia, ts.SyntaxKind.ShebangTrivia, ts.SyntaxKind.ConflictMarkerTrivia].includes(kind)) return undefined;
      if (kind === ts.SyntaxKind.NewLineTrivia) { newline = true; continue; }
      if (kind === ts.SyntaxKind.WhitespaceTrivia) continue;
      tokens.push({ kind, text: scanner.getTokenText(), newline }); newline = false;
    }
    return { tokens, newline };
  };
  const left = scan(before), right = scan(after);
  if (!left || !right || left.tokens.length !== right.tokens.length) return false;
  return left.tokens.every((token, at) => token.kind === right.tokens[at]!.kind && token.text === right.tokens[at]!.text && (first && at === 0 || token.newline === right.tokens[at]!.newline))
    && (eof || first && !left.tokens.length || left.newline === right.newline);
}

/** 同时比较语法结构与原始词元，字符串、正则、JSX 和注释均不能被当作空白。 */
export function whitespaceProjection(before: ts.SourceFile, after: ts.SourceFile, cancelled = () => false): readonly Anchor[] | undefined {
  const errors = (source: ts.SourceFile) => (source as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics?.length;
  if (errors(before) || errors(after)) return undefined;
  const pending: [ts.Node, ts.Node][] = [[before, after]], anchors: Anchor[] = [];
  let visits = 0, previousBefore = 0, previousAfter = 0;
  while (pending.length) {
    if (++visits > 200000 || visits % 64 === 0 && cancelled()) return undefined;
    const [left, right] = pending.pop()!;
    if (left.kind !== right.kind) return undefined;
    const a: ts.Node[] = [], b: ts.Node[] = [];
    ts.forEachChild(left, (node) => { a.push(node); });
    ts.forEachChild(right, (node) => { b.push(node); });
    if (a.length !== b.length) return undefined;
    if (a.length) { for (let at = a.length - 1; at >= 0; at--) pending.push([a[at]!, b[at]!]); continue; }
    const jsx = left.kind === ts.SyntaxKind.JsxText || left.kind === ts.SyntaxKind.JsxTextAllWhiteSpaces;
    const start = jsx ? left.pos : left.getStart(before), target = jsx ? right.pos : right.getStart(after);
    if (before.text.slice(start, left.end) !== after.text.slice(target, right.end)) return undefined;
    const oldGap = before.text.slice(previousBefore, start), newGap = after.text.slice(previousAfter, target);
    if (!sameGap(oldGap, newGap, !anchors.length, left.kind === ts.SyntaxKind.EndOfFileToken)) return undefined;
    anchors.push({ before: { start, end: left.end }, after: { start: target, end: right.end } });
    previousBefore = left.end; previousAfter = right.end;
  }
  return sameGap(before.text.slice(previousBefore), after.text.slice(previousAfter), !anchors.length, true) ? anchors : undefined;
}

/** 声明边界落在相同词元中才投影，不能猜测已改变的语法范围。 */
function projectRange(anchors: readonly Anchor[], range: TextRange): TextRange | undefined {
  const offset = (value: number): number | undefined => {
    let left = 0, right = anchors.length;
    while (left < right) { const middle = (left + right) >>> 1; if (anchors[middle]!.before.start <= value) left = middle + 1; else right = middle; }
    const anchor = anchors[left - 1];
    return anchor && value <= anchor.before.end ? anchor.after.start + value - anchor.before.start : undefined;
  };
  const start = offset(range.start), end = offset(range.end);
  return start === undefined || end === undefined ? undefined : { start, end };
}

/** 每个图只保留少量纯数据结果，任何语义变化都丢弃旧结果。 */
export class SemanticQueryCache {
  private readonly entries = new Map<string, { text: string; value: readonly ScriptDefinition[]; weight: number }>();
  /** 弱引用用于比较旧语法，不因结果缓存额外保留旧 Program。 */
  private readonly snapshots: ReadonlyMap<string, { text: string; node: WeakRef<ts.SourceFile> }>;

  /** 新图只继承语法等价的结果，旧图及其在途请求保持原样。 */
  constructor(sources: ReadonlyMap<string, ts.SourceFile>, private readonly shape: string, previous?: SemanticQueryCache, cancelled = () => false) {
    this.snapshots = new Map([...sources].map(([uri, source]) => [uri, { text: source.text, node: new WeakRef(source) }]));
    if (!previous?.entries.size || previous.shape !== shape || sources.size !== previous.snapshots.size) return;
    const projections = new Map<string, readonly Anchor[]>();
    for (const [uri, source] of sources) {
      if (cancelled()) return;
      const old = previous.snapshots.get(uri);
      if (!old) return;
      if (old.text === source.text) continue;
      const node = old.node.deref();
      if (!node || node.text !== old.text) return;
      const projection = whitespaceProjection(node, source, cancelled);
      if (!projection) return;
      projections.set(uri, projection);
    }
    for (const [key, entry] of previous.entries) {
      const value: ScriptDefinition[] = [];
      for (const item of entry.value) {
        const projection = projections.get(item.uri), range = projection ? projectRange(projection, item.range) : item.range;
        if (!range) break;
        value.push({ ...item, range });
      }
      if (value.length === entry.value.length) this.entries.set(key, { text: entry.text, value, weight: entry.weight });
    }
  }

  /** 版本号取当前文档，悬浮文本和原始引用范围仍属于同一次查询。 */
  get(key: string, text: string, documents: ReadonlyMap<string, WorkspaceText | undefined>, originRange: TextRange): readonly ScriptDefinition[] | undefined {
    const entry = this.entries.get(key);
    if (!entry || entry.text !== text) return undefined;
    return entry.value.map(({ version: _version, ...item }) => {
      const document = documents.get(item.uri), version = document ? document.version : _version;
      return { ...item, originRange, ...(version === undefined ? {} : { version }) };
    });
  }

  /** 不缓存空结果、签名或过大的请求，避免保留部分求值和编辑状态。 */
  set(key: string, text: string, value: readonly ScriptDefinition[]): void {
    if (!value.length || value.length > 64 || value.some((item) => item.signature) || key.length > 16000 || text.length > 250000) return;
    const weight = key.length + text.length + JSON.stringify(value).length;
    if (weight > 500000) return;
    this.entries.delete(key); this.entries.set(key, { text, value, weight });
    while (this.entries.size > 16 || [...this.entries.values()].reduce((total, item) => total + item.weight, 0) > 500000) this.entries.delete(this.entries.keys().next().value!);
  }
}
