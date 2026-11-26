import type { TextRange } from '../../api';
import { bindingsAt, interpolation } from './expression';
import { createTagReader, readTag, skipExpression } from './parser';
import type { TagToken } from './parser';

/** 模板节点记录完整范围，用于隔离命名模板与循环作用域。 */
export interface TemplateNode {
  readonly tag: TagToken;
  end: number;
}

/** 同一文本的模板节点由全部查询共享，不保留无限编辑历史。 */
const nodeCache = new Map<string, TemplateNode[]>();
let nodeCharacters = 0;

/** 仅索引会引入循环或命名模板作用域的节点，父指针指向最近的外层作用域。 */
interface ScopeNode { readonly node: TemplateNode; readonly named: boolean; readonly parent: ScopeNode | undefined }
let scopeIndexes = new WeakMap<readonly TemplateNode[], readonly ScopeNode[]>();

/** 卸载时同步释放节点快照。 */
export function clearTemplateNodeCache(): void { nodeCache.clear(); nodeCharacters = 0; scopeIndexes = new WeakMap(); }

/** 注释、CDATA 和处理指令中的标签不参与模板结构。 */
function afterSection(text: string, content: number, terminator: string): number {
  const end = text.indexOf(terminator, content);
  return end < 0 ? text.length : end + terminator.length;
}

