import type { Definition, FileReference, LanguagePlugin, LanguageRequest, StyleClassResolver, WorkspaceDependency, WorkspaceReader } from '../../api';
import { clearStylesheetCache, parseStylesheet, referenceAt } from './parser';
import { StyleProject } from './project';
import { provideStyleHover } from './hover';
import type { CssOptions } from './types';

/** CSS 模块对外只暴露插件入口及模板需要的最小类名解析端口。 */
export interface CssModule {
  readonly plugin: LanguagePlugin;
  readonly classes: StyleClassResolver;
  /** 关联文件操作读取同一份样式语法索引。 */
  references(request: LanguageRequest): readonly FileReference[];
}

/** 由组合入口注入文件读取和配置，不依赖其他语言模块。 */
export function createCssModule(reader: WorkspaceReader, options: (uri: string) => CssOptions = () => ({})): CssModule {
  /** 缓存只保留类名和来源，样式、缺失候选或配置修订改变后重新遍历。 */
  const catalogs = new Map<string, { classes: ReadonlyMap<string, string>; dependencies: readonly WorkspaceDependency[] }>();
  /** WXML 的类名前缀不影响同名样式和全局样式的可见范围。 */
  async function visibleClasses(request: LanguageRequest) {
    const uri = request.document.uri, settings = options(uri);
    const key = JSON.stringify([uri, reader.root(uri), settings.sourceRoot, settings.includePaths, settings.maxDepth, settings.maxFiles]);
    const revision = reader.revision;
    const build = () => new StyleProject(reader, request, settings).classCatalog();
    if (!revision || !reader.capture || reader.navigation?.active) return (await build()).classes;
    const cached = catalogs.get(key);
    if (cached && cached.dependencies.every((item) => revision(item.uri) === item.revision)) {
      catalogs.delete(key); catalogs.set(key, cached);
      return cached.classes;
    }
    const { value, dependencies } = await reader.capture(build);
    const observed = [...dependencies, ...value.dependencies];
    if (value.complete && value.classes.size <= 12000 && observed.length <= 4096 && observed.every((item) => revision(item.uri) === item.revision)) {
      catalogs.delete(key); catalogs.set(key, { classes: value.classes, dependencies: observed });
      while (catalogs.size > 16) catalogs.delete(catalogs.keys().next().value!);
    }
    return value.classes;
  }
  /** 导入路径跳到文件，成员引用则继续穿透至原始声明。 */
  const definition = async (request: LanguageRequest): Promise<readonly Definition[]> => {
    const project = new StyleProject(reader, request, options(request.document.uri));
    const index = await project.index(request.document.uri);
    if (!index) return [];
    const edge = index.imports.find((item) => request.offset >= item.range.start && request.offset <= item.range.end);
    if (edge) return (await project.targets(index, edge)).map((target) => ({ uri: target.uri, range: { start: 0, end: 0 }, originRange: edge.range }));
    const reference = referenceAt(index, request.offset);
    return reference ? project.resolveContextualSymbol(index, reference) : [];
  };
  return {
    references(request) {
      const index = parseStylesheet(request.document.uri, request.document);
      return index.imports.map((edge) => ({ reference: edge.reference, range: edge.range, kind: 'style',
        extensions: ['.scss', '.less', '.css', '.wxss', '/index.scss', '/_index.scss'],
        ...(edge.implicitNamespace ? { implicitNamespace: edge.namespace } : {}) }));
    },
    plugin: {
      id: 'miniprogramlab.css', displayName: 'CSS 引用链语言支持', languages: ['css', 'wxss', 'scss', 'less'],
      /** 标准 CSS 的高亮和基础补全继续由编辑器内置能力提供。 */
      setup({ subscriptions }) {
        subscriptions.add({ dispose() { catalogs.clear(); clearStylesheetCache(); } });
        return { definition: { provide: definition }, hover: { provide: (request) => provideStyleHover(reader, request, options(request.document.uri)) } };
      },
    },
    classes: {
      /** 组件提取请求完整图与选择器，不复用可接受部分结果的导航遍历。 */
      extractionStyles: (request, includeGlobal) => new StyleProject(reader, request, options(request.document.uri)).extractionStyles(includeGlobal),
      /** 模板传入完整类名，CSS 模块负责样式根和引用链解析。 */
      async resolveClass(request, name, range) {
        const project = new StyleProject(reader, request, options(request.document.uri));
        return project.collect(await project.templateRoots(), { name, kind: 'class', range });
      },
      /** 补全与定位使用相同文件图，支持嵌套类名和未保存样式。 */
      async completeClass(request, prefix, range) {
        if (request.cancellation.isCancellationRequested) return [];
        const classes = await visibleClasses(request);
        if (request.cancellation.isCancellationRequested) return [];
        return [...classes].filter(([name]) => name.startsWith(prefix)).sort(([left], [right]) => left.localeCompare(right))
          .map(([name, uri]) => ({ label: name, kind: 'value' as const, detail: '样式类名', documentation: `样式文件：${uri}`, insertText: name, range }));
      },
    },
  };
}
