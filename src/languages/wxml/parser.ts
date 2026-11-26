import type { TextRange } from '../../api';
import { createParseCache } from '../../core/parse-cache';

/** 属性保留名称、赋值符和值范围，补全时不会覆盖已有值。 */
export interface AttributeToken {
  readonly name: string;
  readonly range: TextRange;
  readonly assigned: boolean;
  readonly valueRange?: TextRange;
}

/** 可容忍尚未闭合标签的词法结果。 */
export interface TagToken {
  readonly name: string;
  readonly nameRange: TextRange;
  readonly closing: boolean;
  readonly attributes: readonly AttributeToken[];
  readonly start: number;
  readonly end: number;
  readonly closed: boolean;
  readonly selfClosing: boolean;
}

/** 超预算文档只记录不可驻留标记，防止每个标签都尝试重建全文索引。 */
interface LexicalSnapshot { readonly tags: readonly TagToken[] | undefined; starts?: ReadonlyMap<number, TagToken> }
/** 词法枚举和按偏移读取共用同一批标签对象。 */
const tagCache = createParseCache<LexicalSnapshot>({
  maxEntries: 8, maxCharacters: 1_000_000, maxFileCharacters: 250_000, maxWeight: 20_000,
  key: (snapshot) => snapshot.text,
  weight: (snapshot) => snapshot.tags?.length ?? 0,
});
/** 无工作区语义的 WXML 词法视图按完整正文确定身份。 */
const snapshotOf = (text: string) => ({ uri: '', text, mode: 'wxml' });

/** 模块卸载时释放词法快照，重新注册后按需建立缓存。 */
export function clearTagCache(): void {
  tagCache.clear();
}

/** 判断标签或属性名称字符，支持指令和事件前缀。 */
function isName(character: string | undefined): boolean {
  return character !== undefined && /[\w:.-]/.test(character);
}

/** 跳过插值表达式，字符串中的闭合符不提前结束表达式。 */
export function skipExpression(text: string, start: number): number {
  let quote = '';
  let depth = 0;
  for (let index = start + 2; index < text.length; index++) {
    const character = text[index];
    if (quote) {
      if (character === '\\') index++;
      else if (character === quote) quote = '';
    } else if (character === '"' || character === "'" || character === '`') quote = character;
    else if (!depth && text.startsWith('}}', index)) return index + 2;
    else if (character === '{') depth++;
    else if (character === '}') depth = Math.max(0, depth - 1);
  }
  return text.length;
}

/** 保持字符偏移地遮盖插值，表达式字符串中的闭合符不会泄漏为静态类名。 */
export function maskExpressions(text: string, mask: ' ' | '\0' = ' '): string {
  let result = '';
  let offset = 0;
  for (let start = text.indexOf('{{'); start >= 0; start = text.indexOf('{{', offset)) {
    const end = skipExpression(text, start);
    result += text.slice(offset, start) + mask.repeat(end - start);
    offset = end;
  }
  return result + text.slice(offset);
}

/** 读取一个标签；扫描引号中的内容时忽略大于号和插值。 */
export function readTag(text: string, start: number): TagToken {
  const closing = text[start + 1] === '/';
  let index = start + (closing ? 2 : 1);
  const nameStart = index;
  while (isName(text[index])) index++;
  const nameRange = { start: nameStart, end: index };
  const attributes: AttributeToken[] = [];
  while (index < text.length) {
    while (/\s/.test(text[index] ?? '') || text[index] === '/') index++;
    if (index >= text.length || text[index] === '>' || text[index] === '<') break;
    if (!isName(text[index])) { index++; continue; }
    const attributeStart = index;
    while (isName(text[index])) index++;
    const range = { start: attributeStart, end: index };
    while (/\s/.test(text[index] ?? '')) index++;
    const assigned = text[index] === '=';
    let valueRange: TextRange | undefined;
    if (assigned) {
      index++;
      while (/\s/.test(text[index] ?? '')) index++;
      const quote = text[index] === '"' || text[index] === "'" ? text[index++] : undefined;
      const valueStart = index;
      while (index < text.length) {
        if (text.startsWith('{{', index)) { index = skipExpression(text, index); continue; }
        if (quote ? text[index] === quote : /[\s<>]/.test(text[index] ?? '') || text.startsWith('/>', index)) break;
        index++;
      }
      valueRange = { start: valueStart, end: index };
      if (quote && text[index] === quote) index++;
    }
    attributes.push({ name: text.slice(range.start, range.end), range, assigned, ...(valueRange ? { valueRange } : {}) });
  }
  const closed = text[index] === '>';
  return { name: text.slice(nameRange.start, nameRange.end), nameRange, closing, attributes, start, end: closed ? index + 1 : index, closed, selfClosing: text[index - 1] === '/' };
}

