import "dotenv/config";
import { defineConfig } from "prisma/config";

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: { path: "prisma/migrations" },
  datasource: {
    // 只從環境變數讀取；不要把連線字串寫進程式碼。
    // 遷移需要改 schema 的權限，正式環境用獨立的 MIGRATION_DATABASE_URL（只在部署前的遷移工作注入），
    // 網站執行期的 DATABASE_URL 只給 DML 權限。見 docs/secrets-management.md。
    url: process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL || "",
  },
});
