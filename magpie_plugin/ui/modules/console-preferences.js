const preferences = new Map();

export function consolePreference(key, value) {
  if (value !== undefined) {
    preferences.set(key, value);
    try { globalThis.localStorage?.setItem(key, value); } catch { /* Opaque iframe. */ }
    return value;
  }
  if (preferences.has(key)) return preferences.get(key);
  try { return globalThis.localStorage?.getItem(key) ?? null; } catch { return null; }
}
