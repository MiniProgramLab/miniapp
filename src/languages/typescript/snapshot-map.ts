/** 共享只读底图，请求只为新增或覆盖项分配空间。 */
export class SnapshotMap<K, V> implements ReadonlyMap<K, V> {
  private base: ReadonlyMap<K, V> = new Map();
  private readonly own = new Map<K, V>();

  /** 底图只在构建完成后共享，不修改在途请求持有的版本。 */
  inherit(base: ReadonlyMap<K, V>): void { this.base = base; }
  /** 当前请求的草稿与局部绑定始终优先。 */
  set(key: K, value: V): this { this.own.set(key, value); return this; }
  /** 模板传参建立新边界，不泄漏父级名称。 */
  clear(): void { this.base = new Map(); this.own.clear(); }
  /** 存在但值为 undefined 的阴性快照也覆盖底图。 */
  get(key: K): V | undefined { return this.own.has(key) ? this.own.get(key) : this.base.get(key); }
  /** 查询不会物化整份集合。 */
  has(key: K): boolean { return this.own.has(key) || this.base.has(key); }
  /** 空底图直接使用本地计数，有继承项时排除覆盖的键。 */
  get size(): number {
    let size = this.base.size;
    if (size === 0) return this.own.size;
    for (const key of this.own.keys()) if (!this.base.has(key)) size++;
    return size;
  }
  /** 覆盖已有键时保留底图顺序，新键按请求插入顺序输出。 */
  *entries(): MapIterator<[K, V]> {
    for (const [key, value] of this.base) yield [key, this.own.has(key) ? this.own.get(key)! : value];
    for (const item of this.own) if (!this.base.has(item[0])) yield item;
  }
  /** 只在调用方确实枚举时遍历名称。 */
  *keys(): MapIterator<K> { for (const [key] of this.entries()) yield key; }
  /** 直接枚举共享快照与局部覆盖后的值。 */
  *values(): MapIterator<V> { for (const [, value] of this.entries()) yield value; }
  /** 保持原生只读 Map 的遍历接口。 */
  forEach(callback: (value: V, key: K, map: ReadonlyMap<K, V>) => void, thisArg?: unknown): void { for (const [key, value] of this.entries()) callback.call(thisArg, value, key, this); }
  /** 默认遍历返回键值对。 */
  [Symbol.iterator](): MapIterator<[K, V]> { return this.entries(); }
}
