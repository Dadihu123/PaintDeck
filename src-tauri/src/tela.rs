//! Tela 引擎（MiniMax-H3 的原生 C++/CUDA 實作）整合。
//!
//! tela.exe 跟 ComfyUI 一樣是外部行程：這裡只負責起停、送渲染、看進度、把成品交回去，
//! 不碰 CUDA。引擎自己的 HTTP 只有 /health、/free、/render（同步、沒有進度事件），所以
//! 進度由這裡按「已用時間 ÷ 預估時間」估算給網頁。
//!
//! 路徑規矩：tela 把路徑交給 ffmpeg／ffprobe 時不會轉碼，含中文就壞掉。所有交給它的
//! 檔案都先複製到 `<data>\tela`（純 ASCII）底下的暫存區。

use crate::paths::Paths;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// 引擎自己開的 HTTP 埠（只綁 127.0.0.1）
pub const PORT: u16 = 8765;
/// 出完片閒置這麼久就關掉 serve，把 VRAM／主機記憶體還回去
const IDLE_SECS: u64 = 90;
/// 預估時間的基準：0.92 MP、73 格、6 步大約 90 秒（RTX 3090 實測）
const BASE_MS: f64 = 90_000.0;

static STATE: LazyLock<Mutex<Inner>> = LazyLock::new(|| Mutex::new(Inner::default()));
static SPAWN: LazyLock<tokio::sync::Mutex<()>> = LazyLock::new(|| tokio::sync::Mutex::new(()));
static WATCH: LazyLock<()> = LazyLock::new(|| {
    tokio::spawn(async {
        loop {
            tokio::time::sleep(Duration::from_secs(20)).await;
            if should_idle() {
                stop();
            }
        }
    });
});
static NEXT: AtomicI64 = AtomicI64::new(1);

#[derive(Default)]
struct Inner {
    child: Option<Child>,
    last_used: Option<Instant>,
    jobs: HashMap<String, Value>,
    order: Vec<String>,
}

fn lock() -> std::sync::MutexGuard<'static, Inner> {
    STATE.lock().unwrap_or_else(|e| e.into_inner())
}

/// 毫秒時間戳（工作紀錄用）
pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

// ---------------------------------------------------------------- 路徑與參數

/// tela.exe：`<資料>\tools\tela\bin\tela.exe`
pub fn exe(app: &Paths) -> PathBuf {
    app.data
        .join("tools")
        .join("tela")
        .join("bin")
        .join(crate::paths::exe("tela"))
}

/// ComfyUI 的 models 資料夾（權重放在那裡，跟 ComfyUI 共用）
pub fn models(app: &Paths) -> PathBuf {
    app.comfy_root.join("models")
}

/// 暫存區（一律 ASCII）：`<資料>\tela\in` 與 `\out`
pub fn stage(app: &Paths, part: &str) -> PathBuf {
    app.data.join("tela").join(part)
}

fn read_dir(path: &Path) -> Vec<String> {
    std::fs::read_dir(path)
        .map(|it| {
            it.filter_map(|e| e.ok())
                .map(|e| e.file_name().to_string_lossy().to_string())
                .collect()
        })
        .unwrap_or_default()
}

/// 自動挑一份能用的 H3 INT4 權重：ref2va 的 int4 優先，其次任何 int4
pub fn checkpoint(app: &Paths) -> String {
    let all = read_dir(&models(app).join("diffusion_models"));
    let pick = |need: &[&str]| {
        all.iter()
            .find(|f| need.iter().all(|n| f.to_lowercase().contains(n)))
            .cloned()
    };
    pick(&["ref2va", "int4"])
        .or_else(|| pick(&["int4"]))
        .or_else(|| pick(&["ref2va"]))
        .or_else(|| pick(&["fl2va"]))
        .unwrap_or_default()
}

/// 6 步配方用的 LoRA（有就自動掛上）
pub fn lora(app: &Paths) -> String {
    let want = "pika_h3_flex_ref2va_v1_bf16.safetensors";
    if read_dir(&models(app).join("loras")).iter().any(|f| f == want) {
        format!("{want}:1.0:branch")
    } else {
        String::new()
    }
}

/// 子行程的 PATH：tela 要 cublasLt，也要 ffmpeg／ffprobe，這兩個都在繪匣的 tools 底下
fn path_env(app: &Paths) -> std::ffi::OsString {
    let mut dirs: Vec<PathBuf> = Vec::new();
    let tools = app.data.join("tools");
    if let Some(f) = crate::studio::find_ffmpeg_in(&tools) {
        if let Some(bin) = f.parent() {
            dirs.push(bin.to_path_buf());
        }
    }
    let torch = app
        .comfy_root
        .parent()
        .map(|p| p.join("python").join("Lib").join("site-packages").join("torch").join("lib"));
    if let Some(t) = torch.filter(|p| p.is_dir()) {
        dirs.push(t);
    }
    if let Some(bin) = exe(app).parent() {
        dirs.push(bin.to_path_buf());
    }
    if let Some(old) = std::env::var_os("PATH") {
        dirs.extend(std::env::split_paths(&old));
    }
    std::env::join_paths(dirs).unwrap_or_default()
}

