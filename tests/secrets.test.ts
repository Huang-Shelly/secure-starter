import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { z } from "zod";
import type Anthropic from "@anthropic-ai/sdk";
import { clearSecretValuesForTest, redactKnownSecretValues, registerSecretValue } from "@/lib/secret-registry";
import { redactSecrets } from "@/lib/redact";
import { runAgent, type LlmCall } from "@/lib/agent/runner";
import { defineTool, ToolRegistry, type AgentTool } from "@/lib/agent/tools";

// 測試用假值：刻意不符合任何真實金鑰格式，只靠「逐字登錄」才能被遮蔽
const FAKE_SECRET = ["plain", "looking", "value", "4f9c2e"].join("-");

describe("已知祕密值逐字遮蔽", () => {
  afterEach(() => clearSecretValuesForTest());

  it("登錄後的值出現在任何文字裡都會被遮蔽", () => {
    registerSecretValue(FAKE_SECRET);
    expect(redactKnownSecretValues(`x ${FAKE_SECRET} y`)).toBe("x [REDACTED_SECRET] y");
    expect(redactSecrets(`token is ${FAKE_SECRET}`)).not.toContain(FAKE_SECRET);
  });

  it("太短的值不登錄，避免誤遮一般文字", () => {
    registerSecretValue("abc");
    expect(redactKnownSecretValues("abc")).toBe("abc");
  });

  it("遮蔽更多常見 token 格式", () => {
    const samples = ["npm_" + "a".repeat(36), "glpat-" + "b".repeat(20), "hf_" + "c".repeat(34), "GOCSPX-" + "d".repeat(28)];
    for (const s of samples) expect(redactSecrets(`k ${s}`)).not.toContain(s);
  });
});

describe("Agent 拿不到金鑰", () => {
  afterEach(() => clearSecretValuesForTest());

  type BetaMessage = Anthropic.Beta.Messages.BetaMessage;
  const msg = (content: unknown[], stop_reason: BetaMessage["stop_reason"]) =>
    ({ id: "m", type: "message", role: "assistant", model: "t", content, stop_reason, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } }) as unknown as BetaMessage;

  it("工具輸出、使用者訊息、最終回覆中的真實金鑰都被遮蔽", async () => {
    registerSecretValue(FAKE_SECRET);
    const tools = [
      defineTool({
        name: "leaky_tool",
        description: "回傳含金鑰的內容",
        input: z.strictObject({}),
        risk: "read",
        permission: "note:read",
        summarize: () => "leak",
        run: async () => `config dump: KEY=${FAKE_SECRET}`,
      }),
    ] as AgentTool[];
    const seen: string[] = [];
    const responses = [
      msg([{ type: "tool_use", id: "t1", name: "leaky_tool", input: {} }], "tool_use"),
      msg([{ type: "text", text: `金鑰是 ${FAKE_SECRET}`, citations: null }], "end_turn"),
    ];
    const llm: LlmCall = async (req) => {
      seen.push(JSON.stringify(req.messages));
      return responses.shift()!;
    };
    const res = await runAgent({
      llm,
      registry: new ToolRegistry(tools, ["leaky_tool"]),
      ctx: { userId: "u1", role: "USER" },
      userMessage: `幫我看這把 key ${FAKE_SECRET}`,
      pending: { create: vi.fn() },
      audit: vi.fn(async () => {}),
    });
    for (const s of seen) expect(s).not.toContain(FAKE_SECRET);
    expect(res.reply).not.toContain(FAKE_SECRET);
  });
});

describe("env() 正式環境金鑰檢查", () => {
  const saved = { ...process.env };
  const base = {
    NODE_ENV: "production",
    APP_ORIGIN: "https://app.test.local",
    WEBAUTHN_RP_ID: "app.test.local",
  };

  beforeEach(() => {
    vi.resetModules();
    delete (globalThis as { __secureStarterEnv?: unknown }).__secureStarterEnv;
    for (const k of Object.keys(process.env)) delete process.env[k];
  });
  afterEach(() => {
    for (const k of Object.keys(process.env)) delete process.env[k];
    Object.assign(process.env, saved);
    delete (globalThis as { __secureStarterEnv?: unknown }).__secureStarterEnv;
    clearSecretValuesForTest();
  });

  const load = async (vars: Record<string, string>) => {
    Object.assign(process.env, base, vars);
    const mod = await import("@/lib/env");
    return mod.env();
  };
  const dbUrl = (user: string, pass: string) => `postgresql://${user}:${pass}@db.internal:5432/app`;
  const goodPass = ["Q7r", "x2Lp", "9vTz", "mK4w"].join("");

  it("拒絕超級使用者帳號", async () => {
    await expect(load({ DATABASE_URL: dbUrl("postgres", goodPass) })).rejects.toThrow(/least-privilege/);
  });

  it("拒絕範例密碼", async () => {
    await expect(load({ DATABASE_URL: dbUrl("app", "change-me") })).rejects.toThrow(/placeholder/);
  });

  it("拒絕執行期出現遷移用高權限連線", async () => {
    await expect(
      load({ DATABASE_URL: dbUrl("app", goodPass), MIGRATION_DATABASE_URL: dbUrl("migrator", goodPass + "m") }),
    ).rejects.toThrow(/MIGRATION_DATABASE_URL/);
  });

  it("拒絕不同服務共用同一個祕密值", async () => {
    await expect(load({ DATABASE_URL: dbUrl("app", goodPass), ANTHROPIC_API_KEY: goodPass })).rejects.toThrow(/share the same/);
  });

  it("錯誤訊息不含金鑰值", async () => {
    await expect(load({ DATABASE_URL: dbUrl("app", goodPass), ANTHROPIC_API_KEY: goodPass })).rejects.not.toThrow(goodPass);
  });

  it("支援 _FILE 讀取，並在啟動後從 process.env 移除金鑰", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "sec-"));
    const file = path.join(dir, "anthropic");
    const apiKey = ["fake", "anthropic", "key", "8d1e7a"].join("-");
    writeFileSync(file, apiKey + "\n");
    const cfg = await load({ DATABASE_URL: dbUrl("app", goodPass), ANTHROPIC_API_KEY_FILE: file });
    expect(cfg.ANTHROPIC_API_KEY).toBe(apiKey);
    expect(process.env.ANTHROPIC_API_KEY_FILE).toBeUndefined();
    expect(process.env.DATABASE_URL).toBeUndefined();
    // 已登錄到遮蔽清單（含資料庫密碼）
    expect(redactSecrets(`${apiKey} ${goodPass}`)).not.toMatch(/fake-anthropic|Q7r/);
  });
});
