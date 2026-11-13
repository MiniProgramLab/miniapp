import type { LanguageRequest, WorkspaceReader } from './api';
import type { ScriptSettings } from './api/compute';
import type { HistoryHintQuery, HistorySemanticQuery, HistorySource } from './api/history';
import { createProjectFileResolver } from './resolution';

/** 编译器候选可能含裸百分号，逐段解码有效转义并保留原始文件名。 */
function historyPath(path: string): string {
  return path.replace(/(?:%[\da-f]{2})+/gi, (part) => {
    try { return decodeURIComponent(part); } catch { return part; }
  }).replace(/^\/([a-z]:\/)/i, '$1');
}

/** 同一 Git 状态复用读取域，仓库与版本之间保持隔离。 */
export function createHistoryServices(reader: WorkspaceReader, settings: (uri: string) => ScriptSettings) {
  const domains = new Map<string, { reader: WorkspaceReader; target(uri: string): string | undefined }>();
  /** 悬浮、导航和行内提示共用有界历史读取域。 */
  const domain = (source: HistorySource) => {
    const original = new URL(source.uri);
    const data = JSON.parse(decodeURIComponent(original.search.slice(1))) as { path: string; ref: string };
    const options = settings(source.file), library = options.libraryUri && new URL('./', options.libraryUri).href;
    const key = JSON.stringify([source.root, original.host, data.ref, source.generation, library]);
    let history = domains.get(key);
    if (!history) {
      /** 工程源码与配置只读同一版本，标准库和已安装依赖沿用本机声明。 */
      const target = (uri: string): string | undefined => {
        if (uri.includes('/node_modules/') || library && uri.startsWith(library)) return uri;
        const root = source.root.replace(/\/$/, '');
        if (uri !== root && !uri.startsWith(root + '/')) return undefined;
        const file = new URL(uri), path = historyPath(file.pathname);
        const result = new URL(original);
        result.pathname = file.pathname;
        result.search = encodeURIComponent(JSON.stringify({ ...data, path, miniappSnapshot: source.generation }));
        return result.href;
      };
      const snapshot: WorkspaceReader = {
        root: () => source.root,
        read: (uri) => { const path = target(uri); return path ? reader.read(path) : Promise.resolve(undefined); },
        ...(reader.findFiles ? { async findFiles(uri: string, pattern: string, limit: number, scope?: { readonly root: string }) {
          const path = target(uri), root = target(scope?.root ?? source.root);
          if (!path || !root) return [];
          // 枚举与读取使用同一 Git 版本，返回编译器使用的源码 URI。
          const files = await reader.findFiles!(path, pattern, limit, { root });
          return files.map((value) => { const file = new URL(source.file); file.pathname = new URL(value).pathname; file.search = ''; file.hash = ''; return file.href; });
        } } : {}),
        ...(reader.revision ? { revision: (uri: string) => { const path = target(uri); return path ? reader.revision!(path) : 'outside-history'; } } : {}),
      };
      history = { reader: { ...snapshot, fileResolver: (uri, cancellation) => createProjectFileResolver(snapshot, uri, cancellation) }, target };
      domains.set(key, history);
      while (domains.size > 4) domains.delete(domains.keys().next().value!);
    } else { domains.delete(key); domains.set(key, history); }
    return { ...history, options };
  };
  return {
    /** 只在编辑器实际请求时建立语义图。 */
    async hints(request: LanguageRequest, query: HistoryHintQuery) {
      if (request.cancellation.isCancellationRequested) return [];
      const current = domain(query.source);
      const { historyHints } = await import('./languages/typescript/history-hints');
      return historyHints(current.reader, request, query, current.options);
    },
    /** 跳转目标必须映射回同一历史版本，禁止落到同名工作区源码。 */
    async semantic(request: LanguageRequest, query: HistorySemanticQuery) {
      if (request.cancellation.isCancellationRequested) return { definitions: [] };
      const current = domain(query.source);
      const { historySemantic } = await import('./languages/typescript/history-hints');
      const result = await historySemantic(current.reader, request, query, current.options);
      return { ...result, definitions: result.definitions.flatMap((definition) => {
        const uri = current.target(definition.uri);
        return uri ? [{ ...definition, uri }] : [];
      }) };
    },
  };
}

/** 兼容已有行内提示计算端口，完整能力使用共享服务工厂。 */
export function createHistoryHintService(reader: WorkspaceReader, settings: (uri: string) => ScriptSettings) {
  return createHistoryServices(reader, settings).hints;
}
