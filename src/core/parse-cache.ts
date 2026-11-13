/** 语法快照只包含解析身份，编辑版本仍由请求自身携带。 */
export interface ParseSnapshot { readonly uri: string; readonly text: string; readonly mode: string }
/** 字符、结构记录和文件数量分别限制，释放回调由语言实现提供。 */
interface ParseCacheOptions<T> {
  readonly maxEntries: number; readonly maxCharacters: number; readonly maxWeight: number;
  readonly maxFileCharacters?: number;
  readonly maxFileWeight?: number;
  /** 纯文本语法视图可直接使用正文身份，避免复制整段文本作为复合键。 */
  key?(snapshot: ParseSnapshot): string;
  weight(value: T): number;
  release?(value: T): void;
}
/** 相同 URI 与语法模式只保留最近文本，旧结果仍可由在途请求持有。 */
interface Parsed<T> { readonly snapshot: ParseSnapshot; readonly value: T; readonly weight: number }

/** 共享有界解析快照，不缓存依赖环境或项目类型检查结果。 */
export function createParseCache<T>(options: ParseCacheOptions<T>) {
  const entries = new Map<string, Parsed<T>>();
  let characters = 0, weight = 0;
  /** 默认按文件和语法模式隔离，无 URI 的视图可自定义身份。 */
  const keyFor = (snapshot: ParseSnapshot): string => options.key?.(snapshot) ?? snapshot.uri + '\0' + snapshot.mode;
  /** 替换和容量回收使用同一释放规则。 */
  const remove = (key: string): void => {
    const entry = entries.get(key);
    if (!entry) return;
    entries.delete(key); characters -= entry.snapshot.text.length; weight -= entry.weight;
    options.release?.(entry.value);
  };
  return {
    /** 只取得已有完整快照，不触发解析或补全扫描。 */
    peek(snapshot: ParseSnapshot): T | undefined {
      const key = keyFor(snapshot), cached = entries.get(key);
      if (cached?.snapshot.text !== snapshot.text) return undefined;
      entries.delete(key); entries.set(key, cached); return cached.value;
    },
    /** 只在实际请求时解析；同版本不同文本也不会命中旧结构。 */
    read(snapshot: ParseSnapshot, parse: () => T): T {
      const key = keyFor(snapshot);
      const cached = entries.get(key);
      if (cached?.snapshot.text === snapshot.text) {
        entries.delete(key); entries.set(key, cached); return cached.value;
      }
      const value = parse(), own = options.weight(value);
      remove(key);
      if (snapshot.text.length <= (options.maxFileCharacters ?? options.maxCharacters) && own <= Math.min(options.maxWeight, options.maxFileWeight ?? options.maxWeight)) {
        entries.set(key, { snapshot: { ...snapshot }, value, weight: own });
        characters += snapshot.text.length; weight += own;
        while (entries.size > options.maxEntries || characters > options.maxCharacters || weight > options.maxWeight) remove(entries.keys().next().value!);
      } else options.release?.(value);
      return value;
    },
    /** 释放缓存不破坏仍由调用者持有的解析结果。 */
    clear(): void { for (const key of entries.keys()) remove(key); },
    /** 用于核验容量约束，不暴露语言内部结构。 */
    get statistics() { return { entries: entries.size, characters, weight }; },
  };
}
