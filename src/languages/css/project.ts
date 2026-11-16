import type { Definition, LanguageRequest, ProjectFileResolver, TextRange, WorkspaceReader, WorkspaceText } from '../../api';
import { parseStylesheet, symbolName } from './parser';
import { declarationOf } from './preview';
import { styleSymbols, styleDeclarationSymbol } from './symbol-index';
import { baseName, dialectOf, isLocalReference, joinUri, parentUri } from './uri';
import type { CssOptions, Dialect, ImportEdge, StyleIndex, StyleLookupContext, StyleSymbol, SymbolReference } from './types';

/** 一次请求的样式图，文件读取、图边、循环集合和预算均按请求隔离。 */
export class StyleProject {
  private readonly texts = new Map<string, Promise<WorkspaceText | undefined>>();
  private readonly indexes = new Map<string, StyleIndex>();
  private readonly edges = new Map<ImportEdge, Promise<readonly StyleIndex[]>>();
  /** 已解析的边记录真实来路，@use/@forward 的模块边界不会被反向查询跨越。 */
  private readonly resolvedImports = new Map<string, { index: StyleIndex; edge: ImportEdge }[]>();
  /** 仅缺少声明时发现导入者，同次查询的多个变量共用扫描结果。 */
  private readonly incoming = new Map<string, Promise<readonly { index: StyleIndex; edge: ImportEdge }[]>>();
  private readonly importSources = new Map<string, StyleIndex | undefined>();
  private readonly maxFiles: number;
  private readonly maxDepth: number;
  private readonly workspaceRoot: string;
  private sourceRoot: Promise<string> | undefined;
  private bytes = 0;
  private exhausted = false;
  private readonly files: ProjectFileResolver | undefined;

  /** 文件读取通过端口注入，内存测试与真实编辑器使用相同解析流程。 */
  constructor(private readonly reader: WorkspaceReader, readonly request: LanguageRequest, private readonly options: CssOptions = {},
    private readonly onImport?: (index: StyleIndex, edge: ImportEdge, targets: readonly StyleIndex[]) => void) {
    this.files = reader.fileResolver?.(request.document.uri, request.cancellation);
    this.maxFiles = Number.isFinite(options.maxFiles) ? Math.max(1, Math.min(2000, options.maxFiles!)) : 300;
    this.maxDepth = Number.isFinite(options.maxDepth) ? Math.max(0, Math.min(64, Math.floor(options.maxDepth!))) : 12;
    this.workspaceRoot = reader.root(request.document.uri) ?? parentUri(request.document.uri);
    this.texts.set(request.document.uri, Promise.resolve({ text: request.document.text, version: request.document.version }));
  }

  /** 请求取消后不再访问文件或生成结果。 */
  private get cancelled(): boolean {
    return this.request.cancellation.isCancellationRequested;
  }

  /** 悬浮据此标记受限上下文，不能把部分候选宣称为完整结果。 */
  get complete(): boolean {
    return !this.cancelled && !this.exhausted;
  }

  /** 深层导入停止前记录原因，提取功能据此拒绝不完整编辑。 */
  private follow(index: StyleIndex, depth: number): boolean {
    if (!this.maxDepth || depth < this.maxDepth || !index.imports.length) return true;
    this.exhausted = true;
    this.reader.navigation?.record({ code: 'budget', message: `样式引用链达到 ${this.maxDepth} 层上限，可调整 css.maxDepth。`, uri: index.uri });
    return false;
  }

  /** 对缺失文件同样缓存，限制路径探测次数与文本总量。 */
  private async read(uri: string): Promise<WorkspaceText | undefined> {
    if (this.cancelled) return undefined;
    if (!this.texts.has(uri)) {
      if (this.texts.size >= this.maxFiles * 12 + 64) { this.exhausted = true; this.reader.navigation?.record({ code: 'budget', message: '样式路径探测达到上限，后续引用未检查。', uri }); return undefined; }
      this.texts.set(uri, this.reader.read(uri).then((value) => {
        if (!value || this.cancelled) return undefined;
        if (value.text.length > 2_000_000 || this.bytes + value.text.length > 8_000_000) { this.exhausted = true; this.reader.navigation?.record({ code: 'budget', message: '样式文本超过单文件或总量上限，后续引用未检查。', uri }); return undefined; }
        this.bytes += value.text.length;
        return value;
      }));
    }
    return this.texts.get(uri);
  }

