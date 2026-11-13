import * as vscode from 'vscode';
import type { LanguageRequest, Logger } from '../../api';
import type { HistoryHint, HistoryHintPreferences, HistoryHintQuery, HistorySemanticQuery, HistorySemanticResult } from '../../api/history';

/** 仅使用 Git 扩展公开的仓库根目录与状态事件。 */
interface GitRepository {
  readonly rootUri: vscode.Uri;
  readonly state: { readonly onDidChange: vscode.Event<void>; readonly HEAD?: { readonly commit?: string } };
  getCommit(ref: string): Promise<{ readonly hash: string }>;
}
/** 计算端口接受历史原文，返回已核验的 UTF-16 偏移。 */
type Provide = (request: LanguageRequest, query: HistoryHintQuery) => Promise<readonly HistoryHint[] | undefined>;
/** 悬浮与定义始终查询历史快照，不从工作区文件转发结果。 */
type Semantic = (request: LanguageRequest, query: HistorySemanticQuery) => Promise<HistorySemanticResult | undefined>;

/** 继承当前文件的语言和资源设置，历史 URI 不会丢失工作区配置。 */
function preferences(uri: vscode.Uri, language: 'typescript' | 'javascript', languageId: string): HistoryHintPreferences {
  const config = vscode.workspace.getConfiguration(language + '.inlayHints', { uri, languageId });
  return {
    includeInlayParameterNameHints: config.get('parameterNames.enabled', 'none'),
    includeInlayParameterNameHintsWhenArgumentMatchesName: !config.get('parameterNames.suppressWhenArgumentMatchesName', true),
    includeInlayFunctionParameterTypeHints: config.get('parameterTypes.enabled', false),
    includeInlayVariableTypeHints: config.get('variableTypes.enabled', false),
    includeInlayVariableTypeHintsWhenTypeMatchesName: !config.get('variableTypes.suppressWhenTypeMatchesName', true),
    includeInlayPropertyDeclarationTypeHints: config.get('propertyDeclarationTypes.enabled', false),
    includeInlayFunctionLikeReturnTypeHints: config.get('functionLikeReturnTypes.enabled', false),
    includeInlayEnumMemberValueHints: config.get('enumMemberValues.enabled', false),
  };
}

