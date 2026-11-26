import ts from 'typescript';
import type { Completion, ExpressionInfo, LanguageRequest, ScriptDefinitionResolver, TemplateExpression, WorkspaceReader } from '../../api';
import { ScriptProject } from './project';
import type { ScriptOptions } from './project';
import { query, queryContext } from './query';
import type { ScriptDefinition } from './query';
import { queryWxs } from './wxs';
import { completeTemplate, completionSite } from './completion';
import { analyzeTemplate, valueType } from './analysis';
import { evaluate } from './template-values';
import { signatureWxs, checkWxsCalls } from './wxs-calls';
import { directRegistrations, directTemplateDefinition, directTemplateHover, directTemplateNames, directCompletionDetails, registrationSource } from './direct-definition';

/** 提供独立脚本语义端口，语言消费者无需依赖 TypeScript 或 VS Code。 */
export function createScriptResolver(reader: WorkspaceReader, options: (uri: string) => ScriptOptions = () => ({})): ScriptDefinitionResolver {
  const batches = new WeakMap<object, Map<string, ScriptProject>>();
  /** 一次诊断中的多条表达式共用脚本图，不影响后续独立请求的快照。 */
  const projectFor = (request: LanguageRequest, uri = request.document.uri): ScriptProject => {
    const create = () => new ScriptProject(reader, uri === request.document.uri ? request : { ...request, document: { ...request.document, uri } }, options(uri));
    if (!request.analysisScope) return create();
    const projects = batches.get(request.analysisScope) ?? new Map<string, ScriptProject>();
    batches.set(request.analysisScope, projects);
    let project = projects.get(uri);
    if (!project) { project = create(); projects.set(uri, project); }
    return project;
  };
  /** 导航和悬浮共用声明链；同一请求的多个模板调用点共享页面 Program。 */
  async function definitions(request: LanguageRequest, expression: TemplateExpression, hover = false, rename = false, includeSignature = false): Promise<readonly ScriptDefinition[]> {
    const wxs = await queryWxs(reader, request, expression, options(request.document.uri), rename, hover ? 'hover' : 'definition');
    if (wxs) return wxs.definitions;
    const projects = new Map<string, ScriptProject>();
    if (!hover && !rename && !includeSignature && !options(request.document.uri).adapters?.length) {
      const project = projectFor(request);
      projects.set(request.document.uri, project);
      const direct = await directTemplateDefinition(reader, request, expression, options(request.document.uri), project);
      if (direct) return direct;
    }
    const result = new Map<string, ScriptDefinition>();
    const contexts = expression.contexts?.length ? expression.contexts : [{ uri: request.document.uri, scopes: undefined }];
    for (const context of contexts) {
      if (request.cancellation.isCancellationRequested) return [];
      let project = projects.get(context.uri);
      if (!project) {
        project = projectFor(request, context.uri);
        projects.set(context.uri, project);
      }
      for (const definition of await query(project, request, expression, context.scopes, hover, rename, includeSignature)) {
        result.set(`${definition.uri}:${definition.range.start}:${definition.range.end}`, definition);
      }
    }
    return [...result.values()];
  }
  /** 多个调用页面只报告共同可证明的名称错误，参数类型保留全部分支。 */
  async function analyze(request: LanguageRequest, expression: TemplateExpression, mode: 'full' | 'diagnostics' | 'type' = 'full'): Promise<ExpressionInfo | undefined> {
    const contexts = expression.contexts ?? [{ uri: request.document.uri, scopes: undefined }];
    const results: ExpressionInfo[] = [];
    for (const context of contexts) {
      const project = projectFor(request, context.uri);
      const scope = await queryContext(project, request, expression, context.scopes);
      const result = analyzeTemplate(project, request, expression, context.scopes, scope, mode !== 'full', mode !== 'diagnostics',
        mode === 'diagnostics' && !reader.navigation?.active);
      const calls = expression.modules?.length ? await checkWxsCalls(reader, request, expression, options(request.document.uri), scope ? (argument) => valueType(scope.values, evaluate(argument, scope.roots, scope.values, { uri: request.document.uri, offset: expression.range.start, prefix: expression.objectLiteral ? 2 : 1 })) : undefined) : [];
      if (request.cancellation.isCancellationRequested) return undefined;
      if (!result && !calls.length) return undefined;
      results.push(result ? { ...result, diagnostics: [...result.diagnostics, ...calls] } : { type: { kind: 'unknown', display: 'unknown' }, diagnostics: calls, actions: [] });
    }
    if (!results.length) return undefined;
    if (results.length === 1) return results[0];
    const diagnostics = results[0]!.diagnostics.filter((item) => results.every((result) => result.diagnostics.some((other) => other.range.start === item.range.start && other.code === item.code)));
    if (mode === 'diagnostics') return { type: results[0]!.type, diagnostics, actions: [] };
    const actions = results.flatMap((result) => result.actions).filter((action) => diagnostics.some((item) => item.range.start === action.range.start));
    const types = [...new Map(results.map((result) => [result.type.display, result.type])).values()];
    return { type: types.length === 1 ? types[0]! : { kind: 'unknown' as const, display: types.map((type) => type.display).join(' | '), alternatives: types }, diagnostics, actions };
  }
  /** 名称诊断和参数类型共用遍历，每个表达式独立核对取消与位置。 */
  async function batch<T>(request: LanguageRequest, expressions: readonly TemplateExpression[], mode: 'diagnostics' | 'type', select: (info: ExpressionInfo) => T): Promise<(T | undefined)[]> {
    const results: (T | undefined)[] = [];
    for (const expression of expressions) {
      if (request.cancellation.isCancellationRequested || request.checkpoint && !await request.checkpoint(request.cancellation)) return [];
      const info = await analyze({ ...request, offset: expression.range.start }, expression, mode);
      results.push(info && select(info));
    }
    return request.cancellation.isCancellationRequested ? [] : results;
  }
  return {
    /** 已注册页面的空提示属于本页结论，不触发无关模板反查。 */
    async hasContext(request) {
      if (/\.wxml$/i.test(request.document.uri)) for (const suffix of ['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs']) {
        if (request.cancellation.isCancellationRequested) return false;
        const uri = request.document.uri.replace(/\.wxml$/i, suffix);
        const document = await reader.read(uri);
        if (document) {
          if (document.text.length <= 2_000_000 && directRegistrations(registrationSource(uri, document.text)).length) return true;
          break;
        }
      }
      const project = projectFor(request);
      const context = await queryContext(project, request, { text: '', range: { start: 0, end: 0 }, bindings: [] });
      return !!context?.registrations.length && !project.cancelled;
    },
    /** 依赖名称仅做语法解析，不为提取模板建立整个页面类型图。 */
    expressionNames: async (request, expression) => (await import('./expression-names')).expressionNames(request, expression),
    /** 调用提示只解析实际 WXS 模块及其导出链。 */
    callSignature: async (request, expression) => signatureWxs(reader, request, expression, options(request.document.uri)),
    /** 内联诊断仍落在当前 WXML 的原始坐标。 */
    wxsDiagnostics: async (request, modules) => (await import('./wxs-checks')).diagnoseWxs(reader, request, modules, options(request.document.uri)),
    /** 路由静态求值共享已有脚本图和配置适配。 */
    routeQueries: async (request, all) => (await import('./routes')).routeQueries(reader, request, options(request.document.uri), all),
    /** 配置与页面查询各自使用目标文件所属的解析设置。 */
    routeManifest: async (request, uri) => (await import('./routes')).routeManifest(reader, request, uri, options(uri)),
    /** 参数声明只输出完整图中可确认的静态字段。 */
    pageQuery: async (request, uri) => (await import('./routes')).pageQuery(reader, request, uri, options(uri)),
    /** 组件实例不执行页面代码，静态选择器由脚本端口提供。 */
    instanceAccess: async (request) => (await import('./instances')).instanceAccess(reader, request, options(request.document.uri)),
    /** 诊断共享当前 Program，不按选择器重复解析脚本。 */
    instanceQueries: async (request, members) => (await import('./instances')).instanceQueries(reader, request, options(request.document.uri), members),
    /** 消费模板先按模块链筛选，再由实例提供器核对函数身份。 */
    instanceTemplates: async (request, owner) => (await import('./instances')).instanceTemplates(reader, request, owner, options(request.document.uri)),
    /** dataset 查询只解析脚本，事件节点和模板值由模板模块确认。 */
    datasetAccess: async (request) => (await import('./dataset')).datasetAccess(reader, request, options(request.document.uri)),
    /** 静态使用扫描限定真实处理函数及其捕获事件参数的回调。 */
    datasetUses: async (request, handler) => (await import('./dataset')).datasetUses(reader, request, handler, options(request.document.uri)),
    /** 注册修改使用与补全相同的静态配置和框架规则。 */
    registerComponent: async (request, name, reference) => (await import('./config-edits')).registerComponent(reader, request, name, reference, options(request.document.uri)),
    /** 组件提取只在用户确认名称后分析父级方法表。 */
    extractComponentParent: async (request, name, reference, handlers) => (await import('./refactor')).extractComponentParent(reader, request, name, reference, handlers, options(request.document.uri)),
    /** 提取上下文只在生成组件时读取，不增加普通模板查询成本。 */
    componentExtractionScope: async (request) => (await import('./refactor')).componentExtractionScope(reader, request, options(request.document.uri)),
    analyze,
    /** 批量检查共享页面摘要，每个表达式保留自己的源码位置和调用作用域。 */
    diagnoseExpressions: (request, expressions) => batch(request, expressions, 'diagnostics', (info) => info.diagnostics),
    /** 参数校验只传可用类型，已有名称错误时保留已检查状态。 */
    expressionTypes: (request, expressions) => batch(request, expressions, 'type', (info) => info.diagnostics.length ? null : info.type),
    /** 导航不泄露仅供参数校验使用的签名数据。 */
    async resolve(request, expression) {
      return (await definitions(request, expression)).map(({ signature: _signature, ...definition }) => definition);
    },
    /** 重命名使用暴露字段，保留方法别名背后函数的原始名称。 */
    symbols: async (request, expression) => definitions(request, expression, false, true),
    /** 模块成员优先处理，普通字段沿真实调用上下文合并候选。 */
    async complete(request, expression) {
      const wxs = await queryWxs(reader, request, expression, options(request.document.uri), false, 'completion');
      if (wxs) return wxs.completions;
      const result = new Map<string, Completion>();
      const contexts = expression.contexts ?? [{ uri: request.document.uri, scopes: undefined }];
      /** 选中项重新核对快照，只计算对应名称的类型和说明。 */
      const withDetails = (items: readonly Completion[]): readonly Completion[] => !request.deferCompletionDetails ? items : items.map((item) => ({ ...item, resolve: async (cancellation) => {
        if (cancellation.isCancellationRequested) return undefined;
        const current = { ...request, cancellation, deferCompletionDetails: false };
        const direct = await directCompletionDetails(reader, current, expression, item.label, options(request.document.uri));
        if (direct) return direct;
        const selected: Completion[] = [];
        for (const context of contexts) selected.push(...await completeTemplate(projectFor(current, context.uri), current, expression, context.scopes, item.label));
        if (cancellation.isCancellationRequested || !selected.length) return undefined;
        return { detail: [...new Set(selected.map((entry) => entry.detail))].join(' | '), documentation: [...new Set(selected.map((entry) => entry.documentation).filter(Boolean))].join('\n') };
      } }));
      const site = request.deferCompletionDetails && completionSite(request, expression);
      if (site && (ts.isIdentifier(site.node) || ts.isPropertyAccessExpression(site.node))) {
        const names = await directTemplateNames(reader, request, expression, options(request.document.uri));
        if (names) {
          const candidates: Completion[] = names.filter((name) => name.startsWith(site.prefix) && /^[$\p{ID_Start}_][$\p{ID_Continue}]*$/u.test(name)).map((name) => ({ label: name, kind: 'value', detail: '模板字段', documentation: '', insertText: name, range: site.range }));
          for (const module of expression.modules ?? []) if (module.name.startsWith(site.prefix)) candidates.push({ label: module.name, kind: 'value', detail: 'WXS 模块', documentation: '当前模板声明的 WXS 模块。', insertText: module.name, range: site.range });
          return withDetails(candidates);
        }
      }
      for (const context of contexts) {
        if (request.cancellation.isCancellationRequested) return [];
        const project = projectFor(request, context.uri);
        for (const item of await completeTemplate(project, request, expression, context.scopes)) {
          const previous = result.get(item.label);
          result.set(item.label, previous ? { ...previous, detail: [...new Set([previous.detail, item.detail])].join(' | '), documentation: [...new Set([previous.documentation, item.documentation])].filter(Boolean).join('\n') } : item);
        }
      }
      return withDetails([...result.values()]);
    },
    /** 只返回已解析的函数实现签名。 */
    async signature(request, expression) { return (await definitions(request, expression, false, false, true)).flatMap((item) => item.signature ? [item.signature] : []); },
    /** 脚本中的普通名称及静态事件名均可作为重命名起点。 */
    scriptSymbols: async (request) => (await import('./rename')).scriptSymbols(reader, request, options(request.document.uri)),
    /** 原生脚本重命名与小程序静态字段使用同一读取快照。 */
    rename: async (request, targets, newName) => (await import('./rename')).renameScript(reader, request, targets, newName, options(request.document.uri)),
    /** 引用查找沿用现有字段遍历，并通过原生语言服务保持别名关系。 */
    async references(request, targets, includeDeclaration) {
      return (await (await import('./rename')).renameScript(reader, request, targets, '', options(request.document.uri), includeDeclaration)).map(({ uri, range, version }) => ({ uri, range, ...(version === undefined ? {} : { version }) }));
    },
    /** 显式类型与原声明注释共同展示，多个调用页面的结果按文本去重。 */
    async hover(request, expression) {
      const wxs = await queryWxs(reader, request, expression, options(request.document.uri), false, 'hover');
      if (wxs) return wxs.hover;
      if (!options(request.document.uri).adapters?.length) {
        const direct = await directTemplateHover(reader, request, expression, options(request.document.uri));
        if (direct !== undefined) return direct ?? undefined;
      }
      const result = await definitions(request, expression, true);
      const descriptions = [...new Set(result.map((definition) => definition.description).filter((description): description is string => !!description))];
      const types = [...new Set(result.map((definition) => definition.type).filter((type): type is string => !!type))];
      const range = result[0]?.originRange;
      return (descriptions.length || types.length) && range && !request.cancellation.isCancellationRequested
        ? { title: request.document.text.slice(range.start, range.end), ...(types.length ? { type: types.join(' | ') } : {}), description: descriptions.join('\n\n'), range } : undefined;
    },
  };
}
