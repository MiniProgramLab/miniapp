import type { Cancellation, LanguageRequest, LanguageResult, NavigationStep, ProjectFileResolver, ProjectPathQuery, ScriptDefinitionResolver, TemplateContext, TemplateExpression, TemplateScope, WorkspaceDependency, WorkspaceReader, WorkspaceText } from '../../api';
import { attribute, localBindings, ownerAt, templateData, templateLinks, templateNodes } from './template-document';
import type { TemplateNode } from './template-document';
import { nameDiagnosticBatchSize } from './checks';

/** 工作区反向模板索引的读取预算。 */
export interface TemplateOptions {
  readonly maxFiles?: number;
}

/** 一份模板快照及其中的结构和已解析引用。 */
interface TemplateDocument extends WorkspaceText {
  readonly uri: string;
  /** 编辑生成新文档，位置摘要随旧快照一起回收。 */
  scopes?: { positions: Map<number, TemplateScope>; weight: number };
  readonly links: readonly TemplateNode[];
  readonly definitions: ReadonlyMap<string, TemplateNode[]>;
  readonly imports: string[];
  readonly includes: { readonly target: string; readonly node: TemplateNode }[];
}

/** 一条静态调用边指向调用文件和对应标签。 */
interface TemplateCall {
  readonly document: TemplateDocument;
  readonly node: TemplateNode;
  readonly transfer: boolean;
}

/** 路径查询按来源去重，调用边仍保留每个标签的位置。 */
interface TemplateReference {
  readonly document: TemplateDocument;
  readonly node: TemplateNode;
  readonly query: ProjectPathQuery;
  readonly key: string;
}

/** 无扩展名的模板引用使用 WXML 扩展名。 */
function templateUri(candidate: string): string {
  return /\.wxml$/i.test(candidate) ? candidate : candidate + '.wxml';
}

/** 按静态名称索引定义，调用标签只检查自身及直接导入文件。 */
function namedTemplates(text: string, links: readonly TemplateNode[]): ReadonlyMap<string, TemplateNode[]> {
  const result = new Map<string, TemplateNode[]>();
  for (const node of links) {
    if (node.tag.name !== 'template') continue;
    const name = attribute(text, node, 'name');
    if (name === undefined) continue;
    const matches = result.get(name);
    if (matches) matches.push(node);
    else result.set(name, [node]);
  }
  return result;
}

/** 已核验的反向调用图只保存快照，文件或目录修订变化时重新收集边。 */
interface CachedTemplateIndex {
  readonly key: string;
  readonly seed: string;
  readonly complete: boolean;
  /** 文件数截断不妨碍更新已知文件；文本或调用边被截断时须重建。 */
  readonly editable: boolean;
  /** 建图期间的预算和错误，索引命中时原样交给检查报告。 */
  readonly issues: readonly NavigationStep[];
  readonly edgeCount: number;
  readonly documents: ReadonlyMap<string, TemplateDocument | undefined>;
  readonly incoming: ReadonlyMap<string, TemplateCall[]>;
  readonly dependencies: readonly import('../../api').WorkspaceDependency[];
  readonly candidates: ReadonlyMap<string, readonly string[]>;
  readonly pathDependencies: readonly WorkspaceDependency[];
  readonly weight: number;
}
const indexes = new WeakMap<NonNullable<WorkspaceReader['revision']>, CachedTemplateIndex[]>();
/** 并发请求合并调用图，各调用者独立取消。 */
interface TemplateBuild { callers: Set<Cancellation>; promise: Promise<TemplateProject> }
const pendingIndexes = new WeakMap<NonNullable<WorkspaceReader['revision']>, Map<string, TemplateBuild>>();

/** 请求级模板引用图，只沿真实 include 和 template 调用追踪上下文。 */
class TemplateProject {
  private readonly documents = new Map<string, TemplateDocument | undefined>();
  /** 建图时保留入口的真实草稿版本或磁盘无版本状态。 */
  private readonly source: WorkspaceText;
  private readonly maxFiles: number;
  private bytes = 0;
  private incomplete = false;
  private editable = true;
  private edgeCount = 0;
  private paths = 0;
  private readonly incoming = new Map<string, TemplateCall[]>();
  private readonly roots = new Map<string, string>();
  private readonly markers = new Map<string, boolean>();
  private readonly files: ProjectFileResolver | undefined;
  /** 同一来源和引用只保存一组候选，目标的存在性仍按本轮快照核对。 */
  private readonly candidates = new Map<string, readonly string[]>();
  private previousCandidates?: ReadonlyMap<string, readonly string[]>;
  private previous: CachedTemplateIndex | undefined;
  private previousRevisions = new Map<string, string>();
  private snapshot: CachedTemplateIndex | undefined;

  /** 当前文档快照始终优先于文件系统或编辑器的后续内容。 */
  constructor(private readonly reader: WorkspaceReader, private readonly request: LanguageRequest, private readonly settings: TemplateOptions, private readonly shared = false) {
    this.source = request.document.unversioned ? { text: request.document.text } : request.document;
    this.files = reader.fileResolver?.(request.document.uri, request.cancellation);
    this.maxFiles = Number.isFinite(settings.maxFiles) ? Math.max(1, Math.min(2000, settings.maxFiles!)) : 500;
  }

