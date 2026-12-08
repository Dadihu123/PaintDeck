# AGENTS.md — 繪匣 PaintDeck 的長期約定

只寫「新對話自己看不出來、而且不會常常變」的事。功能細節看程式碼與 `计划-工坊与游戏功能规划.md`；
不要在這份文件裡記流水帳或一次性的修 bug 過程。

---

## 1. 程式碼有兩棵樹（最容易踩）

| 用途 | 路徑 |
|---|---|
| 源碼（git repo，remote `Dadihu123/PaintDeck`） | `I:\Anima 生圖站\Temp\PaintDeck` |
| 實際在跑的安裝目錄 | `I:\Anima 生圖站`（`anima-app.exe`／`anima-server.exe`／`ui/`／`resources/`） |

- **先改源碼，再複製到安裝目錄**。`ui/` 是從磁碟讀的：改完按 F5 就生效，不必重新打包。
- Rust（`src-tauri/`）改了**一定**要走 CI 打包換 exe，本機沒有 Rust 編譯器。
- 兩邊 `ui/` 必須一致：`diff -rq ui Temp/PaintDeck/ui`，不要只改安裝目錄那一份。
- 只換 exe 的 zip **不含 `resources/`**；新增隨附資源（節點包、範本）時要另外複製。

## 2. 絕不碰使用者產出的資產

- 不要讀、不要當測試素材、不要上傳：`I:\AnimaStudio\anima_data\data\{previews,thumbs}`、
  ComfyUI 的 `output/`、圖庫內容（含 NSFW 圖與影片）。
- 要驗證畫面／流程時自己生成合成素材（純色、格線 PNG），**用完刪掉**；圖庫刪除走 `DELETE /api/image/<id>`。
- 唯一例外：使用者明確指名要對某張圖做事。

## 3. GH_TOKEN 與「push 就編譯」

- 金鑰只存在 `HKCU\Environment` 的 `GH_TOKEN`，shell 不繼承：
  ```bash
  export GH_TOKEN=$(reg.exe query 'HKCU\Environment' //v GH_TOKEN | grep -oE 'ghp_[A-Za-z0-9]+' | head -1)
  ```
- `origin` 才是 `Dadihu123/PaintDeck`（預設 remote 會解析到 `upstream` → 404）：
  **`git push origin main`，`gh` 一律加 `-R Dadihu123/PaintDeck`。**
- push 到 `main` → 自動跑 `.github/workflows/ci.yml`：`cargo clippy --all-targets -- -D warnings` +
  `cargo test --locked` + `node --check ui/js/*.js`。**clippy 任何 warning 都會讓 CI 紅**。
- 要 Windows exe 另外手動觸發（不會自動）：
  ```bash
  gh workflow run "Windows package" -R Dadihu123/PaintDeck --ref main   # 約 13 分鐘
  gh run download <run-id> -R Dadihu123/PaintDeck -D Temp/_pkg
  ```
- 換 exe 的固定流程：`taskkill //IM anima-app.exe //F` → 備份到 `Temp\_exe_backup_<時間>_<分>\` →
  覆蓋 `anima-app.exe`／`anima-server.exe` → 重新啟動 → `curl http://127.0.0.1:8190/api/state`。
- 本機沒有 `cargo`／`rustc`，**不要嘗試在本機編譯**；驗證一律靠 CI。CI 紅了先看
  `gh run view --job <job-id> --log | grep -E "error\[|error:|-->"`。

### 3.1 推送禮節
- commit message 用中文，寫「為什麼」而不是「改了什麼檔」。
- 不要 force push、不要 `--no-verify`、不要把金鑰／使用者資料／模型檔 commit 進去。
- 一次推送只做一件事，CI 紅了先修再往下疊。

## 4. Civitai API key

- 存放：`I:\AnimaStudio\anima_data\data\settings.json` → `civitai_key_dpapi`（Windows DPAPI 加密後 base64）。
- 程式內部一律走 `settings::civitai_key(&settings::load(path))`，它會自動解密；
  不要把明文金鑰寫進設定檔或程式碼。
- 寫本機腳本需要金鑰時：Python `ctypes` 呼叫 `CryptUnprotectData` 解密 base64 blob，**用完馬上刪掉暫存檔**，
  不要寫進 repo、log、或對話輸出。**任何時候都不要印出完整金鑰。**
- 常用呼叫：`Authorization: Bearer <key>`。
  最有用的是 `/api/v1/model-versions/by-hash/<sha256>`——用檔案 hash 反查模型／版本，
  檔名跟上游不一樣也認得（掃本機模型就是靠這支）。

## 5. civitai.com 與 civitai.red

同一個後端、同一把金鑰、同樣的網址格式；差別只在「網頁給不給看」。

| 場景 | 用哪個 |
|---|---|
| API、下載、圖片 CDN、金鑰 | **`civitai.com`** |
| 給人點開的模型頁／版本頁 | **`civitai.red`**（`.com` 會擋掉一部分模型頁） |

- 前端已封裝好，新程式碼**不要自己拼** `civitai.com/models/...`：
  - `ui/js/util.js` 的 `siteUrl(url, host)`：只換主機名
  - `webUrl(url)`：換成使用者設定的網域（預設 `.red`）
  - `siteAnchor(url, title)`：那顆 ↗ 圖示連結（按住 Shift 點 = 換另一個網域試）
- 使用者可在設定頁把預設網域改成 `.com`（localStorage `civitai_web`）。
- 資料庫／`model_meta.source_url` 一律存 `.com` 網址，顯示時才換網域。

## 6. 其他固定事實

- 站台：繪匣 `http://127.0.0.1:8190`、ComfyUI `http://127.0.0.1:8188`。
- 資料根：`I:\AnimaStudio\anima_data\data`；SQLite `anima.db`。
- 圖片路由：`/img/<id>` 原圖、`/thumb/<id>` 縮圖、`/input/<檔名>` ComfyUI input 資料夾。
- `/api/state` 是「現在有什麼」的總入口（模型清單、LoRA、連線狀態）。
- 模型頁的伴生圖：模型旁邊的同名圖（`.png`／`.jpg`／`.webp`，`.preview.png` 最優先）會自動被採用；
  使用者手動挑的存在 `model_meta.preview`（`img:` = input 檔、`gal:` = 圖庫 id），優先於同名圖。
- 模型／LoRA 的「已下載」**只認 `hub_files` 索引**（來源＋模型＋版本＋檔名）。
  不要用「磁碟上有同名檔」判斷：C 站很多版本共用通用檔名（`Checkpoint.safetensors`、`Checkpoint Diffusion Model.safetensors`），
  2026-12 就發生過 SmutKaster V2/V3 因為本機有別的模型的 `Checkpoint.safetensors` 而被誤標成已下載。
- 模型的顯示名稱：`model_meta.title`（模型頁寫的「模型 · 版本」）優先，其次檔頭（GGUF 的 `general.name`），
  最後才是檔名。生成頁與模型頁都用同一套順序。