/** 全量节点与引用摘要共用闭合规则，摘要仅为模板标签分配节点。 */
function collectNodes(text: string, linksOnly: boolean): TemplateNode[] {
  const nodes: TemplateNode[] = [];
  const stack: { name: string; node?: TemplateNode }[] = [];
  const starts = /<|\{\{/g, names = /[\w:.-]+/y;
  // 引号内的插值可能包含引号或尖括号，复杂标签交给完整词法器。
  const simpleEnd = /(?:\s+[\w:.-]+(?:\s*=\s*(?:"[^"{]*"|'[^'{]*'|[^"'{}\s<>/=]+))?)*\s*(?:\/\s*)?>/y;
  const wxsEnd = /<\/wxs(?=[\s>])/g;
  let read: ReturnType<typeof createTagReader> | undefined = linksOnly ? (start) => readTag(text, start) : undefined;
  let cursor = 0;
  while (cursor < text.length) {
    starts.lastIndex = cursor;
    const next = starts.exec(text);
    if (!next) break;
    const start = next.index;
    cursor = starts.lastIndex;
    if (text.startsWith('{{', start)) { cursor = skipExpression(text, start); continue; }
    if (text.startsWith('<!--', start)) { cursor = afterSection(text, start + 4, '-->'); continue; }
    if (text.startsWith('<![CDATA[', start)) { cursor = afterSection(text, start + 9, ']]>'); continue; }
    if (text.startsWith('<?', start)) { cursor = afterSection(text, start + 2, '?>'); continue; }
    if (!/[A-Za-z/]/.test(text[start + 1] ?? '')) continue;
    const closing = text[start + 1] === '/';
    names.lastIndex = start + (closing ? 2 : 1);
    const name = names.exec(text)?.[0] ?? '';
    const keep = !linksOnly || name === 'template' || name === 'import' || name === 'include';
    simpleEnd.lastIndex = start + (closing ? 2 : 1) + name.length;
    let tag: TagToken | undefined;
    if (!keep && simpleEnd.test(text)) cursor = simpleEnd.lastIndex;
    else {
      read ??= createTagReader(text);
      tag = read(start);
      cursor = Math.max(start + 1, tag.end);
    }
    if (closing) {
      let index = stack.length - 1;
      while (index >= 0 && stack[index]!.name !== name) index--;
      if (index >= 0) {
        for (let i = index; i < stack.length; i++) { const node = stack[i]!.node; if (node) node.end = cursor; }
        stack.length = index;
      }
      continue;
    }
    const selfClosing = tag?.selfClosing ?? text[cursor - 2] === '/';
    const node = tag && keep ? { tag, end: selfClosing ? cursor : text.length } : undefined;
    if (node) nodes.push(node);
    if (!selfClosing && name === 'wxs') {
      wxsEnd.lastIndex = cursor;
      cursor = wxsEnd.exec(text)?.index ?? text.length;
      if (node) node.end = cursor;
    } else if (!selfClosing) stack.push(node ? { name, node } : { name });
  }
  return nodes;
}

/** 首次建图只收集引用、调用和定义，普通文档直接跳过。 */
export function templateLinks(text: string): TemplateNode[] {
  if (!/<(?:template|import|include)(?![\w:.-])/.test(text)) return [];
  const cached = nodeCache.get(text);
  return cached ? cached.filter(({ tag }) => tag.name === 'template' || tag.name === 'import' || tag.name === 'include') : collectNodes(text, true);
}

/** 查询作用域时才保存普通标签和属性。 */
export function templateNodes(text: string): TemplateNode[] {
  const cached = nodeCache.get(text);
  if (cached) { nodeCache.delete(text); nodeCache.set(text, cached); return cached; }
  const nodes = collectNodes(text, false);
  if (text.length <= 250_000 && nodes.length <= 16_000) {
    nodeCache.set(text, nodes); nodeCharacters += text.length;
    while (nodeCache.size > 8 || nodeCharacters > 1_000_000) {
      const oldest = nodeCache.keys().next().value!;
      nodeCharacters -= oldest.length; nodeCache.delete(oldest);
    }
  }
  return nodes;
}

/** 取得静态属性；动态名称不作为引用图的确定边。 */
export function attribute(text: string, node: TemplateNode, name: string): string | undefined {
  const range = node.tag.attributes.find((item) => item.name === name)?.valueRange;
  if (!range) return undefined;
  const value = text.slice(range.start, range.end);
  return value.includes('{{') ? undefined : value.trim();
}

/** 节点按源码顺序组成嵌套区间，索引与已完成配对的节点快照一同回收。 */
function scopeAt(text: string, nodes: readonly TemplateNode[], offset: number): ScopeNode | undefined {
  let scopes = scopeIndexes.get(nodes);
  if (!scopes) {
    const entries: ScopeNode[] = [];
    let parent: ScopeNode | undefined;
    for (const node of nodes) {
      const named = node.tag.name === 'template' && attribute(text, node, 'name') !== undefined;
      if (!named && !node.tag.attributes.some((item) => item.name === 'wx:for' && item.valueRange)) continue;
      while (parent && parent.node.end <= node.tag.start) parent = parent.parent;
      parent = { node, named, parent };
      entries.push(parent);
    }
    scopeIndexes.set(nodes, entries);
    scopes = entries;
  }
  let low = 0, high = scopes.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (scopes[middle]!.node.tag.start <= offset) low = middle + 1; else high = middle;
  }
  let current = scopes[low - 1];
  while (current && current.node.end <= offset) current = current.parent;
  return current;
}

/** 命名模板从开始标签结束处隔离作用域，标签自身的属性仍在外层。 */
export function ownerAt(text: string, nodes: readonly TemplateNode[], offset: number): TemplateNode | undefined {
  for (let current = scopeAt(text, nodes, offset); current; current = current.parent) {
    if (current.named && offset >= current.node.tag.end) return current.node;
  }
  return undefined;
}

/** 只保留当前命名模板内部的循环，避免定义位置的外层循环泄漏。 */
export function localBindings(text: string, nodes: readonly TemplateNode[], offset: number) {
  const tags: TagToken[] = [];
  for (let current = scopeAt(text, nodes, offset); current; current = current.parent) {
    tags.push(current.node.tag);
    if (current.named && offset >= current.node.tag.end) break;
  }
  return bindingsAt(text, tags.reverse(), offset);
}

/** 读取 template data 的表达式文本和在调用文件中的原始范围。 */
export function templateData(text: string, node: TemplateNode): { text: string; range: TextRange } {
  const value = node.tag.attributes.find((item) => item.name === 'data')?.valueRange;
  const range = value && interpolation(text, value);
  return range ? { text: text.slice(range.start, range.end), range } : { text: '', range: { start: node.tag.start, end: node.tag.start } };
}