  /** 按需索引实际访问的样式文件，禁止扫描整个工作区。 */
  async index(uri: string): Promise<StyleIndex | undefined> {
    if (this.cancelled) return undefined;
    if (this.indexes.has(uri)) return this.indexes.get(uri);
    if (this.indexes.size >= this.maxFiles) { this.exhausted = true; this.reader.navigation?.record({ code: 'budget', message: `样式图达到 ${this.maxFiles} 份文件上限，可检查 css.maxFiles。`, uri }); return undefined; }
    const content = await this.read(uri);
    if (!content || this.cancelled || content.text.length > 2_000_000) return undefined;
    const language = uri === this.request.document.uri ? this.request.document.languageId : undefined;
    const dialect = language && ['css', 'wxss', 'scss', 'less'].includes(language) ? language as Dialect : dialectOf(uri);
    const index = parseStylesheet(uri, content, dialect);
    this.indexes.set(uri, index);
    return index;
  }

  /** 寻找最近的小程序入口，显式配置优先且不会执行配置脚本。 */
  private root(): Promise<string> {
    this.sourceRoot ??= this.findRoot();
    return this.sourceRoot;
  }

  /** 向上搜索在所属工作区终止，避免借用相邻项目的全局样式。 */
  private async findRoot(): Promise<string> {
    if (this.options.sourceRoot) return joinUri(this.workspaceRoot, this.options.sourceRoot.replace(/^\//, ''));
    let directory = parentUri(this.request.document.uri);
    for (let depth = 0; depth < 40 && !this.cancelled; depth++) {
      for (const name of ['app.json', 'app.config.ts', 'app.config.js']) {
        if (await this.read(joinUri(directory, name))) return directory;
      }
      if (directory.replace(/\/$/, '') === this.workspaceRoot.replace(/\/$/, '')) break;
      const parent = parentUri(directory);
      if (parent === directory) break;
      directory = parent;
    }
    return this.workspaceRoot;
  }

  /** 解析文件、Sass partial 和目录入口；各候选均需实际存在。 */
  private async candidates(base: string, from: string): Promise<readonly StyleIndex[]> {
    const dialect = dialectOf(from);
    const name = baseName(base);
    const directory = parentUri(base);
    const explicit = /\.(?:css|wxss|scss|less)$/.test(name);
    const extensions = dialect === 'scss' ? ['.scss', '.css'] : dialect === 'less' ? ['.less', '.css'] : [`.${dialect}`];
    const direct = explicit ? [base] : extensions.map((extension) => base + extension);
    if (dialect === 'scss') direct.push(...(explicit ? [joinUri(directory, '_' + name)] : extensions.map((extension) => joinUri(directory, '_' + name + extension))));
    const found: StyleIndex[] = [];
    for (const uri of new Set(direct)) {
      const value = await this.index(uri);
      if (value) found.push(value);
    }
    if (found.length || explicit) return found;
    for (const extension of extensions) {
      for (const file of dialect === 'scss' ? [`_index${extension}`, `index${extension}`] : [`index${extension}`]) {
        const value = await this.index(joinUri(base, file));
        if (value) found.push(value);
      }
    }
    return found;
  }

  /** 同一条导入边只解析一次，远程 URL 和动态路径直接忽略。 */
  async targets(index: StyleIndex, edge: ImportEdge): Promise<readonly StyleIndex[]> {
    if (!this.edges.has(edge)) {
      const resolved = this.resolve(index, edge);
      this.edges.set(edge, resolved.then((targets) => {
        for (const target of targets) {
          const incoming = this.resolvedImports.get(target.uri) ?? [];
          incoming.push({ index, edge });
          this.resolvedImports.set(target.uri, incoming);
        }
        this.onImport?.(index, edge, targets);
        return targets;
      }));
    }
    return this.edges.get(edge)!;
  }

  /** 独立打开传统 Sass/Less 子文件时，沿真实导入边恢复外层环境。 */
  importers(index: StyleIndex): Promise<readonly { index: StyleIndex; edge: ImportEdge }[]> {
    if (!this.incoming.has(index.uri)) this.incoming.set(index.uri, this.findImporters(index));
    return this.incoming.get(index.uri)!;
  }

  /** 优先检查相邻及祖先目录，找不到入口时才进行有界工作区发现。 */
  private async findImporters(target: StyleIndex): Promise<readonly { index: StyleIndex; edge: ImportEdge }[]> {
    const root = this.workspaceRoot.replace(/\/$/, '');
    if (!target.uri.startsWith(root + '/') || this.cancelled) return [];
    const result: { index: StyleIndex; edge: ImportEdge }[] = [];
    const inspected = new Set<string>();
    /** 没有传统导入的文件不建立语法树，不按文件名猜测变量来源。 */
    const inspect = async (uris: readonly string[]): Promise<void> => {
      for (const uri of uris) {
        if (this.cancelled || inspected.has(uri) || uri === target.uri || !uri.startsWith(root + '/') || dialectOf(uri) !== target.dialect) continue;
        inspected.add(uri);
        if (!this.importSources.has(uri)) {
          if (this.importSources.size >= this.maxFiles) {
            this.exhausted = true;
            this.reader.navigation?.record({ code: 'budget', message: '样式导入上下文查找达到文件预算，剩余入口未检查。', uri: target.uri });
            break;
          }
          const content = await this.read(uri);
          this.importSources.set(uri, content?.text.includes('@import') ? parseStylesheet(uri, content) : undefined);
        }
        const source = this.importSources.get(uri);
        if (!source) continue;
        for (const edge of source.imports) {
          if (edge.kind !== 'import') continue;
          if ((await this.targets(source, edge)).some((item) => item.uri === target.uri)) result.push({ index: source, edge });
        }
        if (inspected.size % 8 === 0 && this.request.checkpoint && !await this.request.checkpoint(this.request.cancellation)) return;
      }
    };
    let directory = parentUri(target.uri);
    for (let depth = 0; depth < 40 && !this.cancelled; depth++) {
      const entries = await this.reader.entries?.(directory);
      const files = entries ? entries.filter((item) => item.kind === 'file' && /\.(?:scss|less)$/i.test(item.name)).map((item) => joinUri(directory, item.name))
        : await this.reader.findFiles?.(target.uri, '*.{scss,less}', this.maxFiles + 1, { root: directory }) ?? [];
      await inspect(files);
      if (result.length || directory.replace(/\/$/, '') === root || this.importSources.size >= this.maxFiles) break;
      const parent = parentUri(directory);
      if (parent === directory || !parent.startsWith(root)) break;
      directory = parent;
    }
    if (!result.length && !this.cancelled && this.importSources.size < this.maxFiles) {
      const files = await this.reader.findFiles?.(target.uri, '**/*.{scss,less}', this.maxFiles + 1) ?? [];
      await inspect(files);
    }
    return this.cancelled ? [] : result;
  }

  /** 路径按相对文件、配置搜索目录的顺序解析，不做全库猜测。 */
  private async resolve(index: StyleIndex, edge: ImportEdge): Promise<readonly StyleIndex[]> {
    if (this.cancelled || !isLocalReference(edge.reference) && !this.files) return [];
    const roots = !isLocalReference(edge.reference) ? [] : edge.reference.startsWith('/') ? [await this.root()] : [parentUri(index.uri), ...(this.options.includePaths ?? []).map((value) => joinUri(this.workspaceRoot, value))];
    const reference = edge.reference.replace(/^\//, '');
    const original = roots.map((root) => joinUri(root, reference));
    const configured = await this.files?.candidates(edge.reference, index.uri, 'style') ?? [];
    const candidates = this.options.sourceRoot || this.options.includePaths?.length ? [...original, ...configured] : [...configured, ...original];
    for (const candidate of new Set(candidates)) {
      const found = await this.candidates(candidate, index.uri);
      if (found.length) return found;
    }
    this.reader.navigation?.record({ code: 'missing', message: `样式导入 ${edge.reference} 未找到对应源码。`, uri: index.uri });
    return [];
  }

  /** WXML 仅从同名样式和所属小程序 app 样式建立类名可见图。 */
  async templateRoots(includeGlobal = true): Promise<readonly StyleIndex[]> {
    const uri = this.request.document.uri;
    if (!/\.wxml$/i.test(new URL(uri).pathname)) return [];
    const base = uri.replace(/\.wxml$/i, '');
    const global = includeGlobal ? joinUri(await this.root(), 'app') : undefined;
    const result: StyleIndex[] = [];
    for (const candidate of new Set([base, ...global ? [global] : []])) {
      for (const extension of ['.wxss', '.scss', '.less', '.css']) {
        const index = await this.index(candidate + extension);
        if (index) result.push(index);
      }
    }
    return result;
  }

  /** 完整样式依赖保留局部与全局传播路径，缺失引用不能静默跳过。 */
  async extractionStyles(includeGlobal = true) {
    const classes = new Set<string>(), issues = new Set<string>();
    const files = new Map<string, { uri: string; text: string; version?: number; selectors: readonly string[]; local: boolean }>();
    const base = this.request.document.uri.replace(/\.wxml$/i, '');
    const visited = new Set<string>();
    /** 相同文件允许同时由全局和局部导入，二次访问升级归属而不重复解析。 */
    const visit = async (index: StyleIndex, local: boolean, depth = 0): Promise<void> => {
      const key = index.uri + ':' + local;
      if (visited.has(key) || this.cancelled) return;
      visited.add(key);
      if (visited.size > this.maxFiles * 2) { this.exhausted = true; return; }
      const selectors = index.selectors.map((range) => index.text.slice(range.start, range.end));
      if (selectors.some((selector) => /[#$@]\{/.test(selector))) issues.add(`样式 ${index.uri} 包含动态选择器，不能完整枚举外部样式类。`);
      if (selectors.some((selector) => selector.includes('\\'))) issues.add(`样式 ${index.uri} 包含转义选择器，尚不能完整枚举外部样式类。`);
      const balance: string[] = [];
      for (const token of index.tokens) if (token.kind === 'punctuation') {
        if (['{', '(', '['].includes(token.value)) balance.push(token.value);
        else if (['}', ')', ']'].includes(token.value) && balance.pop() !== ({ '}': '{', ')': '(', ']': '[' } as Record<string, string>)[token.value]) issues.add(`样式 ${index.uri} 包含未配对的结构。`);
      }
      if (balance.length) issues.add(`样式 ${index.uri} 包含未闭合的结构。`);
      files.set(index.uri, { uri: index.uri, text: index.text, ...(index.version === undefined ? {} : { version: index.version }), selectors, local: local || files.get(index.uri)?.local === true });
      for (const symbol of index.symbols) if (symbol.kind === 'class') classes.add(symbol.name);
      if (!this.follow(index, depth)) return;
      for (const edge of index.imports) {
        // Sass 内置函数模块不加载用户样式；meta 的样式加载仍需单独分析。
        if (index.dialect === 'scss' && edge.kind !== 'import' && /^sass:(?:math|string|color|list|map|selector)$/.test(edge.reference)) continue;
        const raw = index.tokens.find((token) => token.kind === 'string' && token.value === '' && token.start <= edge.range.start && edge.range.start < token.end);
        if (/[#$@]\{/.test(edge.reference) || raw && /[#$@]\{/.test(index.text.slice(raw.start, raw.end))) { issues.add(`样式 ${index.uri} 包含动态导入。`); continue; }
        if (/^(?:[\w+.-]+:|\/\/)/.test(edge.reference)) { issues.add(`样式 ${index.uri} 引用外部样式，无法完整分析作用域。`); continue; }
        const targets = await this.targets(index, edge);
        if (!targets.length) issues.add(`样式 ${index.uri} 的导入 ${edge.reference} 没有找到完整源码。`);
        for (const target of targets) await visit(target, local, depth + 1);
      }
    };
    for (const root of await this.templateRoots(includeGlobal)) await visit(root, root.uri.replace(/\.(?:wxss|scss|less|css)$/i, '') === base);
    if (this.exhausted) issues.add('样式图达到解析预算，不能生成缺少依赖的组件提取。');
    if (this.cancelled) issues.add('样式依赖分析已取消。');
    return { classes: [...classes], files: [...files.values()], issues: [...issues] };
  }

  /** 将声明转换为公共定义契约，打开文档携带版本号。 */
  private definition(index: StyleIndex, symbol: StyleSymbol, originRange: TextRange): Definition {
    return { uri: index.uri, range: symbol.range, originRange, ...(index.version !== undefined ? { version: index.version } : {}) };
  }

  /** 导航与补全共用静态导入遍历、取消信号及文件预算。 */
  private async visit(roots: readonly StyleIndex[], inspect: (index: StyleIndex) => void): Promise<void> {
    const visited = new Set<string>();
    const queue = roots.map((index) => ({ index, depth: 0 }));
    const queued = new Set(roots.map((index) => index.uri));
    // 按层访问，多条导入路径取最短距离，循环依赖只处理一次。
    for (let offset = 0; offset < queue.length && !this.cancelled; offset++) {
      const { index, depth } = queue[offset]!;
      if (visited.has(index.uri)) continue;
      if (visited.size >= this.maxFiles) { this.exhausted = true; return; }
      visited.add(index.uri);
      inspect(index);
      if (!this.follow(index, depth)) continue;
      for (const edge of index.imports) for (const target of await this.targets(index, edge)) if (!queued.has(target.uri)) {
        queued.add(target.uri); queue.push({ index: target, depth: depth + 1 });
      }
    }
  }

  /** 类和 CSS 自定义属性跨所有静态导入可见，多处声明保留全部候选。 */
  async collect(roots: readonly StyleIndex[], reference: SymbolReference): Promise<readonly Definition[]> {
    const result: Definition[] = [];
    await this.visit(roots, (index) => {
      for (const symbol of index.symbols) {
        if (symbol.kind === reference.kind && symbol.name === reference.name) result.push(this.definition(index, symbol, reference.range));
      }
    });
    return this.unique(result);
  }

  /** 只保存可见类名和首个声明文件，替换范围由当前输入位置决定。 */
  async classCatalog() {
    const classes = new Map<string, string>();
    await this.visit(await this.templateRoots(), (index) => {
      for (const symbol of index.symbols) {
        if (symbol.kind === 'class' && !classes.has(symbol.name)) classes.set(symbol.name, index.uri);
      }
    });
    return { classes, complete: !this.exhausted && !this.cancelled && (!this.files || this.files.dependencies !== undefined), dependencies: this.files?.dependencies ?? [] };
  }

  /** 查询模块出口，@use 的成员不会自动变为当前模块的公开成员。 */
  private async exported(index: StyleIndex, reference: SymbolReference, seen: Set<string>, publicOnly: boolean, depth = 1): Promise<readonly Definition[]> {
    const key = `${index.uri}:${reference.kind}:${reference.name}:${publicOnly}`;
    if (seen.has(key) || seen.size >= this.maxFiles || this.cancelled || publicOnly && /^[_-]/.test(reference.name)) return [];
    seen.add(key);
    const local = styleSymbols(index, reference.kind, reference.name).filter((symbol) => symbol.scope.start === 0);
    const imported = index.imports.filter((edge) => edge.scope.start === 0 && edge.kind === 'import');
    const declarations = [...local.map((symbol) => ({ offset: symbol.range.start, symbol })), ...imported.map((edge) => ({ offset: edge.range.start, edge }))].sort((left, right) => right.offset - left.offset);
    for (const declaration of declarations) {
      if ('symbol' in declaration) return [this.definition(index, declaration.symbol, reference.range)];
      if (!this.follow(index, depth)) return [];
      const found: Definition[] = [];
      for (const target of await this.targets(index, declaration.edge)) found.push(...await this.exported(target, reference, seen, publicOnly, depth + 1));
      if (found.length) return found;
    }
    const result: Definition[] = [];
    for (const edge of [...index.imports].reverse()) {
      if (edge.kind !== 'forward' || edge.scope.start !== 0) continue;
      if (!this.follow(index, depth)) return [];
      if (edge.prefix && !reference.name.startsWith(symbolName(edge.prefix, index.dialect))) continue;
      // show/hide 针对转发后的公开名称匹配，随后再去掉转发前缀。
      const member = `${reference.kind === 'variable' ? '$' : ''}${reference.name}`;
      if (edge.hide?.includes(member) || edge.show && !edge.show.includes(member)) continue;
      const name = edge.prefix ? reference.name.slice(edge.prefix.length) : reference.name;
      for (const target of await this.targets(index, edge)) {
        result.push(...await this.exported(target, { ...reference, name }, seen, publicOnly || edge.kind === 'forward', depth + 1));
      }
    }
    return result;
  }

  /** 按词法作用域和导入位置查找变量、混入及函数。 */
  async resolveSymbol(index: StyleIndex, reference: SymbolReference, offset = this.request.offset, globalOffset = offset): Promise<readonly Definition[]> {
    if (reference.kind === 'class' || reference.kind === 'custom-property') return this.collect([index], reference);
    const visible = (scope: TextRange): boolean => scope.start <= offset && offset <= scope.end;
    const local = reference.namespace ? [] : styleSymbols(index, reference.kind, reference.name).filter((symbol) => visible(symbol.scope) && (index.dialect === 'less' || symbol.range.start <= (symbol.scope.start === 0 ? globalOffset : offset)));
    const edges = index.imports.filter((edge) => edge.kind !== 'forward' && visible(edge.scope) && (index.dialect === 'less' || edge.range.start <= (edge.scope.start === 0 ? globalOffset : offset)) && (edge.kind === 'use' ? edge.namespace === (reference.namespace ?? '*') : !reference.namespace));
    const entries = [...local.map((symbol) => ({ scope: symbol.scope, offset: symbol.range.start, symbol })), ...edges.map((edge) => ({ scope: edge.scope, offset: edge.range.start, edge }))]
      .sort((left, right) => right.scope.start - left.scope.start || right.offset - left.offset);
    for (const entry of entries) {
      if ('symbol' in entry) return [this.definition(index, entry.symbol, reference.range)];
      const result: Definition[] = [];
      for (const target of await this.targets(index, entry.edge)) result.push(...await this.exported(target, reference, new Set(), entry.edge.kind === 'use'));
      if (result.length) return this.unique(result);
    }
    return [];
  }

  /** 本地和正向导入优先，缺少变量时才沿传统导入者恢复作用域。 */
  async resolveContextualSymbol(index: StyleIndex, reference: SymbolReference, offset = this.request.offset, context: StyleLookupContext = {}, ancestors = new Set<string>()): Promise<readonly Definition[]> {
    if (this.cancelled || ancestors.has(index.uri)) return [];
    if (ancestors.size >= (this.maxDepth || 64)) {
      this.exhausted = true;
      this.reader.navigation?.record({ code: 'budget', message: '样式导入上下文达到层数上限，后续入口未检查。', uri: index.uri });
      return [];
    }
    const seen = new Set(ancestors).add(index.uri);
    const local = await this.resolveSymbol(index, reference, offset, context.globalOffset ?? offset);
    if (context.environment) {
      if (local.some((definition) => definition.uri === index.uri && (styleDeclarationSymbol(index, definition.range.start, definition.range.end)?.scope.start ?? 0) > 0)) return local;
      const globals = await this.resolveSymbol(context.environment.index, reference, 0, context.environment.offset);
      if (globals.length) return globals;
    }
    if (local.length || reference.kind !== 'variable' || reference.namespace) return local;
    const deferred = context.deferred || [...styleSymbols(index, 'mixin'), ...styleSymbols(index, 'function')].some((symbol) => {
      if (symbol.range.start >= offset) return false;
      const body = declarationOf(index, symbol).body;
      return body !== undefined && body.start <= offset && offset <= body.end;
    });
    // 延迟执行的正文可引用后面声明的全局变量，局部声明仍按当前位置查找。
    if (deferred && context.globalOffset === undefined) {
      const globals = await this.resolveSymbol(index, reference, offset, index.text.length);
      if (globals.length) return globals;
    }
    const inherited: Definition[] = [];
    const known = this.resolvedImports.get(index.uri) ?? [];
    /** 保持原始引用范围，父文件偏移只决定可见声明，不影响 ⌘ 单击的完整范围。 */
    const inherit = async (parent: { index: StyleIndex; edge: ImportEdge }): Promise<void> => {
      if (parent.edge.kind !== 'import') return;
      const parentOffset = deferred && parent.edge.scope.start === 0 ? parent.index.text.length : parent.edge.range.start - 1;
      inherited.push(...await this.resolveContextualSymbol(parent.index, reference, parentOffset, {}, seen));
    };
    for (const parent of [...known]) await inherit(parent);
    if (!inherited.length && seen.has(this.request.document.uri) && !known.some((parent) => parent.edge.kind !== 'import')) {
      for (const parent of await this.importers(index)) await inherit(parent);
    }
    return this.unique(inherited);
  }

  /** 菱形导入只返回同一原始位置一次；取消后不交付部分结果。 */
  private unique(definitions: readonly Definition[]): readonly Definition[] {
    if (this.cancelled) return [];
    return [...new Map(definitions.map((item) => [`${item.uri}:${item.range.start}:${item.range.end}`, item])).values()];
  }
}
