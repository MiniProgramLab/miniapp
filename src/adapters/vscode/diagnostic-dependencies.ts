import type { WorkspaceDependency, WorkspaceReader } from '../../api';
import { workspaceAncestorKeys, workspaceRevisionKey } from '../../core/workspace-revisions';

/** 按变更资源定位消费文档，保留原修订以区分目录结构和普通内容变化。 */
export function createDiagnosticDependencies(reader?: WorkspaceReader) {
  const documents = new Map<string, Map<string, WorkspaceDependency>>();
  const consumers = new Map<string, Map<string, WorkspaceDependency>>();
  /** 替换已发布诊断的依赖，并移除不再使用的反向记录。 */
  function update(owner: string, dependencies: readonly WorkspaceDependency[]): void {
    const next = new Map(dependencies.map((item) => [workspaceRevisionKey(item.uri), item]));
    for (const key of documents.get(owner)?.keys() ?? []) {
      if (next.has(key)) continue;
      const owners = consumers.get(key)!;
      owners.delete(owner);
      if (!owners.size) consumers.delete(key);
    }
    if (next.size) documents.set(owner, next); else documents.delete(owner);
    for (const [key, item] of next) {
      let owners = consumers.get(key);
      if (!owners) consumers.set(key, owners = new Map());
      owners.set(owner, item);
    }
  }
  return {
    update,
    /** 首次检查和没有依赖记录的外部提供器使用原有刷新策略。 */
    has: (owner: string) => documents.has(owner),
    /** 重新显示文档或缺少文件事件时，仍完整核验上次依赖。 */
    stale(owner: string): boolean {
      for (const item of documents.get(owner)?.values() ?? []) if (reader?.revision?.(item.uri) !== item.revision) return true;
      return false;
    },
    /** 同一路径只查一次当前修订，不误刷新依赖未变化祖先的页面。 */
    affected(uri: string, ancestors: boolean): Set<string> {
      const result = new Set<string>();
      /** 多个文档共享依赖时，每个原始 URI 只读一次。 */
      const inspect = (key: string): void => {
        const owners = consumers.get(key);
        if (!owners) return;
        const revisions = new Map<string, string | undefined>();
        for (const [owner, item] of owners) {
          if (!revisions.has(item.uri)) revisions.set(item.uri, reader?.revision?.(item.uri));
          if (revisions.get(item.uri) !== item.revision) result.add(owner);
        }
      };
      inspect(workspaceRevisionKey(uri));
      if (ancestors) for (const key of workspaceAncestorKeys(uri)) inspect(key);
      return result;
    },
    /** 卸载提供器时一并释放双向索引。 */
    clear(): void { documents.clear(); consumers.clear(); },
  };
}
