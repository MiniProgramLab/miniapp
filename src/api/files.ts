/** 不同语言共享项目路径规则，具体扩展名仍由语言模块决定。 */
export type FileReferenceKind = 'component' | 'script' | 'style' | 'file';

/** 完整目录清单保留未知类型，符号链接继续按原路径核对。 */
export interface WorkspaceDirectoryEntry {
  readonly name: string;
  readonly kind: 'file' | 'directory' | 'unknown';
}

/** 已缓存的路径结论携带原修订，未知路径继续异步读取。 */
export interface WorkspacePathSnapshot {
  readonly kind: 'file' | 'directory' | 'missing';
  readonly dependencies: readonly import('./index').WorkspaceDependency[];
  /** 只有已读取并核对修订的文件才携带正文，目录清单只确认候选存在。 */
  readonly document?: import('./index').WorkspaceText;
}

/** 路径引用保留原始文本位置；扩展名由所属语言声明。 */
export interface FileReference {
  readonly reference: string;
  readonly range: import('./index').TextRange;
  readonly kind: FileReferenceKind;
  readonly extensions: readonly string[];
  /** Sass 隐式命名空间在文件改名后需要转为显式别名，保留已有成员引用。 */
  readonly implicitNamespace?: string;
}

/** 已确认可读取的候选允许解析器省去其后的低优先级包探测。 */
export interface ProjectPathQuery {
  readonly reference: string;
  readonly from: string;
  readonly knownCandidate?: string;
}

/** 单次查询的配置快照，避免语言模块自行解释构建配置。 */
export interface ProjectFileResolver {
  /** 实际读取的配置与负向探测修订，用于调用方校验路径结果缓存。 */
  readonly dependencies?: readonly import('./index').WorkspaceDependency[];
  /** 按源码优先顺序返回候选 URI，不执行配置或构建项目。 */
  candidates(reference: string, from: string, kind: FileReferenceKind, knownCandidate?: string): Promise<readonly string[]>;
  /** 成批返回与输入同序的候选组，沿用逐项查询的优先级。 */
  candidatesBatch?(queries: readonly ProjectPathQuery[], kind: FileReferenceKind): Promise<readonly (readonly string[])[]>;
  /** 返回本次候选实际使用的依赖，供并发模块分别缓存。 */
  resolve?(reference: string, from: string, kind: FileReferenceKind, knownCandidate?: string): Promise<{ readonly candidates: readonly string[]; readonly dependencies: readonly import('./index').WorkspaceDependency[] }>;
}
