/**
 * 已知祕密值登錄表：啟動時把實際載入的金鑰值登錄進來，
 * redactSecrets() 會把它們「逐字」遮蔽——就算金鑰格式不符合任何 regex，
 * 只要它出現在日誌、工具輸出或 AI 回覆裡就會被換掉。
 *
 * 不提供任何讀取 API。存放在 globalThis 的 Symbol 底下，
 * 讓開發模式熱重載或模組被重新載入時仍沿用同一份清單（與 env() 的快取一致）。
 */
const MIN_LEN = 8;
const KEY = Symbol.for("secure-starter.secret-values");
const store = globalThis as unknown as { [KEY]?: Set<string> };
const values: Set<string> = (store[KEY] ??= new Set<string>());

export function registerSecretValue(value: string | undefined | null): void {
  if (!value) return;
  const v = value.trim();
  if (v.length >= MIN_LEN) values.add(v);
}

export function redactKnownSecretValues(text: string): string {
  if (values.size === 0 || !text) return text;
  let out = text;
  // 長的先換，避免短值先換掉長值的一部分而留下殘片
  for (const v of [...values].sort((a, b) => b.length - a.length)) {
    if (out.includes(v)) out = out.split(v).join("[REDACTED_SECRET]");
  }
  return out;
}

/** 只供測試使用 */
export function clearSecretValuesForTest(): void {
  values.clear();
}
