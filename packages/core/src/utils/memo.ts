export function memoizeByIdentity<Key extends object, Value extends NonNullable<unknown>>(
  compute: (key: Key) => Value,
): (key: Key) => Value {
  const known = new WeakMap<Key, Value>();
  return (key) => {
    const existing = known.get(key);
    if (existing !== undefined) return existing;
    const value = compute(key);
    known.set(key, value);
    return value;
  };
}

export function memoizeRecent<Value extends NonNullable<unknown>>(
  limit: number,
  compute: (key: string) => Value,
): (key: string) => Value {
  const known = new Map<string, Value>();
  return (key) => {
    const existing = known.get(key);
    if (existing !== undefined) return existing;
    const value = compute(key);
    const [oldest] = known.keys();
    if (known.size === limit && oldest !== undefined) known.delete(oldest);
    known.set(key, value);
    return value;
  };
}
