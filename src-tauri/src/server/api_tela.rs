//! Tela 快車道（`crate::tela`）：引擎資訊、送出、進度、成品、入庫、停止、釋放顯存。
//!
//! 跟 ComfyUI 那條線一樣：送出時在 db 記一筆 job（任務面板看得到），成品用 db.add_image
//! 收進圖庫並推 hub 事件。差別只在「引擎是本機的另一個程式」，沒有 /history 可查，
//! 所以進度與成品路徑都放在 `crate::tela` 的記憶體狀態裡。
use super::{bad, file_response, ok, ApiResult, Body, Shared};
use crate::tela;
use axum::extract::{Query, State};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::Path;

/// GET /api/tela/info：引擎在不在、用哪份權重、serve 起了沒、最近幾支工作
pub async fn info(State(app): State<Shared>) -> ApiResult {
    let exe = tela::exe(&app.paths);
    let health = tela::health().await;
    ok(json!({
        "ok": true,
        "engine": "tela",
        "busy": super::api_film_tela::busy(),
        "exe": exe.display().to_string(),
        "exe_exists": exe.is_file(),
        "models": tela::models(&app.paths).display().to_string(),
        "checkpoint": tela::checkpoint(&app.paths),
        "lora": tela::lora(&app.paths),
        "serve": { "running": tela::serve_running(), "ready": health.is_some(), "health": health },
        "jobs": tela::recent(10),
    }))
}

/// POST /api/tela/render：送一支出去（背景跑，馬上回 job id）
pub async fn render(State(app): State<Shared>, Body(b): Body) -> ApiResult {
    let prompt = b["prompt"].as_str().unwrap_or("").trim().to_string();
    if prompt.is_empty() {
        return Err(bad("要寫提示詞"));
    }
    let seconds = b["seconds"].as_f64().unwrap_or(5.0);
    let steps = b["steps"].as_i64().unwrap_or(6).clamp(1, 60);
    let frame_count = tela::frames(seconds);
    let (width, height) = match (b["width"].as_i64(), b["height"].as_i64()) {
        (Some(w), Some(h)) if w >= 32 && h >= 32 => (w / 32 * 32, h / 32 * 32),
        _ => tela::canvas(
            b["aspect"].as_str().unwrap_or("16:9"),
            b["quality"].as_str().unwrap_or("std"),
        ),
    };
    let seed = b["seed"].as_i64().unwrap_or(-1);
    let sampler = match b["sampler"].as_str().unwrap_or("lcm") {
        "euler" => "euler",
        "piflow" => "piflow",
        _ => "lcm",
    };
    let audio = match b["audio"].as_str().unwrap_or("generate") {
        "forced" => "forced",
        "none" => "none",
        _ => "generate",
    };

    // 素材只收檔名：要放在 ComfyUI 的 input，而且要是純 ASCII（tela 交給 ffmpeg 時不轉碼）
    let mut refs: Vec<Value> = Vec::new();
    for r in b["refs"].as_array().cloned().unwrap_or_default() {
        let name = super::basename(r["name"].as_str().unwrap_or(""));
        if name.is_empty() {
            continue;
        }
        if !name.is_ascii() {
            return Err(bad(format!("素材檔名有非 ASCII 字元，tela 會讀不到：{name}")));
        }
        if !app.paths.input.join(&name).is_file() {
            return Err(bad(format!("素材不在 ComfyUI 的 input 資料夾：{name}")));
        }
        refs.push(json!({ "name": name, "kind": r["kind"].as_str().unwrap_or("image") }));
    }

    let params = json!({
        "engine": "tela",
        "h3_mode": "tela",
        "prompt": prompt,
        "seconds": seconds,
        "width": width,
        "height": height,
        "frames": frame_count,
        "steps": steps,
        "sampler": sampler,
        "seed": seed,
        "audio": audio,
        "refs": refs,
    });
    let info = json!({
        "mode": "video",
        "family": "h3",
        "engine": "tela",
        "prompt": prompt,
        "seed": seed.max(0),
        "width": width,
        "height": height,
        "frames": frame_count,
    });
    let id = super::api_film_tela::reserve_local(|| {
        tela::new_job(&params, width, height, frame_count, steps)
    })?;
    if let Err(e) = app.db.add_job(&id, &params, &info) {
        tela::fail(&id, &e.to_string());
        return Err(bad(e.to_string()));
    }
    let worker = app.clone();
    let job_id = id.clone();
    tokio::spawn(async move { run_job(worker, job_id).await });
    ok(json!({ "ok": true, "job": id }))
}