  /** 独立读取快照，草稿优先，未变更文件可复用上一轮内容。 */
  private async snapshotFor(uri: string): Promise<WorkspaceText | undefined> {
    const revision = this.reader.revision?.(uri);
    if (uri === this.request.document.uri) return this.source;
    if (revision !== undefined && this.previousRevisions.get(uri) === revision && this.previous?.documents.has(uri)) {
      const old = this.previous.documents.get(uri);
      if (old || this.previous.editable) return old;
    }
    return this.reader.read(uri);
  }

  /** 按枚举顺序计入文本预算，慢文件不会改变调用者和声明的优先级。 */
  private addDocument(uri: string, snapshot: WorkspaceText | undefined): TemplateDocument | undefined {
    if (this.request.cancellation.isCancellationRequested) return undefined;
    if (!snapshot || snapshot.text.length > 2_000_000 || this.bytes + snapshot.text.length > 8_000_000) {
      if (snapshot) { this.incomplete = true; this.editable = false; this.reader.navigation?.record({ code: 'budget', message: '模板文本超过单文件或总量上限，未继续展开。', uri }); }
      this.documents.set(uri, undefined);
      return undefined;
    }
    this.bytes += snapshot.text.length;
    const previous = this.previous?.documents.get(uri);
    const unchanged = previous?.text === snapshot.text ? previous : undefined;
    const document = this.document(uri, snapshot, unchanged);
    this.documents.set(uri, document);
    return document;
  }

  /** 新快照独享已解析引用，复用语法时不修改旧图。 */
  private document(uri: string, snapshot: WorkspaceText, unchanged?: TemplateDocument): TemplateDocument {
    const links = unchanged?.links ?? templateLinks(snapshot.text);
    const definitions = unchanged?.definitions ?? namedTemplates(snapshot.text, links);
    return { ...snapshot, uri, links, definitions, imports: [], includes: [] };
  }

  /** 引用链中发现的目标仍按原顺序探测，缺失结果也占用文件预算。 */
  private async read(uri: string): Promise<TemplateDocument | undefined> {
    if (this.request.cancellation.isCancellationRequested) return undefined;
    if (this.documents.has(uri)) return this.documents.get(uri);
    if (this.documents.size >= this.maxFiles) { this.incomplete = true; this.reader.navigation?.record({ code: 'budget', message: `模板图达到 ${this.maxFiles} 份文件上限，调用上下文可能不完整；可检查 wxml.maxTemplateFiles。`, uri }); return undefined; }
    return this.addDocument(uri, await this.snapshotFor(uri));
  }

  /** 从最近 app 标记识别小程序根目录，目录探测在请求内复用。 */
  private async sourceRoot(uri: string): Promise<string | undefined> {
    const root = this.reader.root(uri)?.replace(/\/$/, '');
    if (!root) return undefined;
    let current = new URL('./', uri).toString().replace(/\/$/, '');
    const visited: string[] = [];
    let result = root;
    for (let depth = 0; depth < 40 && (current === root || current.startsWith(root + '/')); depth++) {
      if (this.request.cancellation.isCancellationRequested) return undefined;
      const cached = this.roots.get(current);
      if (cached) { result = cached; break; }
      visited.push(current);
      let marker = this.markers.get(current);
      if (marker === undefined && this.markers.size < this.maxFiles * 4) {
        marker = false;
        for (const name of ['app.json', 'app.config.ts', 'app.config.js']) {
          if (await this.reader.read(`${current}/${name}`)) { marker = true; break; }
        }
        this.markers.set(current, marker);
      }
      if (marker) { result = current; break; }
      if (current === root) break;
      current = new URL('../', current + '/').toString().replace(/\/$/, '');
    }
    for (const directory of visited) this.roots.set(directory, result);
    return result;
  }

