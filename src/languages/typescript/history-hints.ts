import ts from 'typescript';
import type { LanguageRequest, WorkspaceReader } from '../../api';
import type { ScriptSettings } from '../../api/compute';
import type { HistoryHint, HistoryHintQuery, HistorySemanticQuery, HistorySemanticResult, HistorySource } from '../../api/history';
import { ScriptProject } from './project';
import { nodeAt } from './navigation';
import { syntaxSource } from './parsed-source';

/** 原文之外填空白，保留中文、CRLF 与 UTF-16 坐标。 */
interface ScriptView { readonly text: string; readonly extension: string; readonly ranges: readonly { start: number; end: number }[] }

/** 只提取 SFC 顶层脚本，模板、样式、注释和自定义块不参与 TS 推断。 */
export function historyScript(text: string, language: string): ScriptView | undefined {
  if (language !== 'vue') return { text, extension: '', ranges: [{ start: 0, end: text.length }] };
  const ranges: { start: number; end: number }[] = [];
  let extension = '.js', offset = 0;
  const tag = /<!--|\{\{|<\/?([a-z][\w.-]*)\b(?:"[^"]*"|'[^']*'|[^'">])*>/gi;
  while (offset < text.length) {
    tag.lastIndex = offset;
    const match = tag.exec(text);
    if (!match) break;
    offset = tag.lastIndex;
    if (match[0] === '<!--') { const end = text.indexOf('-->', offset); offset = end < 0 ? text.length : end + 3; continue; }
    if (match[0] === '{{') { const end = text.indexOf('}}', offset); offset = end < 0 ? text.length : end + 2; continue; }
    const name = match[1]!.toLowerCase();
    if (match[0].startsWith('</') || /\/\s*>$/.test(match[0])) continue;
    // 脚本和样式按原始文本闭合；模板嵌套仍按同名标签计数。
    const closing = name === 'template' ? /<!--|\{\{|<\/?template\b(?:"[^"]*"|'[^']*'|[^'">])*>/gi : new RegExp(`</${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*>`, 'gi');
    closing.lastIndex = offset;
    let depth = 1, end: RegExpExecArray | null = null;
    while ((end = closing.exec(text))) {
      if (end[0] === '<!--' || end[0] === '{{') {
        const marker = end[0] === '<!--' ? '-->' : '}}', stop = text.indexOf(marker, closing.lastIndex);
        closing.lastIndex = stop < 0 ? text.length : stop + marker.length; continue;
      }
      depth += end[0].startsWith('</') ? -1 : /\/\s*>$/.test(end[0]) ? 0 : 1;
      if (!depth) break;
    }
    if (!end) break;
    const attributes = new Map([...match[0].slice(name.length + 1, -1).matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)].map((part) => [part[1]!.toLowerCase(), part[2] ?? part[3] ?? part[4] ?? '']));
    if (name === 'script' && !attributes.has('src')) {
      const kind = (attributes.get('lang') ?? 'js').toLowerCase();
      if (!['js', 'jsx', 'ts', 'tsx', 'javascript', 'typescript'].includes(kind)) return undefined;
      if (kind === 'ts' || kind === 'typescript') extension = '.ts';
      else if (kind === 'tsx' || kind === 'jsx') extension = '.' + kind;
      ranges.push({ start: offset, end: end.index });
    }
    offset = closing.lastIndex;
  }
  if (!ranges.length) return undefined;
  let padded = '', previous = 0;
  for (const range of ranges) { padded += text.slice(previous, range.start).replace(/[^\r\n]/g, ' ') + text.slice(range.start, range.end); previous = range.end; }
  padded += text.slice(previous).replace(/[^\r\n]/g, ' ');
  return { text: padded, extension, ranges };
}

/** 服务只保留最近两份图，重型编译器始终留在工作线程。 */
const services = new Map<ts.Program, { service: ts.LanguageService; weight: number }>();