/// GET /api/tela/state?job=：進度（引擎沒有進度事件，用已用時間估）
pub async fn state(Query(q): Query<HashMap<String, String>>) -> ApiResult {
    let id = q.get("job").cloned().unwrap_or_default();
    let job = tela::job(&id).ok_or_else(|| bad("沒有這支任務"))?;
    let now = tela::now_ms();
    let started = job["started_ms"].as_i64().unwrap_or(0);
    let finished = job["finished_ms"].as_i64().unwrap_or(0);
    let elapsed = if started > 0 {
        (if finished > 0 { finished } else { now }) - started
    } else {
        0
    };
    let expected = job["expected_ms"].as_i64().unwrap_or(0);
    let running = job["status"] == json!("running");
    ok(json!({
        "ok": true,
        "id": id,
        "status": job["status"],
        "phase": job["phase"],
        "elapsed_ms": elapsed.max(0),
        "eta_ms": if running { (expected - elapsed).max(0) } else { 0 },
        "expected_ms": expected,
        "params": job["params"],
        "result": job["result"],
        "error": job["error"],
        "saved_image": job["saved"],
    }))
}

/// GET /api/tela/file?job=：成品（給 <video> 播）
pub async fn file(Query(q): Query<HashMap<String, String>>) -> ApiResult {
    let id = q.get("job").cloned().unwrap_or_default();
    let path = tela::out_path(&id).ok_or_else(|| bad("這支還沒有成品"))?;
    file_response(path, None).await
}

/// POST /api/tela/save：把成品收進圖庫（複製到 output\AnimaWeb\tela ＋ 記一筆 images）
pub async fn save(State(app): State<Shared>, Body(b): Body) -> ApiResult {
    let id = b["job"].as_str().unwrap_or("").to_string();
    let job = tela::job(&id).ok_or_else(|| bad("沒有這支任務"))?;
    if job["status"] != json!("done") {
        return Err(bad("這支還沒做完"));
    }
    if let Some(image_id) = job["saved"].as_i64() {
        return ok(json!({ "ok": true, "id": image_id }));
    }
    let src = tela::out_path(&id).ok_or_else(|| bad("找不到成品檔"))?;
    let stem = src
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| id.clone());
    let name = format!("{stem}_00001_.mp4");
    let sub = "AnimaWeb/tela";
    let dst = app.paths.output.join(sub).join(&name);
    if let Some(dir) = dst.parent() {
        tokio::fs::create_dir_all(dir)
            .await
            .map_err(|e| bad(format!("建不了資料夾：{e}")))?;
    }
    tokio::fs::copy(&src, &dst)
        .await
        .map_err(|e| bad(format!("複製成品失敗：{e}")))?;

    let params = job["params"].clone();
    let mut info = json!({
        "mode": "video",
        "family": "h3",
        "engine": "tela",
        "prompt": params["prompt"],
        "seed": params["seed"],
    });
    if let Some(result) = job["result"].as_object() {
        for key in ["width", "height", "frames", "dit_ms", "encode_ms", "decode_ms", "wall_ms"] {
            if let Some(v) = result.get(key) {
                info[key] = v.clone();
            }
        }
    }
    let image_id = app
        .db
        .add_image(&name, sub, "output", &info, &params, Some(&id))
        .map_err(|e| bad(e.to_string()))?;
    tela::mark_saved(&id, image_id);
    let image = app
        .db
        .image(image_id)
        .ok()
        .flatten()
        .map(Value::Object)
        .unwrap_or(Value::Null);
    app.hub.send(json!({ "type": "image", "job": id, "image": image }));
    ok(json!({ "ok": true, "id": image_id, "name": name, "subfolder": sub }))
}