/** 为 Git 差异视图补充 TS、JS 与 Vue 脚本提示，不触及普通文件提供器。 */
export function registerHistoryHints(provide: { hints: Provide; semantic: Semantic }, logger: Logger): vscode.Disposable {
  const changes = new vscode.EventEmitter<void>();
  const repositories = new Map<string, { generation: number; listener: vscode.Disposable }>();
  let serial = 0;
  const selector = ['typescript', 'typescriptreact', 'javascript', 'javascriptreact', 'vue'].map((language) => ({ scheme: 'git', language }));
  /** 三种提供器统一核对仓库状态、文档版本与取消信号。 */
  async function capture(document: vscode.TextDocument, offset: number, token: vscode.CancellationToken) {
    const data: unknown = JSON.parse(document.uri.query);
    if (!data || typeof data !== 'object' || !('path' in data) || typeof data.path !== 'string' || !('ref' in data) || typeof data.ref !== 'string') return undefined;
    const file = vscode.Uri.file(data.path);
    const extension = vscode.extensions.getExtension<{ getAPI(version: 1): { getRepository(uri: vscode.Uri): GitRepository | null } }>('vscode.git');
    const git = extension && await extension.activate();
    const repository = git?.getAPI(1).getRepository(file);
    if (!repository || token.isCancellationRequested || document.isClosed) return undefined;
    const root = repository.rootUri.toString();
    let state = repositories.get(root);
    if (!state) {
      state = { generation: ++serial, listener: repository.state.onDidChange(() => {
        const current = repositories.get(root);
        if (current) current.generation = ++serial;
        changes.fire();
      }) };
      repositories.set(root, state);
    }
    // HEAD 固定为提交，普通 Git 状态刷新不会丢弃仍然有效的悬浮结果。
    const head = data.ref === 'HEAD' ? repository.state.HEAD?.commit ?? (await repository.getCommit('HEAD')).hash : undefined;
    const ref = head ?? data.ref, immutable = /^[\da-f]{40,64}$/i.test(ref);
    const uri = head ? document.uri.with({ query: JSON.stringify({ ...data, ref }) }).toString() : document.uri.toString();
    const version = document.version, generation = immutable ? 0 : state.generation;
    const request: LanguageRequest = { document: { uri: document.uri.toString(), text: document.getText(), languageId: document.languageId, version }, offset, cancellation: token };
    return { request, file, source: { uri, file: file.toString(), root, generation },
      valid: () => !token.isCancellationRequested && !document.isClosed && document.version === version
        && (immutable ? !head || repository.state.HEAD?.commit === head : state.generation === generation) };
  }
  /** 悬浮和 F12 不受参数名、变量类型等行内提示开关影响。 */
  async function semantic(document: vscode.TextDocument, position: vscode.Position, token: vscode.CancellationToken, mode: HistorySemanticQuery['mode']) {
    try {
      const snapshot = await capture(document, document.offsetAt(position), token);
      if (!snapshot) return undefined;
      const result = await provide.semantic(snapshot.request, { source: snapshot.source, mode });
      return snapshot.valid() ? result : undefined;
    } catch (error) {
      if (!token.isCancellationRequested) logger.error('历史文档悬浮或定义查询失败。', error);
      return undefined;
    }
  }
  const provider = vscode.languages.registerInlayHintsProvider(
    selector, {
      onDidChangeInlayHints: changes.event,
      async provideInlayHints(document, range, token) {
        try {
          const snapshot = await capture(document, document.offsetAt(range.start), token);
          if (!snapshot) return [];
          const query: HistoryHintQuery = {
            source: snapshot.source,
            start: document.offsetAt(range.start), end: document.offsetAt(range.end),
            preferences: { typescript: preferences(snapshot.file, 'typescript', document.languageId), javascript: preferences(snapshot.file, 'javascript', document.languageId) },
          };
          if (Object.values(query.preferences).every((options) => options.includeInlayParameterNameHints === 'none' && !options.includeInlayFunctionParameterTypeHints && !options.includeInlayVariableTypeHints && !options.includeInlayPropertyDeclarationTypeHints && !options.includeInlayFunctionLikeReturnTypeHints && !options.includeInlayEnumMemberValueHints)) return [];
          const hints = await provide.hints(snapshot.request, query);
          if (!snapshot.valid()) return [];
          return hints?.map((hint) => {
            const result = new vscode.InlayHint(document.positionAt(hint.offset), hint.text, hint.kind === 'parameter' ? vscode.InlayHintKind.Parameter : vscode.InlayHintKind.Type);
            result.paddingLeft = hint.paddingLeft ?? false; result.paddingRight = hint.paddingRight ?? false;
            return result;
          }) ?? [];
        } catch (error) {
          if (!token.isCancellationRequested) logger.error('历史文档行内提示查询失败。', error);
          return [];
        }
      },
    });
  const hover = vscode.languages.registerHoverProvider(selector, {
    async provideHover(document, position, token) {
      const result = (await semantic(document, position, token, 'hover'))?.hover;
      if (!result) return undefined;
      const contents = new vscode.MarkdownString().appendCodeblock(result.title, document.languageId.startsWith('javascript') ? 'javascript' : 'typescript');
      if (result.description) contents.appendMarkdown('\n\n').appendText(result.description);
      return new vscode.Hover(contents, new vscode.Range(document.positionAt(result.range.start), document.positionAt(result.range.end)));
    },
  });
  const definition = vscode.languages.registerDefinitionProvider(selector, {
    async provideDefinition(document, position, token) {
      const result = await semantic(document, position, token, 'definition');
      const links: vscode.DefinitionLink[] = [];
      for (const item of result?.definitions ?? []) {
        try {
          const target = await vscode.workspace.openTextDocument(vscode.Uri.parse(item.uri));
          if (token.isCancellationRequested) return [];
          const range = new vscode.Range(target.positionAt(item.range.start), target.positionAt(item.range.end));
          links.push({ targetUri: target.uri, targetRange: range, targetSelectionRange: range,
            originSelectionRange: new vscode.Range(document.positionAt(item.originRange.start), document.positionAt(item.originRange.end)) });
        } catch { /* 历史目标已失效时保留其余可打开的候选。 */ }
      }
      return links;
    },
  });
  const configuration = vscode.workspace.onDidChangeConfiguration((event) => {
    if (event.affectsConfiguration('typescript.inlayHints') || event.affectsConfiguration('javascript.inlayHints')) changes.fire();
  });
  return { dispose() { provider.dispose(); hover.dispose(); definition.dispose(); configuration.dispose(); changes.dispose(); for (const entry of repositories.values()) entry.listener.dispose(); repositories.clear(); } };
}
