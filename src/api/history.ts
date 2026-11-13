/** 历史查询只传普通数据，不把编辑器或编译器对象送入工作线程。 */
export interface HistorySource {
  readonly uri: string;
  readonly file: string;
  readonly root: string;
  readonly generation: number;
}

/** 行内提示沿用历史文档的同一读取域。 */
export interface HistoryHintQuery {
  readonly source: HistorySource;
  readonly start: number;
  readonly end: number;
  readonly preferences: { readonly typescript: HistoryHintPreferences; readonly javascript: HistoryHintPreferences };
}

/** 沿用编辑器原生的 TypeScript 行内提示选项。 */
export interface HistoryHintPreferences {
  readonly includeInlayParameterNameHints: 'none' | 'literals' | 'all';
  readonly includeInlayParameterNameHintsWhenArgumentMatchesName: boolean;
  readonly includeInlayFunctionParameterTypeHints: boolean;
  readonly includeInlayVariableTypeHints: boolean;
  readonly includeInlayVariableTypeHintsWhenTypeMatchesName: boolean;
  readonly includeInlayPropertyDeclarationTypeHints: boolean;
  readonly includeInlayFunctionLikeReturnTypeHints: boolean;
  readonly includeInlayEnumMemberValueHints: boolean;
}

/** 偏移始终对应左侧原文，提示不携带修改文件的编辑操作。 */
export interface HistoryHint {
  readonly offset: number;
  readonly text: string;
  readonly kind: 'type' | 'parameter' | 'enum';
  readonly paddingLeft?: boolean;
  readonly paddingRight?: boolean;
}

/** 悬浮与定义共用光标及文档快照，不依赖行内提示开关。 */
export interface HistorySemanticQuery {
  readonly source: HistorySource;
  readonly mode: 'hover' | 'definition';
}

/** 定义目标保留偏移，由宿主打开对应 Git 版本后转换位置。 */
export interface HistorySemanticResult {
  readonly hover?: import('./index').Hover;
  readonly definitions: readonly import('./index').Definition[];
}