/// POST /api/tela/stop：停掉目前這支（tela 沒有取消 API，只能關掉 serve）
pub async fn stop(Query(q): Query<HashMap<String, String>>) -> ApiResult {
    let running = tela::running();
    if q.get("job").is_some_and(|id| !running.contains(id)) {
        return Err(bad("這支任務沒有在執行"));
    }
    for id in running {
        tela::fail(&id, "使用者停止");
    }
    tela::stop();
    ok(json!({ "ok": true }))
}

/// POST /api/tela/idle：讓引擎放掉 VRAM（模型留在主機記憶體，下次快）
pub async fn idle() -> ApiResult {
    if !tela::running().is_empty() {
        return Err(bad("拍攝中，請先停止或等完成"));
    }
    let v = tela::free_vram().await;
    ok(json!({ "ok": true, "tela": v }))
}

async fn run_job(app: Shared, id: String) {
    if let Err(e) = run_job_inner(&app, &id).await {
        tela::fail(&id, &e);
        let _ = app.db.set_job(&id, "error", Some(&e));
    }
}

async fn run_job_inner(app: &Shared, id: &str) -> Result<(), String> {
    let job = tela::job(id).ok_or_else(|| "任務不見了".to_string())?;
    let params = job["params"].clone();
    tela::start(id);
    let _ = app.db.set_job(id, "running", None);

    // tela 要整張顯卡：ComfyUI 正在跑任務時不動它，直接請使用者等一下
    if let Ok(queue) = app.comfy.get("/queue").await {
        let busy = queue["queue_running"].as_array().map_or(0, Vec::len)
            + queue["queue_pending"].as_array().map_or(0, Vec::len);
        if busy > 0 {
            return Err("ComfyUI 正在跑任務：tela 要整張顯卡，等它跑完再按一次".to_string());
        }
        let _ = app
            .comfy
            .post("/free", &json!({ "unload_models": true, "free_memory": true }))
            .await;
    }

    // 素材複製到純 ASCII 的暫存區（中文路徑會讓 tela 的 ffmpeg 讀不到）
    let in_dir = tela::stage(&app.paths, "in");
    tokio::fs::create_dir_all(&in_dir)
        .await
        .map_err(|e| format!("建不了暫存資料夾：{e}"))?;
    let no_refs: Vec<Value> = Vec::new();
    let mut refs: Vec<String> = Vec::new();
    for (i, r) in params["refs"].as_array().unwrap_or(&no_refs).iter().enumerate() {
        let name = r["name"].as_str().unwrap_or("");
        let src = app.paths.input.join(name);
        let ext = Path::new(name).extension().and_then(|e| e.to_str()).unwrap_or("png");
        let dst = in_dir.join(format!("{id}_{i}.{ext}"));
        tokio::fs::copy(&src, &dst)
            .await
            .map_err(|e| format!("複製素材失敗（{name}）：{e}"))?;
        refs.push(dst.to_string_lossy().to_string());
    }

    tela::set_phase(id, "running", "叫醒 tela");
    tela::ensure(&app.paths).await?;

    let out_dir = tela::stage(&app.paths, "out");
    tokio::fs::create_dir_all(&out_dir)
        .await
        .map_err(|e| format!("建不了輸出資料夾：{e}"))?;
    let out = out_dir.join(format!("{id}.mp4"));
    let width = params["width"].as_i64().unwrap_or(736);
    let height = params["height"].as_i64().unwrap_or(1312);
    let body = json!({
        "refs": refs,
        "prompt": params["prompt"],
        "size": format!("{width}x{height}"),
        "frames": params["frames"],
        "steps": params["steps"],
        "sampler": params["sampler"],
        "seed": params["seed"],
        "audio": params["audio"],
        "out": out.to_string_lossy().to_string(),
    });
    tela::set_phase(id, "running", "取樣＋解碼");
    let result = tela::render(&body).await?;
    tela::finish(id, &result);
    let _ = app.db.set_job(id, "done", None);
    Ok(())
}
