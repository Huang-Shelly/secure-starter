import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const config = [
  ...nextVitals,
  ...nextTs,
  {
    ignores: [".next/**", "node_modules/**", "src/generated/**", "coverage/**", "next-env.d.ts"],
  },
  {
    rules: {
      // 安全相關：禁止動態執行程式碼
      "no-eval": "error",
      "no-implied-eval": "error",
      "no-new-func": "error",
      // 避免把未清理的 HTML 直接塞進 DOM
      "react/no-danger": "error",
      "@typescript-eslint/no-explicit-any": "error",
      "no-console": ["warn", { allow: ["warn", "error"] }],
    },
  },
  {
    // Agent 與工具程式碼拿不到金鑰：不得讀取 env / process.env，也不得開子行程。
    // 需要呼叫外部服務時，由伺服器端模組持有金鑰並提供已授權的函式給工具使用。
    // 唯一例外是 src/lib/agent/server.ts（負責把 Claude API key 交給 SDK，key 不會進入模型上下文）。
    files: ["src/lib/agent/**/*.ts"],
    ignores: ["src/lib/agent/server.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            { name: "@/lib/env", message: "Agent 程式碼不得直接讀取設定或金鑰（見 docs/secrets-management.md）。" },
            { name: "node:child_process", message: "Agent 工具不得開子行程。" },
            { name: "child_process", message: "Agent 工具不得開子行程。" },
          ],
        },
      ],
      "no-restricted-properties": [
        "error",
        { object: "process", property: "env", message: "Agent 程式碼不得讀取 process.env。" },
      ],
    },
  },
];

export default config;
