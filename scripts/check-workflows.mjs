#!/usr/bin/env node
/**
 * GitHub Actions 安全檢查（不需要額外套件，CI 與 npm run check 都會跑）：
 * 1. 每個 workflow 頂層都要宣告 permissions（預設最小權限）
 * 2. 第三方 Action 一律釘選 40 碼 commit SHA；docker:// 映像釘選 sha256 digest
 * 3. actions/checkout 一律 persist-credentials: false（GITHUB_TOKEN 不留在 .git/config）
 * 4. 禁止 pull_request_target、secrets: inherit、permissions: write-all
 * 5. ${{ github.event.* }} / github.head_ref 不得直接內插到 run 指令（指令注入），改用 env 傳入
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const dir = path.resolve(import.meta.dirname, "..", ".github", "workflows");
const files = readdirSync(dir).filter((f) => /\.ya?ml$/.test(f));
const problems = [];

const UNTRUSTED_EXPR = /\$\{\{[^}]*\b(github\.event\.(issue|pull_request|comment|review|review_comment|discussion|head_commit|commits|pages|workflow_run)|github\.head_ref)\b/;

for (const file of files) {
  const lines = readFileSync(path.join(dir, file), "utf8").split("\n");
  const report = (i, msg) => problems.push(`${file}:${i + 1}: ${msg}`);

  if (!lines.some((l) => /^permissions:/.test(l))) report(0, "缺少頂層 permissions（請設 contents: read）");

  let inRun = false;
  let runIndent = 0;
  lines.forEach((raw, i) => {
    const line = raw.replace(/\s+#.*$/, "");
    const indent = raw.search(/\S/);

    if (inRun && raw.trim() !== "" && indent <= runIndent) inRun = false;
    const runMatch = line.match(/^(\s*)(-\s+)?run:\s*(.*)$/);
    if (runMatch) {
      runIndent = runMatch[1].length + (runMatch[2] ? 2 : 0);
      inRun = /^[|>]/.test(runMatch[3]);
      if (UNTRUSTED_EXPR.test(runMatch[3])) report(i, "run 指令直接內插不可信的 github.event / head_ref，請改用 env 傳入");
    } else if (inRun && UNTRUSTED_EXPR.test(line)) {
      report(i, "run 指令直接內插不可信的 github.event / head_ref，請改用 env 傳入");
    }

    if (/\bpull_request_target\b/.test(line)) {
      report(i, "禁止使用 pull_request_target（會讓外部 PR 拿到有寫入權限的 token 與 secrets）");
    }
    if (/^\s*secrets:\s*inherit\b/.test(line)) report(i, "禁止 secrets: inherit，請只傳需要的 secret");
    if (/^\s*permissions:\s*write-all\b/.test(line)) report(i, "禁止 permissions: write-all");

    const uses = line.match(/^\s*(?:-\s+)?uses:\s*["']?([^\s"']+)/);
    if (uses) {
      const ref = uses[1];
      if (ref.startsWith("./")) return;
      if (ref.startsWith("docker://")) {
        if (!/@sha256:[0-9a-f]{64}$/.test(ref)) report(i, `Docker 映像未釘選 digest：${ref}`);
        return;
      }
      if (!/@[0-9a-f]{40}$/.test(ref)) report(i, `Action 未釘選完整 commit SHA：${ref}`);
      if (/^actions\/checkout@/.test(ref)) {
        const block = lines.slice(i + 1, i + 6).join("\n");
        if (!/persist-credentials:\s*false/.test(block)) report(i, "actions/checkout 需設定 persist-credentials: false");
      }
    }
  });
}

if (problems.length) {
  console.error("GitHub Actions 安全檢查失敗：\n" + problems.map((p) => "  - " + p).join("\n"));
  process.exit(1);
}
console.warn(`GitHub Actions 安全檢查通過（${files.length} 個 workflow）`);
