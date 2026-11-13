import * as vscode from 'vscode';
import { spawn } from 'node:child_process';
import { relative, isAbsolute, sep } from 'node:path';

/** Git 公开端口提供实际可执行文件与资源所属仓库。 */
interface GitAPI {
  readonly git: { readonly path: string };
  getRepository(uri: vscode.Uri): { readonly rootUri: vscode.Uri } | null;
}

/** 按 NUL 分隔流式筛选声明，数量、单路径、总输出和运行时间均有上限。 */
function declarations(executable: string, root: string, ref: string, prefix: string, limit: number): Promise<readonly string[]> {
  const indexed = ref === '' || ref === '~';
  const args = indexed ? ['ls-files', '--cached', '-z', '--', ':(literal)' + (prefix || '.')]
    : ['ls-tree', '-r', '-z', '--name-only', ref, '--', ...(prefix ? [prefix] : [])];
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ['-C', root, ...args], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    const found = new Set<string>();
    let pending = '', bytes = 0, finished = false;
    /** 只完成一次，截断到调用上限时立即停止只读进程。 */
    const finish = (error?: Error): void => {
      if (finished) return;
      finished = true; clearTimeout(timer); child.kill();
      if (error) reject(error); else resolve([...found]);
    };
    const timer = setTimeout(() => finish(new Error('历史声明枚举超时。')), 5000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > 16_000_000) { finish(new Error('历史声明清单超过读取预算。')); return; }
      pending += chunk;
      let end: number;
      while (!finished && (end = pending.indexOf('\0')) >= 0) {
        const path = pending.slice(0, end); pending = pending.slice(end + 1);
        if (path.endsWith('.d.ts') && !/(?:^|\/)(?:node_modules|dist|build|\.git|\.pnpm-store|\.worktrees)(?:\/|$)|(?:^|\/)\.(?:claude|codex)\/worktrees(?:\/|$)/.test(path)) found.add(path);
        if (found.size >= limit) finish();
      }
      if (pending.length > 65536) finish(new Error('历史声明路径超过读取预算。'));
    });
    child.on('error', finish);
    child.on('close', (code) => finish(code === 0 ? undefined : new Error('历史声明枚举失败。')));
  });
}

/** 仅按需枚举 Git 声明；不借用工作树文件清单，缓存由快照读取域统一管理。 */
export async function findHistoryDeclarations(value: string, pattern: string, limit: number, scope?: { readonly root: string }): Promise<readonly string[]> {
  if (pattern !== '**/*.d.ts' || !Number.isSafeInteger(limit) || limit <= 0) return [];
  const uri = vscode.Uri.parse(value), scoped = vscode.Uri.parse(scope?.root ?? value);
  const data = JSON.parse(uri.query) as { path?: string; ref?: string };
  const selection = JSON.parse(scoped.query) as { path?: string; ref?: string; miniappSnapshot?: number };
  if (uri.scheme !== 'git' || scoped.scheme !== 'git' || !data.path || typeof data.ref !== 'string'
    || !selection.path || selection.ref !== data.ref || data.ref.startsWith('-') || data.ref.includes('\0')) return [];
  const extension = vscode.extensions.getExtension<{ getAPI(version: 1): GitAPI }>('vscode.git');
  const api = (await extension?.activate())?.getAPI(1), repository = api?.getRepository(vscode.Uri.file(data.path));
  if (!api || !repository || repository.rootUri.scheme !== 'file') return [];
  const root = repository.rootUri.fsPath, path = relative(root, selection.path);
  if (path === '..' || path.startsWith('..' + sep) || isAbsolute(path)) return [];
  const files = await declarations(api.git.path, root, data.ref, path.split(sep).join('/'), Math.min(limit, 100001));
  return files.map((path) => {
    const file = vscode.Uri.joinPath(repository.rootUri, path);
    return uri.with({ path: file.path, query: JSON.stringify({ ...data, path: file.fsPath }) }).toString();
  });
}