/// 秒數 → 格數：H3 只吃 17k+5
pub fn frames(seconds: f64) -> i64 {
    let s = if seconds.is_finite() { seconds.clamp(1.0, 15.0) } else { 5.0 };
    let n = (s * 24.0).round().max(5.0) as i64;
    n + (5 - n % 17).rem_euclid(17)
}

/// 畫質 → 對齊 32 的寬高（跟 h3.rs 的 quality_pixels 同一個換算：1024×1024＝1MP）
pub fn canvas(aspect: &str, quality: &str) -> (i64, i64) {
    let mp: f64 = match quality {
        "fast" => 0.4,
        "high" => 0.98,
        _ => 0.6,
    };
    let (aw, ah) = match aspect {
        "9:16" => (9.0, 16.0),
        "1:1" => (1.0, 1.0),
        "4:3" => (4.0, 3.0),
        "3:4" => (3.0, 4.0),
        "21:9" => (21.0, 9.0),
        _ => (16.0, 9.0),
    };
    let scale = (mp * 1_048_576.0 / (aw * ah)).sqrt();
    let align = |v: f64| ((v * scale / 32.0).round() as i64 * 32).max(32);
    (align(aw), align(ah))
}

/// 畫面上的預估秒數（只拿來畫進度條）
fn expected_ms(width: i64, height: i64, frames: i64, steps: i64) -> i64 {
    let mp = (width.max(32) as f64) * (height.max(32) as f64) / 966_000.0;
    let ms = BASE_MS * mp * (frames.max(1) as f64 / 73.0) * (steps.max(1) as f64 / 6.0);
    ms.clamp(20_000.0, 3_600_000.0) as i64
}

// ---------------------------------------------------------------- 工作紀錄

/// 開一筆工作（狀態在記憶體，任務面板要的紀錄另外寫進 db）
pub fn new_job(params: &Value, width: i64, height: i64, frame_count: i64, steps: i64) -> String {
    let id = format!(
        "tela-{:x}-{:04x}",
        now_ms(),
        (NEXT.fetch_add(1, Ordering::Relaxed) & 0xffff) as u16
    );
    let job = json!({
        "id": id,
        "status": "queued",
        "phase": "排隊",
        "created_ms": now_ms(),
        "started_ms": 0,
        "finished_ms": 0,
        "expected_ms": expected_ms(width, height, frame_count, steps),
        "params": params,
        "result": Value::Null,
        "error": "",
        "saved": Value::Null,
        "out": "",
    });
    let mut g = lock();
    g.jobs.insert(id.clone(), job);
    g.order.push(id.clone());
    if g.order.len() > 60 {
        let drop = g.order.remove(0);
        g.jobs.remove(&drop);
    }
    id
}

fn update(id: &str, f: impl FnOnce(&mut Value)) -> Option<Value> {
    let mut g = lock();
    let job = g.jobs.get_mut(id)?;
    f(job);
    Some(job.clone())
}

pub fn job(id: &str) -> Option<Value> {
    lock().jobs.get(id).cloned()
}

pub fn set_phase(id: &str, status: &str, phase: &str) {
    update(id, |j| {
        j["status"] = json!(status);
        j["phase"] = json!(phase);
    });
}

pub fn start(id: &str) {
    update(id, |j| {
        j["status"] = json!("running");
        j["phase"] = json!("準備素材");
        j["started_ms"] = json!(now_ms());
    });
}

pub fn finish(id: &str, result: &Value) {
    let out = result["out"].as_str().unwrap_or("").to_string();
    update(id, |j| {
        j["status"] = json!("done");
        j["phase"] = json!("完成");
        j["finished_ms"] = json!(now_ms());
        j["result"] = result.clone();
        j["out"] = json!(out);
    });
    touch();
}

pub fn fail(id: &str, message: &str) {
    update(id, |j| {
        j["status"] = json!("error");
        j["phase"] = json!("失敗");
        j["finished_ms"] = json!(now_ms());
        j["error"] = json!(message);
    });
}

pub fn mark_saved(id: &str, image_id: i64) {
    update(id, |j| j["saved"] = json!(image_id));
}

pub fn out_path(id: &str) -> Option<PathBuf> {
    let path = job(id)?.get("out")?.as_str()?.to_string();
    if path.is_empty() {
        return None;
    }
    Some(PathBuf::from(path))
}

pub fn running() -> Vec<String> {
    lock()
        .jobs
        .values()
        .filter(|j| matches!(j["status"].as_str(), Some("queued" | "running")))
        .filter_map(|j| j["id"].as_str().map(str::to_owned))
        .collect()
}

pub fn recent(n: usize) -> Vec<Value> {
    let g = lock();
    g.order.iter().rev().take(n).filter_map(|id| g.jobs.get(id).cloned()).collect()
}

