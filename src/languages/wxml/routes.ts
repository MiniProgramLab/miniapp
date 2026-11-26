import type { LanguagePlugin, LanguageRequest, RouteAccess, RouteResolver } from '../../api';
import { scanTags, skipExpression, tagAt } from './parser';
import type { TagToken } from './parser';

/** 光标交互和整页诊断共用相同的静态路由规则。 */
function navigatorAccess(request: LanguageRequest, tag: TagToken, offset?: number): RouteAccess | undefined {
  if (tag.closing || tag.name !== 'navigator') return undefined;
  const url = tag.attributes.find((item) => item.name === 'url')?.valueRange;
  if (!url || offset !== undefined && (offset < url.start || offset > url.end)) return undefined;
  const text = request.document.text.slice(url.start, url.end);
  const field = (name: string): string | undefined => {
    const range = tag.attributes.find((item) => item.name === name)?.valueRange;
    return range ? request.document.text.slice(range.start, range.end) : undefined;
  };
  const target = field('target');
  const mode = field('open-type') ?? 'navigate';
  const method = ({ navigate: 'navigateTo', redirect: 'redirectTo', switchTab: 'switchTab', reLaunch: 'reLaunch' } as const)[mode as 'navigate'];
  if (text.split(/[?#]/, 1)[0]!.includes('{{') || target && target !== 'self' || !method) return undefined;
  const firstExpression = text.indexOf('{{');
  let staticUrl = '', cursor = 0;
  for (let start = firstExpression; start >= 0; start = text.indexOf('{{', cursor)) {
    staticUrl += text.slice(cursor, start) + '{动态}';
    cursor = skipExpression(text, start);
  }
  staticUrl += text.slice(cursor);
  const end = firstExpression < 0 ? url.end : url.start + firstExpression;
  return { range: url, urls: [{ text: staticUrl, complete: firstExpression < 0, sources: [{ uri: request.document.uri, range: { start: url.start, end }, offset: 0 }] }], method, base: 'page', editable: true };
}

/** 诊断与文件移动仍按源码顺序枚举所有实际路由。 */
export function navigatorAccesses(request: LanguageRequest): readonly RouteAccess[] {
  const result: RouteAccess[] = [];
  for (const tag of scanTags(request.document.text)) {
    const access = navigatorAccess(request, tag);
    if (access) result.push(access);
  }
  return result;
}

/** 模板 URL 使用相同的目录与平台规则，语言模块只负责提供真实属性范围。 */
export function createNavigatorPlugin(routes: RouteResolver): LanguagePlugin {
  /** 当前属性查询不会扫描无关模板或解析普通字符串。 */
  async function selected(request: LanguageRequest) {
    if (request.cancellation.isCancellationRequested) return undefined;
    // 属性右边界仍属于该 URL；缺少闭合引号或紧邻下一标签时也按原范围命中。
    const tag = tagAt(request.document.text, request.offset - 1, 'document');
    const access = tag && navigatorAccess(request, tag, request.offset);
    return access ? routes.query(request, access) : undefined;
  }
  return { id: 'miniprogramlab.navigator-routes', displayName: '模板页面路由', languages: ['wxml'],
    /** 补全、悬浮、导航和诊断均由公共路由端口决定。 */
    setup: () => ({
      definition: { provide: async (request) => (await selected(request))?.definitions ?? [] },
      completion: { triggerCharacters: ['/', '?', '&'], provide: async (request) => (await selected(request))?.completions ?? [] },
      hover: { provide: async (request) => (await selected(request))?.hover },
      diagnostics: { dependencyLanguages: ['json', 'jsonc', 'typescript', 'javascript'],
        /** 静态模板属性复用请求目录，不将跨小程序页面当作本地未注册页面。 */
        async provide(request) { const result: import('../../api').Diagnostic[] = []; for (const access of navigatorAccesses(request)) result.push(...(await routes.query(request, access)).diagnostics); return result; },
      },
    }),
  };
}
