import ts from 'typescript';
import type { WorkspaceReader } from '../../api';
import { createParseCache } from '../../core/parse-cache';

/** 用语法树定位开头的静态导入区，依赖名称、顺序和三斜线指令仍由官方扫描器读取。 */
export function scanSourceImports(source: ts.SourceFile): ts.PreProcessedFileInfo {
  let end = 0;
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) break;
    // 仅在明确的字符串模块名后截断，导入赋值和带属性的声明可能继续跨行读取。
    if (!statement.moduleSpecifier || !ts.isStringLiteral(statement.moduleSpecifier) || statement.attributes) break;
    end = statement.end;
  }
  // 正文可能含延迟导入、重导出、CommonJS、AMD、模块扩充或转义关键字时，扫描整份原文。
  if (/(?:import|require|define|declare|from)\b|\\u/.test(source.text.slice(end))) return ts.preProcessFile(source.text, true, true);
  if (end) return ts.preProcessFile(source.text.slice(0, end), true, true);
  // 纯声明或普通脚本也可以通过文件头的 reference 指令引入依赖。
  return ts.preProcessFile(source.text, false);
}

/** 统计节点并补齐父指针，语法导航无需先建立类型检查器。 */
function nodes(source: ts.SourceFile): number {
  const queue: ts.Node[] = [source];
  let count = 0;
  while (queue.length) {
    const node = queue.pop()!; count++;
    ts.forEachChild(node, (child) => { (child as { parent: ts.Node }).parent = node; queue.push(child); });
    for (const comment of (node as ts.Node & { readonly jsDoc?: readonly ts.JSDoc[] }).jsDoc ?? []) {
      (comment as { parent: ts.Node }).parent = node; queue.push(comment);
    }
  }
  return count;
}

/** 官方注册表的每次获取都有对应释放，回收不修改旧 Program 的节点。 */
interface ParsedSource {
  readonly source: ts.SourceFile;
  readonly registry?: ts.DocumentRegistry;
  readonly options: ts.CompilerOptions;
  readonly kind: ts.ScriptKind | undefined;
  readonly weight: number;
}

/** 每个读取域独立持有注册表，不把虚拟工作区的同名文件混为一份。 */
function createSourceStore() {
  const registries = new Map<string, ts.DocumentRegistry>();
  // 已有 Program 可能仍持有从解析缓存淘汰的树。只保留弱引用，沿用原有强缓存预算。
  const retained = new Map<string, { source: WeakRef<ts.SourceFile>; weight: number }>();
  const cache = createParseCache<ParsedSource>({
    maxEntries: 256, maxCharacters: 8_000_000, maxFileCharacters: 2_000_000, maxWeight: 400_000,
    weight: ({ weight }) => weight,
    release: ({ source, registry, options, kind }) => registry?.releaseDocument(source.fileName, options, kind),
  });
  let version = 0;
  return {
    /** 类型上下文独立建立，文本及兼容的解析设置共用 SourceFile。 */
    read(uri: string, text: string, options: ts.CompilerOptions, mode: ts.JSDocParsingMode, kind?: ts.ScriptKind): ts.SourceFile {
      const registryKey = mode + ':' + kind;
      let registry = registries.get(registryKey);
      if (!registry) registries.set(registryKey, registry = ts.createDocumentRegistry(true, '', mode));
      const current = registry;
      // 解析继续支持最新语法，发射和类型设置仍由各 Program 掌握。
      const settings = { ...options, target: ts.ScriptTarget.Latest };
      const key = JSON.stringify([mode, kind, current.getKeyForCompilationSettings(settings)]);
      return cache.read({ uri, text, mode: key }, () => {
        const identity = uri + '\0' + key;
        const old = retained.get(identity);
        const live = old?.source.deref();
        if (old && live?.text === text) {
          retained.delete(identity); retained.set(identity, old);
          return { source: live, options: settings, kind, weight: old.weight };
        }
        const source = current.acquireDocument(uri, settings, ts.ScriptSnapshot.fromString(text), String(++version), kind,
          { languageVersion: ts.ScriptTarget.Latest, jsDocParsingMode: mode });
        const weight = nodes(source);
        retained.delete(identity); retained.set(identity, { source: new WeakRef(source), weight });
        if (retained.size > 1024) retained.delete(retained.keys().next().value!);
        return { source, registry: current, options: settings, kind, weight };
      }).source;
    },
  };
}

/** 读取域释放后，注册表与语法快照可一起回收。 */
const stores = new WeakMap<object, ReturnType<typeof createSourceStore>>();

/** TS、JS、WXS 的项目建图统一复用所属读取域的解析结果。 */
export function programSource(reader: WorkspaceReader, uri: string, text: string, options: ts.CompilerOptions, mode: ts.JSDocParsingMode, kind?: ts.ScriptKind): ts.SourceFile {
  const domain = reader.revision ?? reader;
  let store = stores.get(domain);
  if (!store) stores.set(domain, store = createSourceStore());
  return store.read(uri, text, options, mode, kind);
}

/** 不进入类型检查器的语法视图单独保留父指针，避免共享可变语义状态。 */
const syntax = createParseCache<ts.SourceFile>({
  maxEntries: 256, maxCharacters: 4_000_000, maxFileCharacters: 2_000_000, maxWeight: 200_000,
  weight: nodes,
});

/** 注册定位与内嵌表达式按原文和脚本种类复用只读语法树。 */
export function syntaxSource(uri: string, text: string, kind?: ts.ScriptKind, variant = ''): ts.SourceFile {
  return syntax.read({ uri, text, mode: JSON.stringify([kind, variant]) }, () => ts.createSourceFile(uri, text, ts.ScriptTarget.Latest, true, kind));
}
