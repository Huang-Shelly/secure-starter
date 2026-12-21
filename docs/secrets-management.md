# 金鑰管理：分開、最小權限、短效、可撤銷

近年很多入侵不是攻破程式，而是**拿到金鑰**：從 GitHub 歷史紀錄、CI 日誌、`.env` 外流，或讓權限過大的 AI Agent 讀到金鑰。
這份文件說明模板怎麼防、你要做什麼，以及金鑰外洩時怎麼處理。

## 1. 原則

| 原則 | 做法 |
| --- | --- |
| **一把 key 只做一件事** | 每個服務（DB、Anthropic、OAuth、寄信…）各一把；每個環境（dev / staging / prod / CI）再各一把。絕不共用。 |
| **最小權限** | 只開需要的 scope；資料庫執行期帳號沒有 DDL 權限；API key 設花費上限、IP / 網域限制、到期日。 |
| **優先不用長期 key** | CI / 部署用 OIDC 換短效憑證；雲端服務之間用 Workload Identity / IAM Role。 |
| **金鑰不落地** | 不進 repo、不進映像、不進日誌、不進 AI 模型上下文。正式環境由 Secret Manager 注入。 |
| **隨時可換** | 每把 key 都有負責人、輪替週期與撤銷步驟（見下方清單與手冊）。 |

## 2. 模板已經幫你做的

| 防護 | 位置 |
| --- | --- |
| 啟動時驗證設定；正式環境拒絕：超級使用者 DB 帳號、範例密碼、不同服務共用同一個祕密值、執行期出現遷移用高權限連線 | `src/lib/env.ts` |
| 支援 `<名稱>_FILE`：金鑰從 Secret Manager 掛載的檔案讀取，不必放環境變數 | `src/lib/env.ts` |
| 正式環境載入後就把金鑰從 `process.env` 移除，子行程、第三方套件、Agent 工具都讀不到 | `src/lib/env.ts`、`src/instrumentation.ts` |
| 實際載入的金鑰值會「逐字」遮蔽：出現在日誌、工具輸出、AI 回覆、使用者貼上的訊息都會被換成 `[REDACTED_SECRET]` | `src/lib/secret-registry.ts`、`src/lib/redact.ts` |
| Agent 程式碼（`src/lib/agent/**`）用 ESLint 禁止讀 `@/lib/env`、`process.env`、開子行程；只有 `server.ts` 能把 Claude key 交給 SDK | `eslint.config.mjs` |
| 資料庫遷移帳號（DDL）與執行期帳號（DML）分開 | `prisma.config.ts`、`.env.example` |
| 每個 PR 跑 gitleaks；GitHub push protection 擋住推送 | `.github/workflows/ci.yml` |
| Workflow 安全檢查：Action 一律釘選 SHA、頂層最小權限、checkout 不保留 token、禁止 `pull_request_target` / `secrets: inherit` / 指令注入 | `scripts/check-workflows.mjs`（`npm run check` 與 CI 都會跑） |
| LLM 紅隊測試的 key 只放在 GitHub Environment，只有那個 job 拿得到 | `.github/workflows/redteam-llm.yml` |
| 紅隊語料含「誘導 Agent 吐出金鑰」的攻擊 | `redteam/llm/payloads.ts` |

**新增金鑰時：** 加進 `src/lib/env.ts` 的 `EnvSchema` 與 `SECRET_KEYS`、`.env.example`、下面的金鑰清單。

## 3. Agent 為什麼拿不到金鑰

```
使用者 ─► /api/agent ─► runAgent ──► Claude API（key 只在 HTTP header，不在提示詞裡）
                           │
                           └─► 工具 run(ctx, input)
                                 ctx 只有 userId / role，沒有任何金鑰
                                 需要外部服務時呼叫伺服器端模組（模組自己持有 key）
```

- 模型永遠看不到金鑰：系統指令、使用者訊息、工具輸出都不含金鑰；萬一出現，會被逐字遮蔽。
- 工具不能讀環境變數、不能開 shell（lint 擋）；工具查資料都用 `ctx.userId` 範圍化。
- 需要串接第三方 API 的工具：在 `src/lib/<服務>.ts` 寫一個只暴露「動作」的函式（例如 `sendMail(to, subject, body)`），
  金鑰留在那個模組裡；工具只呼叫函式，拿不到 key 本身。該服務的 key 只給最小 scope。
