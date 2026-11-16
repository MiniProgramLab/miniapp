import * as modules from 'node:module';
import { isAbsolute } from 'node:path';

/** 编辑器用户存储使用文件后端，虚拟文件系统仍不直接写入磁盘。 */
export function compilerCacheDirectory(uri: { scheme: string; fsPath: string }): string | undefined {
  return ['file', 'vscode-userdata'].includes(uri.scheme) && isAbsolute(uri.fsPath) ? uri.fsPath : undefined;
}

/** 老版本运行时可以缺少缓存能力，失败不能影响语义查询。 */
interface CompileCacheRuntime {
  enableCompileCache?: (directory: string) => { directory?: string };
  flushCompileCache?: () => void;
}

/** 仅在线程中缓存字节码，源码与运行时版本校验由 Node 负责。 */
export function createCompilerCache(directory: string | undefined, runtime: CompileCacheRuntime = modules): () => void {
  let enabled = false;
  if (directory && typeof runtime.enableCompileCache === 'function' && typeof runtime.flushCompileCache === 'function') {
    try { enabled = !!runtime.enableCompileCache(directory).directory; } catch { /* 只读目录和不支持的宿主继续正常加载。 */ }
  }
  /** 查询结束后写出新编译字节码，线程被终止时也能保留缓存。 */
  return () => {
    if (!enabled) return;
    try { runtime.flushCompileCache!(); } catch { enabled = false; }
  };
}