  /** 裸引用的本地目标已读入时，可跳过排在它之后的包入口。 */
  private reference(document: TemplateDocument, node: TemplateNode): TemplateReference | undefined {
    const path = attribute(document.text, node, 'src');
    if (!path || /^(?:[\w+.-]+:|\/\/)/.test(path) || /[?#]/.test(path)) return undefined;
    if (path.startsWith('/') && !this.reader.root(document.uri)) return undefined;
    const relative = /^[./]/.test(path) ? undefined : new URL(path, document.uri).href;
    const query: ProjectPathQuery = { reference: path, from: document.uri,
      ...(relative && this.documents.get(templateUri(relative)) ? { knownCandidate: relative } : {}) };
    return { document, node, query, key: JSON.stringify([document.uri, path, query.knownCandidate]) };
  }

  /** 高优先级候选命中后结束，绝对路径只在兜底时探测小程序根。 */
  private async target({ document, query, key }: TemplateReference, discovered: TemplateDocument[]): Promise<string | undefined> {
    /** 新读入的模板排到下一轮，保留文件与预算的遍历顺序。 */
    const probe = async (candidate: string): Promise<string | undefined> => {
      const uri = templateUri(candidate);
      if (this.documents.has(uri)) return this.documents.get(uri)?.uri;
      const result = await this.read(uri);
      if (result) discovered.push(result);
      return result?.uri;
    };
    for (const candidate of this.candidates.get(key) ?? []) {
      const target = await probe(candidate);
      if (target) return target;
    }
    const path = query.reference;
    if (!path.startsWith('/')) return probe(new URL(path, document.uri).href);
    const root = await this.sourceRoot(document.uri);
    if (root) return probe(new URL(path.slice(1), root.replace(/\/$/, '') + '/').href);
    return undefined;
  }

  /** 批量核对配置路径，文件读取和调用边仍按源码顺序处理。 */
  private async resolveReferences(batch: TemplateReference[], discovered: TemplateDocument[]): Promise<void> {
    const pending = new Map<string, ProjectPathQuery>();
    for (const { key, query } of batch) {
      const cached = this.candidates.get(key) ?? this.previousCandidates?.get(key);
      if (cached) this.candidates.set(key, cached);
      else pending.set(key, query);
    }
    const queries = [...pending.values()];
    if (queries.length && this.files?.candidatesBatch) {
      const groups = await this.files.candidatesBatch(queries, 'component');
      let index = 0;
      for (const key of pending.keys()) this.candidates.set(key, groups[index++] ?? []);
    } else {
      for (const [key, item] of pending) {
        if (this.request.cancellation.isCancellationRequested) return;
        this.candidates.set(key, await this.files?.candidates(item.reference, item.from, 'component', item.knownCandidate) ?? []);
      }
    }
    for (const item of batch) {
      if (this.request.cancellation.isCancellationRequested) return;
      const target = await this.target(item, discovered);
      if (!target) continue;
      if (item.node.tag.name === 'import') item.document.imports.push(target);
      else item.document.includes.push({ target, node: item.node });
    }
  }

  /** 查询直接读取共享快照，受限图保留入口和预算说明。 */
  private adopt(snapshot: CachedTemplateIndex): void {
    this.snapshot = snapshot;
    this.incomplete = !snapshot.complete;
    for (const issue of snapshot.issues) this.reader.navigation?.record(issue);
    if (this.incomplete && !snapshot.issues.some((issue) => issue.code === 'budget')) this.reader.navigation?.record({ code: 'budget', message: '复用的模板调用图仍受解析预算限制。', uri: this.request.document.uri });
  }

  /** 工作区共享调用关系，编辑时仅重新读取和解析变化文件。 */
  private async index(): Promise<void> {
    const { revision, navigation } = this.reader;
    if (!revision || !this.reader.capture || navigation?.active && !navigation.issuesOnly) return this.buildIndex();
    const root = this.reader.root(this.request.document.uri);
    const key = JSON.stringify([root, this.maxFiles]);
    const entries = indexes.get(revision) ?? [];
    const cached = entries.find((item) => item.key === key && item.complete) ?? entries.find((item) => item.key === key && item.seed === this.request.document.uri);
    /** 当前缓冲区须与图中的快照一致，其他调用者的旧版本不能替代草稿。 */
    const usable = (item: CachedTemplateIndex): boolean => {
      const own = item.documents.get(this.request.document.uri);
      return (item.complete || item.seed === this.request.document.uri) && own?.text === this.source.text && own.version === this.source.version
        && item.dependencies.every((dependency) => revision(dependency.uri) === dependency.revision);
    };
    if (cached && usable(cached)) { this.adopt(cached); return; }
    this.previous = cached;
    if (!this.shared) {
      const pending = pendingIndexes.get(revision) ?? new Map<string, TemplateBuild>();
      pendingIndexes.set(revision, pending);
      let running = pending.get(key);
      if (!running || [...running.callers].every((caller) => caller.isCancellationRequested)) {
        const callers = new Set<Cancellation>();
        const cancellation = { get isCancellationRequested() { return [...callers].every((caller) => caller.isCancellationRequested); } };
        const project = new TemplateProject(this.reader, { ...this.request, cancellation }, this.settings, true);
        const promise = Promise.resolve().then(async () => { await project.index(); return project; }).finally(() => { if (pending.get(key)?.promise === promise) pending.delete(key); });
        running = { callers, promise }; pending.set(key, running);
      }
      running.callers.add(this.request.cancellation);
      try {
        const project = await running.promise;
        if (this.request.cancellation.isCancellationRequested) return;
        if (project.snapshot && usable(project.snapshot)) { this.adopt(project.snapshot); return; }
        this.previous = project.snapshot ?? cached;
      } finally { running.callers.delete(this.request.cancellation); }
    }
    const previous = this.previous;
    /** 配置解析也可能报告预算，存下原因才能在检查时复用结果。 */
    const build = async () => {
      if (root) revision(root);
      if ((!this.files || this.files.dependencies !== undefined) && previous?.seed === this.request.document.uri
        && previous.pathDependencies.every((item) => revision(item.uri) === item.revision)) {
        if (root && previous.editable && await this.updateDocuments(previous, revision)) {
          this.previousCandidates = previous.candidates;
          for (const issue of previous.issues) navigation?.record(issue);
          return;
        }
        // 完整重建时重新探测曾报告问题的配置路径。
        if (!previous.issues.length) this.previousCandidates = previous.candidates;
      }
      this.previousRevisions = new Map(previous?.dependencies.map((item) => [item.uri, item.revision]));
      await this.buildIndex();
    };
    const { value: issues, dependencies: observed } = await this.reader.capture(async () => {
      if (navigation?.issuesOnly !== undefined) return (await navigation.capture(build, 'issues')).steps;
      await build();
      return [];
    });
    const dependencies = new Map(observed.map((item) => [item.uri, item.revision]));
    const pathDependencies = new Map<string, WorkspaceDependency>();
    const reused = this.previousCandidates ? this.previous!.pathDependencies : [];
    for (const item of [...reused, ...this.files?.dependencies ?? []]) {
      pathDependencies.set(item.uri, item);
      if (!dependencies.has(item.uri)) dependencies.set(item.uri, item.revision);
    }
    if (this.request.cancellation.isCancellationRequested || [...dependencies].some(([uri, version]) => revision(uri) !== version)) { this.incoming.clear(); return; }
    const snapshot: CachedTemplateIndex = { key, seed: this.request.document.uri, issues, complete: !this.incomplete, editable: this.editable, edgeCount: this.edgeCount,
      documents: this.documents, incoming: this.incoming, dependencies: [...dependencies].map(([uri, revision]) => ({ uri, revision })),
      candidates: this.candidates, pathDependencies: [...pathDependencies.values()], weight: this.bytes };
    this.adopt(snapshot);
    const current = (indexes.get(revision) ?? []).filter((item) => item.key !== key || !snapshot.complete && !item.complete && item.seed !== snapshot.seed);
    current.push(snapshot);
    while (current.length > 4 || current.reduce((total, item) => total + item.weight, 0) > 8_000_000) current.shift();
    indexes.set(revision, current);
  }

  /** 文件枚举只建立调用关系，不将未引用页面的同名脚本成员作为候选。 */
  private async buildIndex(): Promise<void> {
    if (this.request.cancellation.isCancellationRequested) return;
    const checkpoint = this.request.checkpoint;
    // 宿主搜索与入口草稿解析可重叠，入口仍最先占用文件和文本预算。
    const [files] = await Promise.all([
      this.reader.findFiles?.(this.request.document.uri, '**/*.wxml', this.maxFiles + 1) ?? [],
      this.read(this.request.document.uri),
    ]);
    if (this.request.cancellation.isCancellationRequested) return;
    const pending = [...new Set(files.slice(0, this.maxFiles))].filter((uri) => !this.documents.has(uri));
    const count = Math.min(this.maxFiles - this.documents.size, pending.length);
    if (files.length > this.maxFiles || pending.length > count) {
      this.incomplete = true;
      this.reader.navigation?.record({ code: 'budget', message: `模板图达到 ${this.maxFiles} 份文件上限，调用上下文可能不完整；可检查 wxml.maxTemplateFiles。`, uri: pending[count] ?? files[this.maxFiles]! });
    }
    // 限制在途快照数量，远程文件可并发读取，预算仍按枚举顺序结算。
    const batchSize = 16;
    for (let start = 0; start < count; start += batchSize) {
      if (this.request.cancellation.isCancellationRequested || checkpoint && !await checkpoint(this.request.cancellation)) return;
      const batch = pending.slice(start, Math.min(start + batchSize, count));
      const snapshots = await Promise.all(batch.map((uri) => this.snapshotFor(uri)));
      for (const [index, uri] of batch.entries()) this.addDocument(uri, snapshots[index]);
    }
    // 先处理枚举文件，再依次展开新发现的模板；每批最多传输 32 条路径。
    let sources = [...this.documents.values()];
    while (sources.length) {
      const discovered: TemplateDocument[] = [];
      let batch: TemplateReference[] = [];
      for (const document of sources) {
        if (this.request.cancellation.isCancellationRequested || checkpoint && !await checkpoint(this.request.cancellation)) return;
        if (!document) continue;
        for (const node of document.links) {
          if (node.tag.name !== 'import' && node.tag.name !== 'include') continue;
          const reference = this.reference(document, node);
          if (reference) batch.push(reference);
          if (batch.length === 32) {
            await this.resolveReferences(batch, discovered);
            if (this.request.cancellation.isCancellationRequested) return;
            batch = [];
          }
        }
      }
      if (batch.length) await this.resolveReferences(batch, discovered);
      sources = discovered;
    }
    // 反向边只索引一次，递归追踪不重复扫描所有文件中的调用标签。
    for (const document of this.documents.values()) {
      if (checkpoint && !await checkpoint(this.request.cancellation)) return;
      if (!document || this.request.cancellation.isCancellationRequested) continue;
      if (!this.collectEdges(document)) {
        this.incomplete = true; this.editable = false;
        this.reader.navigation?.record({ code: 'budget', message: '模板调用边达到一万条上限，调用上下文可能不完整。', uri: document.uri });
        return;
      }
    }
  }

  /** 普通内容编辑只替换变更文件及受其定义影响的直接调用边。 */
  private async updateDocuments(previous: CachedTemplateIndex, revision: NonNullable<WorkspaceReader['revision']>): Promise<boolean> {
    const changed = new Set<string>();
    for (const item of previous.dependencies) {
      if (revision(item.uri) === item.revision) continue;
      // 配置、目录、缺失文件或宿主规范化后的非原始 URI 均重新发现。
      if (!previous.documents.get(item.uri)) return false;
      changed.add(item.uri);
    }
    const seed = previous.documents.get(this.request.document.uri);
    if (!seed) return false;
    if (seed.version !== this.source.version || seed.text !== this.source.text) changed.add(seed.uri);
    const updates = new Map<string, TemplateDocument>(), affected = new Set(changed), changedDefinitions = new Set<string>();
    let weight = previous.weight;
    for (const uri of changed) {
      if (this.request.cancellation.isCancellationRequested) return false;
      const old = previous.documents.get(uri)!;
      const snapshot = uri === this.request.document.uri ? this.source : await this.reader.read(uri);
      if (!snapshot || snapshot.text.length > 2_000_000) return false;
      weight += snapshot.text.length - old.text.length;
      const fresh = this.document(uri, snapshot, old.text === snapshot.text ? old : undefined);
      // 新增、删除或改写路径可能改变发现范围和预算，重新按顺序发现文件。
      const references = (doc: TemplateDocument) => doc.links.filter((node) => node.tag.name === 'import' || node.tag.name === 'include');
      const before = references(old), after = references(fresh);
      if (before.length !== after.length) return false;
      const includes = new Map(old.includes.map((item) => [item.node, item.target]));
      for (const [i, node] of after.entries()) {
        const original = before[i]!;
        if (original.tag.name !== node.tag.name || attribute(old.text, original, 'src') !== attribute(fresh.text, node, 'src')) return false;
        const target = includes.get(original);
        if (target) fresh.includes.push({ target, node });
      }
      fresh.imports.push(...old.imports);
      if (fresh.definitions.size !== old.definitions.size || [...fresh.definitions].some(([name, nodes]) => {
        const original = old.definitions.get(name);
        return original?.length !== nodes.length || nodes.some((node, index) => node.tag.start !== original[index]!.tag.start);
      })) changedDefinitions.add(uri);
      updates.set(uri, fresh);
    }
    if (weight > 8_000_000) return false;
    const order = new Map<string, number>();
    for (const [uri, document] of previous.documents) {
      order.set(uri, order.size);
      this.documents.set(uri, updates.get(uri) ?? document);
      if (document?.imports.some((target) => changedDefinitions.has(target))) affected.add(uri);
    }
    this.edgeCount = previous.edgeCount;
    for (const [key, calls] of previous.incoming) {
      if (!calls.some((call) => affected.has(call.document.uri))) { this.incoming.set(key, calls); continue; }
      const kept = calls.filter((call) => !affected.has(call.document.uri));
      this.edgeCount -= calls.length - kept.length;
      if (kept.length) this.incoming.set(key, kept);
    }
    // 共享数组只读，首次写入时复制，再按原文件顺序合并。
    const touched = new Set<string>();
    for (const uri of affected) {
      if (!this.collectEdges(this.documents.get(uri)!, touched)) {
        this.documents.clear(); this.incoming.clear(); this.edgeCount = 0;
        return false;
      }
    }
    for (const key of touched) this.incoming.get(key)!.sort((a, b) => order.get(a.document.uri)! - order.get(b.document.uri)!);
    for (const [key, paths] of previous.candidates) this.candidates.set(key, paths);
    this.bytes = weight;
    this.incomplete = !previous.complete;
    return true;
  }

  /** 单文件的边按源码顺序写入，全量和增量共用同一预算。 */
  private collectEdges(document: TemplateDocument, touched?: Set<string>): boolean {
    for (const include of document.includes) {
      if (this.edgeCount >= 10000) return false;
      this.link(`${include.target}#root`, { document, node: include.node, transfer: false }, touched);
    }
    for (const node of document.links) {
      if (node.tag.name !== 'template') continue;
      for (const target of this.definitions(document, node)) {
        if (this.edgeCount >= 10000) return false;
        this.link(`${target.document.uri}#${target.node.tag.start}`, { document, node, transfer: true }, touched);
      }
    }
    return true;
  }

  /** 为确定的目标记录实际调用边，保留同文件中的不同调用位置。 */
  private link(key: string, call: TemplateCall, touched?: Set<string>): void {
    let incoming = this.incoming.get(key) ?? [];
    if (touched && !touched.has(key)) { incoming = [...incoming]; touched.add(key); }
    incoming.push(call);
    this.incoming.set(key, incoming);
    this.edgeCount++;
  }

  /** import 仅公开目标文件自身定义的模板，不转发其导入的模板。 */
  private definitions(document: TemplateDocument, call: TemplateNode): { document: TemplateDocument; node: TemplateNode }[] {
    const name = attribute(document.text, call, 'is');
    if (name === undefined) return [];
    const candidates = [document, ...document.imports.flatMap((uri) => this.documents.get(uri) ?? [])];
    return candidates.flatMap((target) => (target.definitions.get(name) ?? []).map((node) => ({ document: target, node })));
  }

  /** 记录当前文件中实际可见的循环，带上原始绑定位置与版本。 */
  private scope(document: TemplateDocument, offset: number): TemplateScope {
    const cache = document.scopes ??= { positions: new Map(), weight: 0 };
    const cached = cache.positions.get(offset);
    if (cached) return cached;

    const bindings = localBindings(document.text, templateNodes(document.text), offset);
    const scope = { uri: document.uri, bindings, ...(document.version === undefined ? {} : { version: document.version }) };
    // 按源码长度分配预算，计入绑定对象及其字符串，避免查询位置无限累积。
    const budget = Math.min(65536, document.text.length + 64);
    const weight = bindings.reduce((total, binding) => total + 64 + binding.name.length + (binding.collection?.length ?? 0), 64);
    if (weight <= budget) {
      if (cache.weight + weight > budget) { cache.positions.clear(); cache.weight = 0; }
      cache.positions.set(offset, scope);
      cache.weight += weight;
    }
    return scope;
  }

  /** 反向追踪调用位置；不同页面保留候选，循环模板不会无限展开。 */
  private contexts(document: TemplateDocument, offset: number, seen: ReadonlySet<string>): TemplateContext[] {
    if (this.request.cancellation.isCancellationRequested) return [];
    if (++this.paths > 4000 || seen.size >= 32) { this.reader.navigation?.record({ code: 'budget', message: '模板调用路径超过四千条或三十二层上限，后续上下文未展开。' }); return []; }
    const owner = ownerAt(document.text, document.links, offset);
    const key = `${document.uri}#${owner?.tag.start ?? 'root'}`;
    if (seen.has(key)) { this.reader.navigation?.record({ code: 'cycle', message: '模板引用形成循环，已终止当前循环分支。', uri: document.uri }); return []; }
    const visited = new Set(seen).add(key);
    const local = this.scope(document, offset);
    const result: TemplateContext[] = owner ? [] : [{ uri: document.uri, scopes: [local] }];
    for (const call of (this.snapshot?.incoming ?? this.incoming).get(key) ?? []) {
      if (result.length >= 64) { this.reader.navigation?.record({ code: 'budget', message: '模板调用来源达到六十四个候选上限，后续来源未展开。' }); break; }
      const caller = call.document;
      const transfer: TemplateScope[] = call.transfer ? [{ uri: caller.uri, bindings: [], data: templateData(caller.text, call.node), ...(caller.version === undefined ? {} : { version: caller.version }) }] : [];
      for (const context of this.contexts(caller, call.node.tag.start, visited)) {
        result.push({ ...context, scopes: [...context.scopes, ...transfer, local] });
        if (result.length >= 64) break;
      }
    }
    return result.slice(0, 64);
  }

  /** 给语义端口传递模板上下文，模板模块不解析 TypeScript。 */
  async expression(expression: TemplateExpression): Promise<TemplateExpression> {
    await this.index();
    return this.expressionAt(expression, this.request.offset);
  }

  /** 整批只建立一次调用图；每个表达式独立计算位置和路径预算。 */
  async expressions(expressions: readonly TemplateExpression[]): Promise<TemplateExpression[]> {
    await this.index();
    const result: TemplateExpression[] = [];
    for (const expression of expressions) {
      if (this.request.cancellation.isCancellationRequested || this.request.checkpoint && !await this.request.checkpoint(this.request.cancellation)) return [];
      result.push(this.expressionAt(expression, expression.range.start));
    }
    return result;
  }

  /** 交还异步诊断前核对调用图依赖，防止编辑期间发布旧坐标。 */
  current(): boolean {
    if (this.request.cancellation.isCancellationRequested) return false;
    const revision = this.reader.revision;
    return !revision || !this.reader.capture || !!this.reader.navigation?.active && !this.reader.navigation.issuesOnly
      || !!this.snapshot && this.snapshot.dependencies.every((item) => revision(item.uri) === item.revision);
  }

  /** 在已准备的图中按实际位置提取循环和模板传参。 */
  private expressionAt(expression: TemplateExpression, offset: number): TemplateExpression {
    this.paths = 0;
    const document = (this.snapshot?.documents ?? this.documents).get(this.request.document.uri);
    const contexts = document ? this.contexts(document, offset, new Set()) : [];
    if (!contexts.length) this.reader.navigation?.record({ code: 'context', message: '没有找到当前位置对应的实际页面调用及模板传参，不能借用其他页面的同名字段。', uri: this.request.document.uri });
    else this.reader.navigation?.record({ code: 'context', message: `沿实际模板调用得到 ${contexts.length} 个页面上下文。`, uri: this.request.document.uri });
    const bindings = document ? this.scope(document, offset).bindings : expression.bindings;
    return { ...expression, bindings, contexts };
  }
}

/** 组件注册也沿实际模板调用关系获取使用页面，不根据同名标签猜测。 */
export async function componentContexts(reader: WorkspaceReader, request: LanguageRequest, options: TemplateOptions = {}): Promise<readonly TemplateContext[]> {
  const expression = await new TemplateProject(reader, request, options).expression({ text: '', range: { start: request.offset, end: request.offset }, bindings: [] });
  return expression.contexts ?? [];
}

/** 装饰脚本导航端口，使独立模板可通过调用图继承页面上下文。 */
export function createTemplateResolver(reader: WorkspaceReader, scripts: ScriptDefinitionResolver, options: (uri: string) => TemplateOptions = () => ({})): ScriptDefinitionResolver {
  /** 仅同一批次、同一草稿共享页面判定，文件或目录修订变化时重查。 */
  const pageContexts = new WeakMap<object, { document: LanguageRequest['document']; value: boolean; dependencies: readonly WorkspaceDependency[] }>();
  /** 缓存命中也向当前调用者登记原依赖。 */
  async function pageContext(request: LanguageRequest): Promise<boolean> {
    const { analysisScope, document } = request;
    if (!analysisScope || !reader.capture || !reader.revision) return await scripts.hasContext?.(request) ?? false;
    const cached = pageContexts.get(analysisScope);
    if (cached?.document === document && cached.dependencies.every((item) => reader.revision!(item.uri) === item.revision)) return cached.value;
    const checked = await reader.capture(() => scripts.hasContext?.(request) ?? false);
    if (!request.cancellation.isCancellationRequested) pageContexts.set(analysisScope, { document, ...checked });
    return checked.value;
  }
  /** 按位置区分页面与具名模板，整次检查共用页面上下文结论。 */
  function contextualBatch<T>(check: (request: LanguageRequest, expressions: readonly TemplateExpression[]) => LanguageResult<readonly (T | undefined)[]>, size: number) {
    return async (request: LanguageRequest, expressions: readonly TemplateExpression[]): Promise<readonly (T | undefined)[]> => {
      if (!expressions.length || request.cancellation.isCancellationRequested) return [];
      const nodes = templateNodes(request.document.text);
      const results = Array<T | undefined>(expressions.length);
      let hasContext: boolean | undefined;
      for (let start = 0; start < expressions.length; start += size) {
        if (request.cancellation.isCancellationRequested) return [];
        const group = expressions.slice(start, start + size);
        const local = group.map((expression) => !ownerAt(request.document.text, nodes, expression.range.start));
        const direct = group.filter((_, index) => local[index]);
        const checked = direct.length ? await check(request, direct) : [];
        if (checked.length !== direct.length) return [];
        let cursor = 0;
        const inherited: TemplateExpression[] = [], positions: number[] = [];
        for (const [index, expression] of group.entries()) {
          if (request.cancellation.isCancellationRequested || request.checkpoint && !await request.checkpoint(request.cancellation)) return [];
          if (local[index]) {
            const value = checked[cursor++];
            results[start + index] = value;
            if (value !== undefined) continue;
            hasContext ??= await pageContext({ ...request, offset: expression.range.start });
            if (hasContext) continue;
          }
          inherited.push(expression);
          positions.push(start + index);
        }
        if (!inherited.length) continue;
        // 具名模板可涉及多个页面和各自配置，沿用原先的跨文件查询批量。
        for (let offset = 0; offset < inherited.length; offset += 32) {
          const expressions = inherited.slice(offset, offset + 32);
          const project = new TemplateProject(reader, request, options(request.document.uri));
          const prepared = await project.expressions(expressions);
          if (prepared.length !== expressions.length || !project.current()) return [];
          const resolved = await check(request, prepared);
          if (resolved.length !== expressions.length || !project.current()) return [];
          resolved.forEach((value, index) => { results[positions[offset + index]!] = value; });
        }
      }
      return request.cancellation.isCancellationRequested ? [] : results;
    };
  }
  return {
    /** 上下文存在性由脚本模块确认，模板模块不解析脚本语法。 */
    hasContext: (request) => scripts.hasContext?.(request) ?? false,
    /** 实例来源和消费模板筛选保留原脚本端口的取消与预算行为。 */
    instanceAccess: (request) => scripts.instanceAccess?.(request),
    /** 选择器列表从实际脚本快照获得。 */
    instanceQueries: (request, members) => scripts.instanceQueries?.(request, members) ?? [],
    /** 不将组件实例绑定到同名但无关的模板文件。 */
    instanceTemplates: (request, owner) => scripts.instanceTemplates?.(request, owner) ?? [],
    /** dataset 的脚本起点直接委托，模板事件节点由独立语义功能确认。 */
    datasetAccess: (request) => scripts.datasetAccess?.(request),
    /** 使用位置按处理函数身份查询，不能按 dataset 字段名全文匹配。 */
    datasetUses: (request, handler) => scripts.datasetUses?.(request, handler) ?? [],
    /** WXS 模块仅在定义它的模板中可见，调用提示不借用其他页面模块。 */
    callSignature: (request, expression) => scripts.callSignature?.(request, expression),
    /** 内联脚本自身不依赖模板传参，诊断使用原始文档快照。 */
    wxsDiagnostics: (request, modules) => scripts.wxsDiagnostics?.(request, modules) ?? [],
    /** 提取依赖由当前位置的词法名称决定，绑定归属留给模板层。 */
    expressionNames: (request, expression) => scripts.expressionNames?.(request, expression) ?? { names: [], complete: false },
    /** 修改当前消费页面的静态配置，不改动被导入的模板文件。 */
    registerComponent: (request, name, reference) => scripts.registerComponent?.(request, name, reference) ?? [],
    /** 转发方法写入当前消费页面，不修改 Behavior 或共享模板源码。 */
    extractComponentParent: (request, name, reference, handlers) => scripts.extractComponentParent?.(request, name, reference, handlers),
    /** 提取仍以当前消费文件为注册及样式作用域。 */
    componentExtractionScope: (request) => scripts.componentExtractionScope?.(request),
    /** 具名模板检查实际调用参数，普通页面优先复用直接脚本语义图。 */
    async analyze(request, expression) {
      if (request.cancellation.isCancellationRequested || !scripts.analyze) return undefined;
      if (!ownerAt(request.document.text, templateNodes(request.document.text), request.offset)) {
        const direct = await scripts.analyze(request, expression);
        if (direct || request.cancellation.isCancellationRequested || await scripts.hasContext?.(request)) return direct;
      }
      return scripts.analyze(request, await new TemplateProject(reader, request, options(request.document.uri)).expression(expression));
    },
    /** 名称诊断和组件参数按相同的模板调用关系分批解析。 */
    ...(scripts.diagnoseExpressions ? { diagnoseExpressions: contextualBatch(scripts.diagnoseExpressions.bind(scripts), nameDiagnosticBatchSize) } : {}),
    ...(scripts.expressionTypes ? { expressionTypes: contextualBatch(scripts.expressionTypes.bind(scripts), 32) } : {}),
    /** 普通页面优先直接补全，具名模板和独立片段沿实际调用图传递作用域。 */
    async complete(request, expression) {
      if (request.cancellation.isCancellationRequested || !scripts.complete) return [];
      if (!ownerAt(request.document.text, templateNodes(request.document.text), request.offset)) {
        const direct = await scripts.complete(request, expression);
        if (direct.length || request.cancellation.isCancellationRequested || await scripts.hasContext?.(request)) return direct;
      }
      return scripts.complete(request, await new TemplateProject(reader, request, options(request.document.uri)).expression(expression));
    },
    /** 原生脚本起点和编辑生成直接复用脚本端口。 */
    scriptSymbols: (request) => scripts.scriptSymbols?.(request) ?? [],
    /** 模板重命名也使用现有脚本编辑生成器。 */
    rename: (request, targets, newName) => scripts.rename?.(request, targets, newName) ?? [],
    /** 模板引用面板使用同一脚本图查找声明的实际调用。 */
    references: (request, targets, includeDeclaration) => scripts.references?.(request, targets, includeDeclaration) ?? [],
    /** 字段重命名保留模板 data 和循环的实际作用域。 */
    async symbols(request, expression) {
      if (request.cancellation.isCancellationRequested || !scripts.symbols) return [];
      if (!ownerAt(request.document.text, templateNodes(request.document.text), request.offset)) {
        const direct = await scripts.symbols(request, expression);
        if (direct.length || request.cancellation.isCancellationRequested || await scripts.hasContext?.(request)) return direct;
      }
      return scripts.symbols(request, await new TemplateProject(reader, request, options(request.document.uri)).expression(expression));
    },
    /** 独立模板事件的参数来自真实调用页面，不能借用同名无关方法。 */
    async signature(request, expression) {
      if (request.cancellation.isCancellationRequested || !scripts.signature) return [];
      if (!ownerAt(request.document.text, templateNodes(request.document.text), request.offset)) {
        const direct = await scripts.signature(request, expression);
        if (direct.length || request.cancellation.isCancellationRequested || await scripts.hasContext?.(request)) return direct;
      }
      return scripts.signature(request, await new TemplateProject(reader, request, options(request.document.uri)).expression(expression));
    },
    /** 引用图与脚本解析共享取消信号，不在语言模块间建立实现依赖。 */
    async resolve(request, expression) {
      if (request.cancellation.isCancellationRequested) return [];
      // 普通页面已有同名脚本时复用直接导航，不为每次 F12 枚举工作区。
      if (!ownerAt(request.document.text, templateNodes(request.document.text), request.offset)) {
        const direct = await scripts.resolve(request, expression);
        if (direct.length || request.cancellation.isCancellationRequested || await scripts.hasContext?.(request)) return direct;
      }
      const resolved = await new TemplateProject(reader, request, options(request.document.uri)).expression(expression);
      return request.cancellation.isCancellationRequested ? [] : scripts.resolve(request, resolved);
    },
    /** 悬浮沿真实调用图直接读取原声明注释，导航仍保留逐层 data 字段跳转。 */
    async hover(request, expression) {
      if (request.cancellation.isCancellationRequested || !scripts.hover) return undefined;
      if (!ownerAt(request.document.text, templateNodes(request.document.text), request.offset)) {
        const direct = await scripts.hover(request, expression);
        if (direct || request.cancellation.isCancellationRequested || await scripts.hasContext?.(request)) return direct;
      }
      const resolved = await new TemplateProject(reader, request, options(request.document.uri)).expression(expression);
      return request.cancellation.isCancellationRequested ? undefined : scripts.hover(request, resolved);
    },
  };
}
