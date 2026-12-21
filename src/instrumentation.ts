/**
 * 伺服器啟動時就載入並驗證設定（fail fast），
 * 同時把金鑰登錄到遮蔽清單，並在正式環境從 process.env 移除。
 * 設定不安全時直接結束行程，讓部署平台判定啟動失敗，而不是帶著錯誤設定繼續服務。
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  if (process.env.NODE_ENV !== "production") return;
  const { env } = await import("@/lib/env");
  try {
    env();
  } catch (err) {
    // env() 的錯誤訊息只含欄位名稱，不含任何祕密值
    process.stderr.write(
      JSON.stringify({ level: "error", event: "security.startup_config_invalid", reason: (err as Error).message }) + "\n",
    );
    process.exit(1);
  }
}