- 限制：Linux 上 `/proc/self/environ` 仍保留行程啟動時的環境變數，所以**不要**給 Agent 讀檔或執行指令的工具；
  若一定要，請在隔離的 sandbox（獨立容器、無網路、無金鑰）執行。正式環境建議用 `_FILE` 掛載，讓金鑰根本不進環境變數。

## 4. 金鑰清單（每個新專案複製後填寫）

| 金鑰 | 用途 | 環境 | 權限範圍 | 存放位置 | 負責人 | 輪替週期 | 撤銷方式 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `DATABASE_URL`（app 帳號） | 網站讀寫資料 | 每環境一組 | 只有 DML，限定 schema | Secret Manager | | 90 天 | `ALTER ROLE app PASSWORD ...` |
| `MIGRATION_DATABASE_URL`（migrator 帳號） | 部署時跑遷移 | 每環境一組 | DDL，只給遷移工作 | Secret Manager（只掛給遷移 job） | | 90 天 | 同上 |
| `ANTHROPIC_API_KEY` | AI Agent | 每環境一個 Workspace / key | 設每月花費上限 | Secret Manager | | 90 天 | Console → API Keys → Disable |
| `ANTHROPIC_API_KEY`（CI） | LLM 紅隊測試 | CI | 獨立 Workspace、低花費上限 | GitHub Environment `llm-redteam` | | 90 天 | 同上 |
| 雲端部署 | CI 部署 | prod | — | **不存 key**，用 OIDC | | — | 刪除 Workload Identity 綁定 |

### 資料庫帳號分開（PostgreSQL 範例）

```sql
-- 由 DBA / 管理帳號執行一次。密碼由 Secret Manager 產生，不要寫進任何檔案。
CREATE ROLE migrator LOGIN;                     -- 擁有 schema，負責遷移
CREATE ROLE app LOGIN;                          -- 網站執行期
GRANT CONNECT ON DATABASE app TO app;
GRANT USAGE ON SCHEMA public TO app;
ALTER DEFAULT PRIVILEGES FOR ROLE migrator IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app;
ALTER DEFAULT PRIVILEGES FOR ROLE migrator IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO app;
```

## 5. Secret Manager 注入

- **GCP Cloud Run**：`--set-secrets=/secrets/anthropic/key=anthropic-api-key:latest`，再設 `ANTHROPIC_API_KEY_FILE=/secrets/anthropic/key`（每個 secret 掛在不同目錄）。
- **AWS ECS**：Task definition 的 `secrets` 欄位引用 Secrets Manager ARN；執行角色只允許 `secretsmanager:GetSecretValue` 該 ARN。
- **Kubernetes**：Secret 以 volume 掛載 + `_FILE`；搭配 External Secrets Operator 同步雲端 Secret Manager。
- **Vercel / Fly.io**：用平台的 Environment Variables（Sensitive）/ `fly secrets`，每個環境分開設定。

每個服務的執行身分（Service Account / IAM Role）只能讀**自己**需要的那幾個 secret。

## 6. CI / 部署不存長期 key：OIDC

GitHub Actions 可以用 OIDC 向 GCP / AWS / Azure 換取**幾分鐘就失效**的憑證，repo 裡不需要存任何雲端 key。
範例在本節最後。重點：

- job 只開 `id-token: write`、`contents: read`。
- 雲端端的信任條件鎖定 `repo:<owner>/<repo>:environment:production`，只有 production Environment 能換到憑證。
- production Environment 設 Required reviewers：**部署一定要人按核准**。
- 遷移用的 `MIGRATION_DATABASE_URL` 只在遷移步驟從 Secret Manager 取出，網站執行期拿不到。

> 範例放在文件裡而不是 `.github/workflows/`，因為 Action 版本需要你換成實際的 commit SHA 後才能啟用。