/** 复用历史图和语言服务，行内提示、悬浮与导航不借用当前源码。 */
async function queryHistory<T>(reader: WorkspaceReader, request: LanguageRequest, source: HistorySource, settings: ScriptSettings,
  range: { start: number; end: number }, focused: boolean, provide: (service: ts.LanguageService, uri: string, view: ScriptView) => T): Promise<T | undefined> {
  if (request.document.text.length > 2_000_000 || request.cancellation.isCancellationRequested) return undefined;
  const view = historyScript(request.document.text, request.document.languageId);
  if (!view || !view.ranges.some((item) => item.start <= range.end && item.end >= range.start)) return undefined;
  const uri = source.file + view.extension;
  if (focused) {
    const selected = nodeAt(syntaxSource(uri, view.text), request.offset);
    if (!ts.isIdentifier(selected) && !ts.isPrivateIdentifier(selected) && !ts.isStringLiteralLike(selected) && !ts.isNumericLiteral(selected)
      && selected.kind !== ts.SyntaxKind.ThisKeyword && selected.kind !== ts.SyntaxKind.SuperKeyword) return undefined;
  }
  const document = { ...request.document, uri, text: view.text };
  const project = new ScriptProject(reader, { ...request, document }, settings);
  // 任意导入都可能扩展模块或全局类型，完整依赖图仍沿用文件预算与缓存。
  const result = await project.create(uri);
  if (!result || request.cancellation.isCancellationRequested) return undefined;
  let cached = services.get(result.program);
  if (!cached) {
    const weight = [...project.sources.values()].reduce((total, source) => total + source.text.length, 0);
    cached = { service: project.languageService(), weight };
    services.set(result.program, cached);
  } else { services.delete(result.program); services.set(result.program, cached); }
  try {
    const value = provide(cached.service, uri, view);
    return request.cancellation.isCancellationRequested ? undefined : value;
  } finally {
    while (services.size > 2 || [...services.values()].reduce((sum, value) => sum + value.weight, 0) > 8_000_000) {
      const first = services.keys().next().value!;
      services.get(first)!.service.dispose(); services.delete(first);
    }
  }
}

/** 使用官方行内提示规则，保留原始 UTF-16 偏移。 */
export async function historyHints(reader: WorkspaceReader, request: LanguageRequest, query: HistoryHintQuery, settings: ScriptSettings): Promise<readonly HistoryHint[]> {
  return await queryHistory(reader, request, query.source, settings, query, false, (service, uri, view) => {
    const hints = service.provideInlayHints(uri, { start: query.start, length: Math.max(0, query.end - query.start) },
      query.preferences[view.extension === '.js' || view.extension === '.jsx' || request.document.languageId.startsWith('javascript') ? 'javascript' : 'typescript']);
    return hints.filter((hint) => view.ranges.some((range) => hint.position >= range.start && hint.position <= range.end)).map((hint): HistoryHint => ({
      offset: hint.position, text: hint.text, kind: hint.kind === ts.InlayHintKind.Parameter ? 'parameter' : hint.kind === ts.InlayHintKind.Type ? 'type' : 'enum',
      ...(hint.whitespaceBefore !== undefined ? { paddingLeft: hint.whitespaceBefore } : {}),
      ...(hint.whitespaceAfter !== undefined ? { paddingRight: hint.whitespaceAfter } : {}),
    }));
  }) ?? [];
}

/** 官方快速信息保留枚举值、签名和注释，定义位置继续由同一语言服务提供。 */
export async function historySemantic(reader: WorkspaceReader, request: LanguageRequest, query: HistorySemanticQuery, settings: ScriptSettings): Promise<HistorySemanticResult> {
  return await queryHistory(reader, request, query.source, settings, { start: request.offset, end: request.offset }, true, (service, uri): HistorySemanticResult => {
    if (query.mode === 'hover') {
      const info = service.getQuickInfoAtPosition(uri, request.offset);
      if (!info) return { definitions: [] };
      const description = [ts.displayPartsToString(info.documentation), ...(info.tags ?? []).map((tag) => '@' + tag.name + ' ' + ts.displayPartsToString(tag.text))].filter(Boolean).join('\n\n');
      return { definitions: [], hover: { title: ts.displayPartsToString(info.displayParts), description,
        range: { start: info.textSpan.start, end: info.textSpan.start + info.textSpan.length } } };
    }
    const info = service.getDefinitionAndBoundSpan(uri, request.offset);
    if (!info) return { definitions: [] };
    return { definitions: (info.definitions ?? []).map((definition) => ({
      uri: definition.fileName === uri ? query.source.file : definition.fileName,
      range: { start: definition.textSpan.start, end: definition.textSpan.start + definition.textSpan.length },
      originRange: { start: info.textSpan.start, end: info.textSpan.start + info.textSpan.length },
    })) };
  }) ?? { definitions: [] };
}
