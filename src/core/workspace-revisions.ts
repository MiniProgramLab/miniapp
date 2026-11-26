/** 文件与目录共享规范 URI，末尾斜线不能产生两套修订记录。 */
export function workspaceRevisionKey(value: string): string {
  try {
    const uri = new URL(value);
    if (uri.pathname.length > 1 && uri.pathname.endsWith('/')) uri.pathname = uri.pathname.slice(0, -1);
    return uri.href;
  } catch { return value; }
}

/** 沿 URI 路径枚举祖先目录，保留协议与远程工作区标识。 */
export function* workspaceAncestorKeys(uri: string): Generator<string> {
  let current = workspaceRevisionKey(uri);
  for (let depth = 0; depth < 64; depth++) {
    let parent: string;
    try { parent = workspaceRevisionKey(new URL('../', current.replace(/\/?$/, '/')).href); } catch { return; }
    if (parent === current) return;
    yield parent;
    current = parent;
  }
}

/** 有界修订仅记录实际观察过的依赖，构建噪声不占满语义缓存索引。 */
export function createWorkspaceRevisions(onCapacityReset?: () => void) {
  let environment = 0;
  /** 同一 URI 的所有写法共享版本值，只有变更时才生成新的标识。 */
  interface Revision { count: number; value: string }
  const revisions = new Map<string, Revision>();
  const byUri = new Map<string, Revision>();
  /** 配置变化和索引回收保守失效，普通内容变化不增加全局版本。 */
  const invalidate = (): void => { environment++; revisions.clear(); byUri.clear(); };
  /** 没有观察过的文件在首次读取前无需保存事件历史。 */
  const bump = (uri: string): void => {
    const slot = revisions.get(workspaceRevisionKey(uri));
    if (slot) slot.value = `${environment}:${++slot.count}`;
  };
  return {
    /** 首次读取建立修订槽位，超过上限时统一废弃旧快照。 */
    revision(uri: string): string {
      const cached = byUri.get(uri);
      if (cached) return cached.value;
      const own = workspaceRevisionKey(uri);
      let slot = revisions.get(own);
      if (!slot) {
        if (revisions.size >= 65536) { invalidate(); onCapacityReset?.(); }
        slot = revisions.get(own) ?? { count: 0, value: `${environment}:0` };
        revisions.set(own, slot);
      }
      if (byUri.size < 65536) byUri.set(uri, slot);
      return slot.value;
    },
    invalidate,
    /** 新增与删除更新相关祖先目录；排除目录的事件只影响其内部已观察依赖。 */
    changed(uri: string, root?: string, structural = false): void {
      bump(uri);
      if (!structural) return;
      const boundary = root && workspaceRevisionKey(root);
      const ignored = /\/(?:node_modules|dist|build|\.git|\.pnpm-store|\.worktrees|(?:\.claude|\.codex)\/worktrees)(?:\/|$)/;
      const excluded = ignored.test(uri);
      for (const parent of workspaceAncestorKeys(uri)) {
        if (boundary && parent !== boundary && !parent.startsWith(boundary.replace(/\/$/, '') + '/')) break;
        if (excluded && !ignored.test(parent)) break;
        bump(parent);
        if (parent === boundary) break;
      }
    },
  };
}