/** 需要全文索引的消费者共用完整快照，超出缓存预算时继续按位置解析。 */
function completeTagSnapshot(text: string): LexicalSnapshot | undefined {
  if (text.length > 250_000) return undefined;
  const snapshot = snapshotOf(text);
  let lexical = tagCache.peek(snapshot);
  if (!lexical) {
    // 完整枚举才发布快照，提前退出的光标查询不会保存不完整标签列表。
    for (const _tag of scanTags(text)) { /* 只建立完整词法快照。 */ }
    lexical = tagCache.peek(snapshot);
  }
  return lexical;
}

/** 单次扫描持有同一份偏移索引，逐标签读取无需反复刷新全文缓存。 */
export function createTagReader(text: string): (start: number) => TagToken {
  const lexical = completeTagSnapshot(text);
  if (!lexical?.tags) return (start) => readTag(text, start);
  const starts = lexical.starts ??= new Map(lexical.tags.map((tag) => [tag.start, tag]));
  return (start) => starts.get(start) ?? readTag(text, start);
}

/** 独立的位置查询沿用同一读取规则，超大文档仍按原位置解析。 */
export function sharedReadTag(text: string, start: number): TagToken {
  return createTagReader(text)(start);
}

/** 统一枚举真实标签，跳过注释、CDATA、处理指令、插值和 WXS 脚本内容。 */
export function* scanTags(text: string): Generator<TagToken> {
  const snapshot = snapshotOf(text), cached = tagCache.peek(snapshot);
  if (cached?.tags) {
    yield* cached.tags;
    return;
  }
  let parsed: TagToken[] | undefined = text.length <= 250_000 ? [] : undefined;
  let index = 0;
  while (index < text.length) {
    if (text.startsWith('<!--', index)) {
      const end = text.indexOf('-->', index + 4);
      index = end < 0 ? text.length : end + 3;
    } else if (text.startsWith('<![CDATA[', index)) {
      const end = text.indexOf(']]>', index + 9);
      index = end < 0 ? text.length : end + 3;
    } else if (text.startsWith('<?', index)) {
      const end = text.indexOf('?>', index + 2);
      index = end < 0 ? text.length : end + 2;
    } else if (text.startsWith('{{', index)) {
      index = skipExpression(text, index);
    } else if (text[index] === '<' && (/[A-Za-z/]/.test(text[index + 1] ?? '') || index + 1 === text.length)) {
      const tag = readTag(text, index);
      if (parsed && parsed.length < 16_000) parsed.push(tag);
      else parsed = undefined;
      yield tag;
      index = Math.max(index + 1, tag.end);
      if (tag.name === 'wxs' && tag.closed && !tag.closing && !tag.selfClosing) {
        const closing = /<\/wxs(?=[\s>])/g;
        closing.lastIndex = index;
        index = closing.exec(text)?.index ?? text.length;
      }
    } else index++;
  }
  // 提前结束的扫描不会进入这里，避免把不完整结果当成完整文档。
  tagCache.read(snapshot, () => ({ tags: parsed }));
}

/** 已排序的词法或结构快照按起点二分，具体命中范围由调用方判断。 */
export function tagStartingAtOrBefore(tags: readonly TagToken[], offset: number): TagToken | undefined {
  let low = 0, high = tags.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (tags[middle]!.start <= offset) low = middle + 1; else high = middle;
  }
  return tags[low - 1];
}

/** 光标位于标签名称或属性时返回词法结果，连续路由查询可沿用全文索引。 */
export function tagAt(text: string, offset: number, scan: 'cursor' | 'document' = 'cursor'): TagToken | undefined {
  if (offset < 0 || offset > text.length) return undefined;
  const tags = (scan === 'document' ? completeTagSnapshot(text) : tagCache.peek(snapshotOf(text)))?.tags;
  if (tags) {
    const tag = tagStartingAtOrBefore(tags, offset);
    return tag && offset >= tag.nameRange.start && (tag.closed ? offset < tag.end : offset <= tag.end) ? tag : undefined;
  }
  for (const tag of scanTags(text)) {
    if (tag.start > offset) break;
    if (offset >= tag.nameRange.start && (tag.closed ? offset < tag.end : offset <= tag.end)) return tag;
  }
  return undefined;
}