fn should_idle() -> bool {
    let g = lock();
    if g.child.is_none() {
        return false;
    }
    if g.jobs.values().any(|j| matches!(j["status"].as_str(), Some("queued" | "running"))) {
        return false;
    }
    g.last_used.map(|t| t.elapsed().as_secs() >= IDLE_SECS).unwrap_or(true)
}

/// 有人用的時候記一下時間（閒置回收用）
pub fn touch() {
    if let Ok(mut g) = STATE.lock() {
        g.last_used = Some(Instant::now());
    }
    LazyLock::force(&WATCH);
}

// ---------------------------------------------------------------- 引擎（tela serve）

fn client(timeout: Duration) -> Option<reqwest::Client> {
    reqwest::Client::builder().timeout(timeout).build().ok()
}

/// 引擎活著就回它的 /health 內容
pub async fn health() -> Option<Value> {
    let c = client(Duration::from_millis(1500))?;
    let r = c.get(format!("http://127.0.0.1:{PORT}/health")).send().await.ok()?;
    if !r.status().is_success() {
        return None;
    }
    let v: Value = r.json().await.ok()?;
    if v["ok"] == json!(true) {
        Some(v)
    } else {
        None
    }
}

/// 沒有引擎就開一個（等它 ready），已經有就直接回
pub async fn ensure(app: &Paths) -> Result<(), String> {
    if health().await.is_some() {
        touch();
        return Ok(());
    }
    let _guard = SPAWN.lock().await;
    if health().await.is_some() {
        touch();
        return Ok(());
    }

    let bin = exe(app);
    if !bin.is_file() {
        let shown = bin.display();
        return Err(format!("找不到 tela 引擎：{shown}"));
    }
    let ckpt = checkpoint(app);
    if ckpt.is_empty() {
        return Err("models\\diffusion_models 裡沒有可用的 H3 INT4 權重（要先下載）".to_string());
    }

    let mut cmd = Command::new(&bin);
    cmd.arg("serve")
        .arg("--models")
        .arg(models(app))
        .arg("--checkpoint")
        .arg(&ckpt)
        .arg("--quant")
        .arg("dit=int4")
        .arg("--quant")
        .arg("vae-dec=int8")
        .arg("--lora")
        .arg("none")
        .arg("--preload-codecs")
        .arg("off")
        .arg("--listen")
        .arg(format!("127.0.0.1:{PORT}"));
    let lora = lora(app);
    if !lora.is_empty() {
        cmd.arg("--lora").arg(&lora);
    }
    if let Some(dir) = bin.parent() {
        cmd.current_dir(dir);
    }
    cmd.env("PATH", path_env(app));
    cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW：不要跳出黑視窗
    }
    let mut child = cmd.spawn().map_err(|e| format!("開不起 tela：{e}"))?;

    for _ in 0..180 {
        tokio::time::sleep(Duration::from_secs(1)).await;
        if health().await.is_some() {
            if let Ok(mut g) = STATE.lock() {
                g.child = Some(child);
                g.last_used = Some(Instant::now());
            }
            LazyLock::force(&WATCH);
            return Ok(());
        }
        if matches!(child.try_wait(), Ok(Some(_))) {
            break;
        }
    }
    let _ = child.kill();
    Err("tela 沒能在 180 秒內啟動（多半是主機記憶體不足：文字編碼器要 25.6 GB 連續記憶體）".to_string())
}

/// 送一支渲染（同步回應，長片可能好幾分鐘）
pub async fn render(body: &Value) -> Result<Value, String> {
    let c = client(Duration::from_secs(45 * 60)).ok_or_else(|| "建不出 HTTP client".to_string())?;
    let r = c
        .post(format!("http://127.0.0.1:{PORT}/render"))
        .json(body)
        .send()
        .await
        .map_err(|e| format!("連不上 tela：{e}"))?;
    let status = r.status();
    let text = r.text().await.unwrap_or_default();
    let v: Value = serde_json::from_str(&text).unwrap_or_else(|_| json!({ "ok": false, "error": text }));
    if status.is_success() && v["ok"] == json!(true) {
        touch();
        Ok(v)
    } else {
        let msg = v["error"].as_str().unwrap_or("tela 渲染失敗").to_string();
        Err(msg)
    }
}

/// 讓引擎放掉 VRAM（模型留在主機記憶體，下次快）
pub async fn free_vram() -> Option<Value> {
    let c = client(Duration::from_secs(30))?;
    let r = c.post(format!("http://127.0.0.1:{PORT}/free")).json(&json!({})).send().await.ok()?;
    r.json().await.ok()
}

/// 關掉 serve（工作中就是取消；tela 沒有取消 API，只能砍行程）
pub fn stop() {
    let child = {
        let mut g = lock();
        g.child.take()
    };
    if let Some(mut c) = child {
        let _ = c.kill();
        let _ = c.wait();
    }
}

/// serve 是不是我們開的（給狀態頁看）
pub fn serve_running() -> bool {
    lock().child.is_some()
}
