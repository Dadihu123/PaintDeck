//! 工坊的後端（2026-12-07）：目前只有 BEN3 摳圖。
//!
//!   GET  /api/workshop/matte/status    模型裝了沒、要下載多大的檔
//!   POST /api/workshop/matte/install   下載模型（141MB，走 dl.rs 的續傳；進度用 ws 廣播）
//!   POST /api/workshop/matte           {gallery_id | image} → 摳好的透明 PNG（直接進圖庫）
//!
//! 為什麼自己跑而不是丟給 ComfyUI：BEN3 走 onnxruntime（跟反推同一個執行環境），
//! 不佔 ComfyUI 佇列、ComfyUI 沒開也能用。既有的「一鍵去背」（BiRefNet，graphs.rs 的 rembg）
//! 留著不動：那條快、這條邊緣更乾淨，兩個都在工坊／玩法選單裡當不同選項。
use super::{bad, blocking, internal, not_found, ok, ApiResult, Body, Shared};
use super::api_director::random_seed;
use axum::extract::State;
use serde_json::{json, Value};
use std::path::PathBuf;

/// 模型狀態：沒裝就告訴前端要下載多少、從哪來
pub async fn matte_status(State(app): State<Shared>) -> ApiResult {
    let data = app.paths.data.clone();
    let on = crate::matte::installed(&data);
    ok(json!({
        "installed": on,
        "file": crate::matte::FILE,
        "size": crate::matte::SIZE,
        "url": crate::matte::URL,
        "dir": crate::matte::dir(&data).to_string_lossy(),
        // ComfyUI 沒開也能用（這條是繪匣自己跑 onnxruntime）——前端據這個決定要不要擋
        "needs_comfy": false,
    }))
}

/// 下載模型：連按兩次時，第二次等第一次做完再看結果
pub async fn matte_install(State(app): State<Shared>) -> ApiResult {
    static INSTALLING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _g = INSTALLING.lock().await;
    let data = app.paths.data.clone();
    if crate::matte::installed(&data) {
        return ok(json!({"installed": true, "fresh": false}));
    }
    let dest = crate::matte::path(&data);
    let dir = crate::matte::dir(&data);
    blocking(move || std::fs::create_dir_all(&dir).map_err(|e| format!("建立模型資料夾失敗：{e}")))
        .await
        .map_err(|e| bad(format!("建立模型資料夾失敗：{e}")))?;

    let client = reqwest::Client::builder()
        .proxy(crate::net::proxy())
        .user_agent("Mozilla/5.0 (anima-app workshop)")
        .connect_timeout(std::time::Duration::from_secs(20))
        .read_timeout(std::time::Duration::from_secs(90))
        .build()
        .map_err(|e| internal(e.to_string()))?;
    let hub = app.hub.clone();
    let job = crate::dl::Job {
        size: Some(crate::matte::SIZE),
        ..crate::dl::Job::new(&client, crate::matte::URL)
    };
    let got = crate::dl::fetch(&job, crate::dl::Dest::Path(dest.clone()), &mut |done, total| {
        hub.send(json!({"type": "workshop", "kind": "matte_download", "done": done, "total": total}));
    })
    .await
    .map_err(|e| bad(format!("下載 BEN3 模型失敗：{e}")))?;
    if !crate::matte::installed(&data) {
        return Err(internal(format!("下載完成了，但找不到模型檔：{}", got.display())));
    }
    ok(json!({"installed": true, "fresh": true, "path": got.to_string_lossy()}))
}

/// 讀來源圖：圖庫某一張（gallery_id）或 ComfyUI input 裡的檔（image）
fn read_source(app: &Shared, body: &Value) -> Result<Vec<u8>, super::ApiError> {
    if let Some(id) = body.get("gallery_id").and_then(Value::as_i64) {
        let rec = app
            .db
            .image(id)?
            .ok_or_else(|| not_found("圖庫裡找不到這張圖"))?;
        let sub = rec.get("subfolder").and_then(Value::as_str).unwrap_or("");
        let name = rec
            .get("filename")
            .and_then(Value::as_str)
            .ok_or_else(|| internal("這筆圖庫紀錄沒有檔名"))?;
        let path = app.paths.output.join(sub).join(name);
        return std::fs::read(&path).map_err(|e| bad(format!("讀不到圖庫的檔案（{}）：{e}", path.display())));
    }
    if let Some(name) = body.get("image").and_then(Value::as_str) {
        // 只收單純檔名：不讓路徑跳出 input 資料夾
        if name.is_empty() || name.contains(['/', '\\', ':']) {
            return Err(bad("image 只收 input 資料夾裡的檔名"));
        }
        let path: PathBuf = app.paths.input.join(name);
        return std::fs::read(&path).map_err(|e| bad(format!("讀不到 {name}：{e}")));
    }
    Err(bad("要給 gallery_id（圖庫）或 image（input 檔名）"))
}

/// 摳圖本體：回傳新圖庫紀錄（前端拿到 id 就能顯示 /img/<id>）
pub async fn matte(State(app): State<Shared>, Body(body): Body) -> ApiResult {
    let data = app.paths.data.clone();
    if !crate::matte::installed(&data) {
        return Err(bad("BEN3 模型還沒下載：按「安裝模型」或到設定頁下載（141MB）"));
    }
    let src = read_source(&app, &body)?;
    let model = crate::matte::path(&data);
    let fname = format!(
        "ws_matte_{}_{:04x}_00001_.png",
        chrono::Local::now().format("%Y%m%d_%H%M%S"),
        random_seed() & 0xffff
    );
    let dst: PathBuf = app.paths.output.join("AnimaWeb").join(&fname);
    let fname2 = fname.clone();
    let dst2 = dst.clone();
    // 推理在阻塞執行緒裡跑（512×512 CPU 大約 1～3 秒，不要卡住伺服器）
    let (w, h) = blocking(move || -> Result<(u32, u32), String> {
        let rgba = crate::matte::cutout(&src, &model)?;
        let (w, h) = rgba.dimensions();
        if let Some(parent) = dst2.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("建立輸出資料夾失敗：{e}"))?;
        }
        rgba.save_with_format(&dst2, image::ImageFormat::Png)
            .map_err(|e| format!("存檔失敗：{e}"))?;
        Ok((w, h))
    })
    .await
    .map_err(|e| bad(format!("摳圖失敗：{e}")))?;

    // 記進圖庫：mode 用 rembg，圖庫／燈箱才會墊棋盤格（跟 ComfyUI 那條去背一致）
    let params = json!({
        "mode": "rembg",
        "model": "BEN3（onnx）",
        "prompt": "",
        "negative": "",
        "seed": 0,
        "width": w,
        "height": h,
        "source": body.get("source").cloned().unwrap_or(Value::Null),
    });
    let info = json!({"mode": "rembg", "prompt": "", "negative": "", "seed": 0, "width": w, "height": h});
    let iid = app.db.add_image(&fname2, "AnimaWeb", "output", &info, &params, None)?;
    let image = app.db.image(iid)?.map(Value::Object).unwrap_or(Value::Null);
    app.hub.send(json!({"type": "image", "job": Value::Null, "image": image}));
    ok(image)
}
