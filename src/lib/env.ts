import "server-only";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { registerSecretValue } from "@/lib/secret-registry";

/**
 * 伺服器端環境變數：啟動時以 schema 驗證，缺少或格式錯誤就直接失敗（fail closed）。
 * 祕密只從環境變數 / Secret Manager 注入，絕不寫進程式碼或 repo。
 * 金鑰管理規則見 docs/secrets-management.md。
 */
const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  // 執行期用的資料庫帳號：只能 SELECT/INSERT/UPDATE/DELETE，不能改 schema（遷移用另一個帳號）
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  // 網站對外來源，例如 https://app.example.com（用於 CSRF Origin 檢查與 WebAuthn）
  APP_ORIGIN: z.url(),
  // WebAuthn Relying Party ID，通常是網域本身，例如 app.example.com
  WEBAUTHN_RP_ID: z.string().min(1),
  WEBAUTHN_RP_NAME: z.string().min(1).default("Secure Starter"),
  SESSION_IDLE_MINUTES: z.coerce.number().int().min(5).max(240).default(30),
  SESSION_ABSOLUTE_HOURS: z.coerce.number().int().min(1).max(72).default(12),
  // 選用：沒設定時 AI Agent 端點會回 503。每個環境（dev / staging / prod）各用一把獨立的 key。
  ANTHROPIC_API_KEY: z.string().min(1).optional(),
  AGENT_MODEL: z.string().min(1).default("claude-opus-5-5"),
  // 信任的反向代理層數（決定是否採用 X-Forwarded-For）；0 = 不信任
  TRUSTED_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(0),
  // 只供 DAST / 模糊測試環境放寬速率限制用；正式環境必須維持 1
  RATE_LIMIT_SCALE: z.coerce.number().int().min(1).max(1000).default(1),
});

export type Env = z.infer<typeof EnvSchema>;

/**
 * 祕密清單。新增任何金鑰時一定要加進來，才會得到：
 * - 支援 `<NAME>_FILE`（從 Secret Manager 掛載的檔案讀取，金鑰不必出現在環境變數）
 * - 啟動時逐字登錄，之後出現在日誌 / AI 輸出都會被遮蔽
 * - 正式環境啟動後從 process.env 移除，子行程與第三方套件讀不到
 * - 正式環境檢查：不得是範例值、不得與其他金鑰共用同一個值
 */
export const SECRET_KEYS = ["DATABASE_URL", "ANTHROPIC_API_KEY"] as const;
type SecretKey = (typeof SECRET_KEYS)[number];

/** 只該出現在 CI / 遷移工作、絕不能出現在執行中網站的高權限祕密 */
const FORBIDDEN_AT_RUNTIME = ["MIGRATION_DATABASE_URL"] as const;

const PLACEHOLDER = /change-?me|replace-?me|your[-_]?(key|token|secret)|example|^x{6,}$|^dummy|^test$/i;
const SUPERUSER_DB_ROLES = new Set(["postgres", "root", "admin", "rdsadmin", "cloudsqlsuperuser", "azure_superuser"]);

const globalForEnv = globalThis as unknown as { __secureStarterEnv?: Env };

function loadSecretFiles(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...source };
  for (const key of SECRET_KEYS) {
    const file = source[`${key}_FILE`];
    if (!file) continue;
    if (source[key]) throw new Error(`Set either ${key} or ${key}_FILE, not both`);
    try {
      merged[key] = readFileSync(file, "utf8").trim();
    } catch {
      // 不印出路徑內容以外的資訊
      throw new Error(`Cannot read ${key}_FILE`);
    }
  }
  return merged;
}

function dbCredentials(url: string): { user: string; password: string } | null {
  try {
    const u = new URL(url);
    return { user: decodeURIComponent(u.username), password: decodeURIComponent(u.password) };
  } catch {
    return null;
  }
}

/** 正式環境的金鑰衛生檢查；只回報欄位名稱，絕不回報值 */
export function productionSecretProblems(cfg: Env, raw: NodeJS.ProcessEnv): string[] {
  const problems: string[] = [];

  for (const k of FORBIDDEN_AT_RUNTIME) {
    if (raw[k]) problems.push(`${k} must not be present at runtime (use it only in the migration job)`);
  }

  const db = dbCredentials(cfg.DATABASE_URL);
  if (!db) problems.push("DATABASE_URL is not a valid URL");
  else {
    if (SUPERUSER_DB_ROLES.has(db.user.toLowerCase())) {
      problems.push("DATABASE_URL must use a least-privilege app role, not a superuser");
    }
    if (!db.password || PLACEHOLDER.test(db.password)) {
      problems.push("DATABASE_URL password looks like a placeholder");
    }
  }

  const values: Array<[SecretKey, string]> = [];
  for (const k of SECRET_KEYS) {
    const v = cfg[k];
    if (!v) continue;
    const comparable = k === "DATABASE_URL" ? (db?.password ?? "") : v;
    if (k !== "DATABASE_URL" && PLACEHOLDER.test(v)) problems.push(`${k} looks like a placeholder`);
    if (comparable) values.push([k, comparable]);
  }
  values.forEach(([nameA, valueA], i) => {
    for (const [nameB, valueB] of values.slice(i + 1)) {
      if (valueA === valueB) problems.push(`${nameA} and ${nameB} share the same secret value`);
    }
  });
  return problems;
}

function registerSecrets(cfg: Env): void {
  for (const k of SECRET_KEYS) {
    const v = cfg[k];
    if (!v) continue;
    registerSecretValue(v);
    if (k === "DATABASE_URL") registerSecretValue(dbCredentials(v)?.password);
  }
}

export function env(): Env {
  if (globalForEnv.__secureStarterEnv) return globalForEnv.__secureStarterEnv;

  const raw = loadSecretFiles(process.env);
  const parsed = EnvSchema.safeParse(raw);
  if (!parsed.success) {
    // 只列出欄位名稱，不印出值，避免祕密進入日誌
    const fields = parsed.error.issues.map((i) => i.path.join(".")).join(", ");
    throw new Error(`Invalid server environment configuration: ${fields}`);
  }
  const cfg = parsed.data;

  if (cfg.NODE_ENV === "production") {
    if (!cfg.APP_ORIGIN.startsWith("https://")) throw new Error("APP_ORIGIN must use https in production");
    const problems = productionSecretProblems(cfg, raw);
    if (problems.length) throw new Error(`Insecure secret configuration: ${problems.join("; ")}`);
  }
  if (cfg.RATE_LIMIT_SCALE > 1) {
    process.stderr.write(
      JSON.stringify({ level: "warn", event: "security.rate_limit_scaled", scale: cfg.RATE_LIMIT_SCALE }) + "\n",
    );
  }

  registerSecrets(cfg);

  // 正式環境：金鑰讀進記憶體後就從 process.env 移除，
  // 避免 Agent 工具、子行程或第三方套件透過環境變數拿到金鑰。
  if (cfg.NODE_ENV === "production") {
    for (const k of SECRET_KEYS) {
      delete process.env[k];
      delete process.env[`${k}_FILE`];
    }
  }

  globalForEnv.__secureStarterEnv = cfg;
  return cfg;
}

export const isProd = () => process.env.NODE_ENV === "production";