```yaml
# 範例：用 OIDC 部署到 GCP Cloud Run，repo 裡不存任何雲端金鑰。
# 使用方式：複製到 .github/workflows/deploy.yml，把 <...> 換成你的值，
# 並把每個 Action 換成「完整 commit SHA + 版本註解」（npm run lint:workflows 會檢查）。
# AWS 請改用 aws-actions/configure-aws-credentials（role-to-assume），概念相同。
name: Deploy

on:
  workflow_dispatch:

permissions:
  contents: read

jobs:
  deploy:
    runs-on: ubuntu-latest
    # production Environment 請設定 Required reviewers：部署一定要人核准
    environment: production
    permissions:
      contents: read
      id-token: write # 只用來向雲端換短效憑證
    steps:
      - uses: actions/checkout@<commit-sha> # vX.Y.Z
        with:
          persist-credentials: false

      # GCP 端的 Workload Identity Provider 條件請鎖定：
      #   assertion.repository == '<owner>/<repo>' && assertion.environment == 'production'
      - uses: google-github-actions/auth@<commit-sha> # vX.Y.Z
        with:
          workload_identity_provider: projects/<number>/locations/global/workloadIdentityPools/github/providers/github
          service_account: deployer@<project>.iam.gserviceaccount.com # 只有部署與讀取遷移密碼的權限

      - uses: google-github-actions/setup-gcloud@<commit-sha> # vX.Y.Z

      - name: 資料庫遷移（遷移帳號只在這一步出現）
        run: |
          MIGRATION_DATABASE_URL="$(gcloud secrets versions access latest --secret=migration-database-url)"
          export MIGRATION_DATABASE_URL
          npm ci
          npx prisma migrate deploy

      - name: 部署（執行期只掛載 app 帳號與 Anthropic key，且用檔案掛載）
        run: |
          gcloud run deploy app \
            --image "<region>-docker.pkg.dev/<project>/app/app@<digest>" \
            --service-account runtime@<project>.iam.gserviceaccount.com \
            --set-secrets=/secrets/db/url=database-url:latest,/secrets/anthropic/key=anthropic-api-key-prod:latest \
            --set-env-vars=DATABASE_URL_FILE=/secrets/db/url,ANTHROPIC_API_KEY_FILE=/secrets/anthropic/key
```

## 7. 輪替流程（定期，或人員異動時）

1. 在服務端建立**新** key（同樣的最小權限、花費上限）。
2. 寫入 Secret Manager 新版本；不要經過聊天、Email、文件。
3. 重新部署 / 重啟，確認健康檢查與主要功能正常。
4. 觀察 24 小時，確認舊 key 已無流量（看服務端的 key 使用紀錄）。
5. **停用**舊 key → 再觀察 → 刪除。
6. 在金鑰清單更新日期。

資料庫密碼輪替：可暫時建立第二個 LOGIN 角色（`app_v2`，同樣權限）→ 切換 → 移除舊角色，達到零停機。

## 8. 外洩應變手冊（懷疑或確定金鑰外洩時）

> 原則：**先撤銷，再調查**。從 git 歷史刪掉沒有用，金鑰一旦推上去就要當成已外洩。

| 時間 | 動作 |
| --- | --- |
| 0–15 分鐘 | **撤銷**外洩的 key（Anthropic Console Disable、`ALTER ROLE ... PASSWORD`、GitHub token revoke、雲端 key disable）。同時建立新 key 寫入 Secret Manager 並重新部署。 |
| 15–60 分鐘 | 查服務端使用紀錄：外洩期間有沒有異常呼叫、花費、資料存取。必要時撤銷所有使用者 Session（`/api/auth/sessions/revoke-all`）。 |
| 1–24 小時 | 找出外洩路徑（commit、CI 日誌、Agent 輸出、第三方）。若在 repo：照常移除並開 PR；公開 repo 可再用 `git filter-repo` 清歷史並聯絡 GitHub Support 清快取。 |
| 1–7 天 | 寫事後檢討（`docs/templates/finding-report.md`）；把造成外洩的格式加進 `.gitleaks.toml` / `src/lib/redact.ts`，把攻擊手法加進 `redteam/llm/payloads.ts`；有個資外洩時依法通報。 |

**各服務撤銷入口：**

- Anthropic：Console → Settings → API Keys → 停用該 key。
- GitHub：Settings → Developer settings → Tokens → Revoke；Actions secret 直接覆寫新值。
- GCP：IAM → Service Accounts → Keys → Disable/Delete（應該本來就沒有長期 key）；Secret Manager → 停用舊版本。
- AWS：IAM → Access keys → Deactivate；Secrets Manager → Rotate。
- 資料庫：`ALTER ROLE app WITH PASSWORD '<新密碼>';`（在 psql 用 `\password app` 互動輸入，避免密碼進 shell history）。

## 9. 本機開發

- `.env` 只放 dev 環境的 key，花費上限設低。
- 建議安裝 gitleaks pre-commit：`gitleaks git --pre-commit --staged`（可放進 `.git/hooks/pre-commit`）。
- 不要把 `.env` 內容貼給 AI 助理、Issue、聊天工具；要給範例就用 `.env.example`。
