[English](README.md) · [简体中文](README_zh_CN.md) · [繁體中文](README_zh_TW.md)

# mirror-engine

這是一個可自行架設的反向代理，只會連線至伺服器明確設定的固定上游。預設未設定上游，回環入口會回傳 `503 UPSTREAM_NOT_CONFIGURED`。瀏覽器無法指定任意目標。支援串流回應、Range/206 與 WebSocket。

## 安裝與執行

使用 Node.js 22 或更新版本及 npm。執行 `npm ci` 和 `npm test`，將[範例設定](config/config.example.json)複製到私人路徑，以 `MIRROR_CONFIG` 指定該檔案，再執行 `npm start`。以 `upstream.origin` 指定固定上游，以 `client.origin` 指定瀏覽器實際使用的入口。HTTPS 上游必須驗證憑證；請限制入口存取，並讓不同上游各自使用獨立主機名稱，因為通訊埠無法隔離 Cookie。

## Cookie 與隱私

允許的上游 Cookie 由瀏覽器儲存。在 `cookies.allow` 和 `cookies.csrf` 填入確切名稱；未知、代理內部和入口邊緣 Cookie 均不會轉送。代理保留安全屬性，只維護內部工作階段與短期協定狀態，不會持久儲存或記錄 Cookie 值與憑證資料。實際驗證請使用獨立的 HTTPS 入口。對應規則、重新啟動、Anubis 和測試限制，請參閱[設定與架構說明](docs/cookie-browser-storage.md)。

採用 MIT 授權，詳見 [LICENSE](LICENSE)。
