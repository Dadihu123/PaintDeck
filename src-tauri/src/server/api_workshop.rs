//! 工坊的後端（2026-12-07）。
//!
//! BEN3 摳圖（繪匣自己跑 onnxruntime）
//!   GET  /api/workshop/matte/status    模型裝了沒、要下載多大的檔
//!   POST /api/workshop/matte/install   下載模型（fp32 456MB，走 dl.rs 的續傳；進度用 ws 廣播）
//!   POST /api/workshop/matte           {gallery_id | image} → 摳好的透明 PNG（直接進圖庫）
//!
//! UnlimitedSVG「AI 重畫」（ComfyUI 工作流：節點包＋3.5GB 模型）
//!   GET  /api/workshop/svg/status      節點裝了沒、有哪些模型版本、ComfyUI 連上沒
//!   POST /api/workshop/svg/install     {part:"node"|"model", variant?} → 複製節點包／下載模型
//!   POST /api/workshop/svg             {image, …} → 真的跑一次圖，回 SVG 文字＋預覽圖（進圖庫）
//!
//! 為什麼 SVG 要自己開一條路：繪匣既有的工作流執行器（image_wf.rs）會把每個輸出節點換成 SaveImage，
//! SaveSVGNode 沒有 images 輸入，走那條會被改壞。這裡直接組 5 個節點送 /prompt、自己輪詢 /history、
//! 再用 comfy.view 把 .svg 收回來（順便讓模型輸出的預覽圖進圖庫，一眼看得到結果）。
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
    // 換版殘留：舊的 512 int8 模型（148MB）已經不用了，新的裝好就一起收掉
    let old = crate::matte::dir(&data).join("ben3-512-int8-g16-fp16.onnx");
    if old.is_file() && old != dest {
        let _ = blocking(move || std::fs::remove_file(&old).map_err(|e| e.to_string())).await;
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

// ---------------------------------------------------------------- UnlimitedSVG（AI 重畫）
// 節點包隨程式附在 resources/extras/unlimitedsvg（10.6MB，含 tokenizer），安裝時複製到 ComfyUI/custom_nodes。
// 模型放 ComfyUI/models/text_encoders（節點自己會挑檔名含 unlimited 的那個）。
const SVG_NODE_DIR: &str = "ComfyUI_UnlimitedSVG";
/// 可以選的權重：key、檔名、大小、下載網址。
/// 2026-12-09 實測：T8star 轉的三個量化檔（int8/w6a8/w4a8）是給另一套節點
/// （T8mars/Comfyui-Unlimited-SVG-T8）用的，肥貓這包節點讀不到（它要 experts.<i>.gate_proj.*），
/// 一載入就報「no MoE expert weights found」。所以預設改成**百度原版 BF16**（6.67GB，張量命名就是節點要的），
/// 量化檔留著但標「另一套節點才吃」。
const SVG_MODELS: [(&str, &str, u64, &str); 4] = [
    ("bf16", "unlimited-svg-bf16.safetensors", 6_672_547_088, "https://huggingface.co/baidu/Unlimited-SVG/resolve/main/model-00001-of-000001.safetensors"),
    ("int8", "unlimited-svg-int8-convrot.safetensors", 3_487_540_327, "https://huggingface.co/t8star/Unlimited-SVG-Comfy/resolve/main/converted/unlimited-svg-int8-convrot.safetensors"),
    ("w6a8", "unlimited-svg-quality-w6a8.safetensors", 2_980_725_067, "https://huggingface.co/t8star/Unlimited-SVG-Comfy/resolve/main/converted/unlimited-svg-quality-w6a8.safetensors"),
    ("w4a8", "unlimited-svg-hybrid-w4a8.safetensors", 2_346_340_704, "https://huggingface.co/t8star/Unlimited-SVG-Comfy/resolve/main/converted/unlimited-svg-hybrid-w4a8.safetensors"),
];

fn svg_node_dir(app: &Shared) -> PathBuf {
    app.paths.comfy_root.join("custom_nodes").join(SVG_NODE_DIR)
}
fn svg_model_dir(app: &Shared) -> PathBuf {
    app.paths.comfy_root.join("models").join("text_encoders")
}
/// 已經裝好的權重檔名（先看 MODEL 清單裡的那三個）
fn svg_models_on_disk(app: &Shared) -> Vec<String> {
    let dir = svg_model_dir(app);
    SVG_MODELS
        .iter()
        .map(|(_, f, _, _)| *f)
        .filter(|f| dir.join(f).is_file())
        .map(str::to_owned)
        .collect()
}

/// major.minor 比大小（ComfyUI 的版本字串像 0.46.4；比不過就當作不舊，不要亂擋）
fn version_lt(v: &str, major: u32, minor: u32) -> bool {
    let mut it = v.trim().split('.').filter_map(|p| p.parse::<u32>().ok());
    match (it.next(), it.next()) {
        (Some(a), Some(b)) => (a, b) < (major, minor),
        _ => false,
    }
}

pub async fn svg_status(State(app): State<Shared>) -> ApiResult {
    let node = svg_node_dir(&app).join("__init__.py").is_file();
    let models = svg_models_on_disk(&app);
    let registered = comfy_has_svg_node(&app).await;
    // 節點包用到 comfy.text_encoders.token_stream（ComfyUI 0.47 才有）：版本太舊時就算裝了也載不進去，
    // 直接把「為什麼」回給前端，不要讓使用者一直按重開
    let ver = app
        .comfy
        .get("/system_stats")
        .await
        .ok()
        .and_then(|v| v.pointer("/system/comfyui_version").and_then(Value::as_str).map(str::to_owned))
        .unwrap_or_default();
    // 不用等節點裝上去才判斷：版本不夠時那包永遠載不進去，直接先講
    let old_comfy = !registered && !ver.is_empty() && version_lt(&ver, 0, 47);
    ok(json!({
        "node": node,
        "models": models,
        "variants": SVG_MODELS.iter().map(|(k, f, s, _)| json!({"key": k, "file": f, "size": s})).collect::<Vec<_>>(),
        "comfy": app.comfy.live().online,
        // 節點剛裝好要重開 ComfyUI 才會註冊
        "comfy_version": ver,
        "too_old": old_comfy,
        "restart_needed": node && !registered && !old_comfy,
    }))
}

async fn comfy_has_svg_node(app: &Shared) -> bool {
    app.comfy.object_info("UnlimitedSVG_Generate").await.is_ok()
}

/// 安裝：node＝複製隨附的節點包；model＝下載權重（可續傳，進度走 ws）
pub async fn svg_install(State(app): State<Shared>, Body(body): Body) -> ApiResult {
    static INSTALLING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _g = INSTALLING.lock().await;
    match body.get("part").and_then(Value::as_str) {
        Some("node") => {
            let src = app.paths.res.join("extras").join("unlimitedsvg").join(SVG_NODE_DIR);
            if !src.join("__init__.py").is_file() {
                return Err(internal(format!("程式裡找不到節點包：{}", src.display())));
            }
            let dst = svg_node_dir(&app);
            let dst2 = dst.clone();
            blocking(move || copy_dir(&src, &dst2)).await.map_err(|e| bad(format!("複製節點包失敗：{e}")))?;
            ok(json!({"ok": true, "part": "node", "dir": dst.to_string_lossy(), "restart": true}))
        }
        Some("model") => {
            let key = body.get("variant").and_then(Value::as_str).unwrap_or("bf16");
            let Some((_, file, size, url)) = SVG_MODELS.iter().find(|(k, _, _, _)| *k == key) else {
                return Err(bad(format!("不認得的版本：{key}")));
            };
            let dir = svg_model_dir(&app);
            let dst = dir.join(file);
            if dst.is_file() {
                return ok(json!({"ok": true, "part": "model", "file": file, "fresh": false}));
            }
            blocking({
                let dir = dir.clone();
                move || std::fs::create_dir_all(&dir).map_err(|e| format!("建立 text_encoders 失敗：{e}"))
            })
            .await
            .map_err(|e| bad(format!("建立 text_encoders 失敗：{e}")))?;
            let url = (*url).to_string();
            let client = reqwest::Client::builder()
                .proxy(crate::net::proxy())
                .user_agent("Mozilla/5.0 (anima-app workshop)")
                .connect_timeout(std::time::Duration::from_secs(20))
                .read_timeout(std::time::Duration::from_secs(90))
                .build()
                .map_err(|e| internal(e.to_string()))?;
            let hub = app.hub.clone();
            let job = crate::dl::Job { size: Some(*size), ..crate::dl::Job::new(&client, &url) };
            let got = crate::dl::fetch(&job, crate::dl::Dest::Path(dst.clone()), &mut |done, total| {
                hub.send(json!({"type": "workshop", "kind": "svg_download", "done": done, "total": total}));
            })
            .await
            .map_err(|e| bad(format!("下載 UnlimitedSVG 權重失敗：{e}")))?;
            ok(json!({"ok": true, "part": "model", "file": file, "fresh": true, "path": got.to_string_lossy()}))
        }
        other => Err(bad(format!("part 要是 node 或 model（收到 {other:?}）"))),
    }
}

/// 把資料夾複製過去（節點包不大，直接整個覆蓋；ComfyUI 不載 .disabled，所以先寫暫存再改名）
fn copy_dir(src: &std::path::Path, dst: &std::path::Path) -> Result<(), String> {
    fn walk(from: &std::path::Path, to: &std::path::Path) -> Result<(), String> {
        std::fs::create_dir_all(to).map_err(|e| e.to_string())?;
        for entry in std::fs::read_dir(from).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            let p = entry.path();
            let q = to.join(entry.file_name());
            if p.is_dir() {
                walk(&p, &q)?;
            } else {
                std::fs::copy(&p, &q).map_err(|e| format!("{}：{e}", p.display()))?;
            }
        }
        Ok(())
    }
    let tmp = dst.with_file_name(format!("{SVG_NODE_DIR}-installing.disabled"));
    let _ = std::fs::remove_dir_all(&tmp);
    walk(src, &tmp)?;
    if dst.exists() {
        std::fs::remove_dir_all(dst).map_err(|e| format!("舊的節點包刪不掉（ComfyUI 可能正在用）：{e}"))?;
    }
    std::fs::rename(&tmp, dst).map_err(|e| format!("改名失敗：{e}"))?;
    Ok(())
}

/// 真的跑一次 AI 重畫：LoadImage → Loader → Generate → SaveSVG（＋SaveImage 預覽）
pub async fn svg(State(app): State<Shared>, Body(body): Body) -> ApiResult {
    if !app.comfy.live().online {
        return Err(bad("ComfyUI 沒有連線：AI 重畫要靠它跑（工坊上面那顆燈是紅的就先開 ComfyUI）"));
    }
    if !comfy_has_svg_node(&app).await {
        return Err(bad("ComfyUI 還沒註冊 UnlimitedSVG 節點：先按「安裝節點」，裝完重開 ComfyUI"));
    }
    let models = svg_models_on_disk(&app);
    let want = body.get("variant").and_then(Value::as_str).unwrap_or("");
    // 指定的版本有裝就用它，沒指定（或那個版本不在）就用第一個裝好的
    let by_variant = SVG_MODELS
        .iter()
        .find(|(k, _, _, _)| *k == want)
        .map(|(_, f, _, _)| f.to_string())
        .filter(|f| models.iter().any(|m| m == f));
    let ckpt = by_variant
        .or_else(|| models.first().cloned())
        .ok_or_else(|| bad("還沒有 UnlimitedSVG 權重：先按「下載模型」（2.3～3.5GB）"))?;
    let image = body.get("image").and_then(Value::as_str).ok_or_else(|| bad("缺少 image（先上傳一張圖）"))?;
    if image.is_empty() || image.contains(['/', '\\', ':']) {
        return Err(bad("image 只收 input 資料夾裡的檔名"));
    }
    let num = |k: &str, d: i64, lo: i64, hi: i64| body.get(k).and_then(Value::as_i64).unwrap_or(d).clamp(lo, hi);
    let fnum = |k: &str, d: f64, lo: f64, hi: f64| body.get(k).and_then(Value::as_f64).unwrap_or(d).clamp(lo, hi);
    let max_tokens = num("max_tokens", 16384, 256, 31000);
    let seed = num("seed", 0, 0, i64::MAX);
    let nodes = json!({
        "1": {"class_type": "LoadImage", "inputs": {"image": image}},
        "2": {"class_type": "UnlimitedSVG_Loader", "inputs": {"ckpt": ckpt, "dtype": "auto"}},
        "3": {"class_type": "UnlimitedSVG_Generate", "inputs": {
            "model": ["2", 0], "image": ["1", 0],
            "max_tokens": max_tokens, "no_repeat_ngram_size": num("no_repeat_ngram_size", 35, 0, 200),
            "sampling": body.get("sampling").and_then(Value::as_str).unwrap_or("greedy"),
            "temperature": fnum("temperature", 0.6, 0.0, 2.0),
            "top_p": fnum("top_p", 0.95, 0.0, 1.0), "top_k": num("top_k", 64, 0, 1000),
            "repetition_penalty": fnum("repetition_penalty", 1.05, 0.0, 3.0),
            "seed": seed, "preview_size": 1024, "spec_draft": 0, "fast_decode": true
        }},
        "4": {"class_type": "SaveSVGNode", "inputs": {"svg": ["3", 1], "filename_prefix": "workshop/svg"}},
        "5": {"class_type": "SaveImage", "inputs": {"images": ["3", 2], "filename_prefix": "AnimaWeb/svg"}}
    });
    let pid = app.comfy.submit(&nodes, &json!({})).await.map_err(|e| bad(e.0))?;
    // 等到跑完（最多 20 分鐘：複雜照片可以到 10k+ token）
    let mut svg_file: Option<(String, String)> = None;
    let mut png_file: Option<(String, String)> = None;
    for _ in 0..800 {
        tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
        let Ok(h) = app.comfy.get(&format!("/history/{pid}")).await else { continue };
        let Some(entry) = h.get(&pid) else { continue };
        if let Some(err) = entry.pointer("/status/messages").and_then(Value::as_array).and_then(|m| {
            m.iter().find(|x| x.get(0).and_then(Value::as_str) == Some("execution_error"))
        }) {
            return Err(bad(format!("ComfyUI 執行失敗：{}", err.get(1).cloned().unwrap_or(Value::Null))));
        }
        let outputs = entry.get("outputs").cloned().unwrap_or(Value::Null);
        // SaveSVGNode 的輸出**也掛在 "images" 底下**（2026-12-09 實測：workshop/svg_00001_.svg），
        // 所以不能靠鍵名分，只能看副檔名。
        for (_, o) in outputs.as_object().into_iter().flatten() {
            for (_k, list) in o.as_object().into_iter().flatten() {
                for f in list.as_array().into_iter().flatten() {
                    let Some(name) = f.get("filename").and_then(Value::as_str) else { continue };
                    let sub = f.get("subfolder").and_then(Value::as_str).unwrap_or("").to_string();
                    if name.to_lowercase().ends_with(".svg") {
                        svg_file = Some((name.to_string(), sub));
                    } else if name.to_lowercase().ends_with(".png") && png_file.is_none() {
                        png_file = Some((name.to_string(), sub));
                    }
                }
            }
        }
        // 有 SVG 就完成；只有 PNG 再把剩下幾輪等 SVG（節點是先存 SVG 再渲染 PNG）
        if svg_file.is_some() {
            break;
        }
    }
    let Some((name, sub)) = svg_file else {
        return Err(bad("等不到成品：ComfyUI 跑了但沒有輸出 SVG（看看 ComfyUI 視窗的最後幾行）"));
    };
    let bytes = app.comfy.view(&name, &sub, "output").await.map_err(|e| bad(e.0))?;
    let text = String::from_utf8_lossy(&bytes).to_string();
    // 存一份到資料夾（工坊的產物放這裡，圖庫收圖片、SVG 這種文字檔放這）
    let stamp = chrono::Local::now().format("%Y%m%d_%H%M%S").to_string();
    let keep = app.paths.data.join("workshop").join("svg");
    let saved = keep.join(format!("{stamp}.svg"));
    let saved_out = saved.clone();
    blocking({
        let keep = keep.clone();
        let text = text.clone();
        move || -> Result<(), String> {
            std::fs::create_dir_all(&keep).map_err(|e| e.to_string())?;
            std::fs::write(&saved, text).map_err(|e| e.to_string())
        }
    })
    .await
    .map_err(|e| bad(format!("存 SVG 失敗：{e}")))?;

    // 預覽圖（模型自己畫的那張）也收進圖庫，一眼看得到結果
    let mut preview = Value::Null;
    if let Some((png, psub)) = png_file {
        if let Ok(png_bytes) = app.comfy.view(&png, &psub, "output").await {
            let fname = format!("ws_svg_{stamp}_{:04x}_00001_.png", random_seed() & 0xffff);
            let dst = app.paths.output.join("AnimaWeb").join(&fname);
            let fname2 = fname.clone();
            let wrote = blocking(move || -> Result<(), String> {
                if let Some(p) = dst.parent() {
                    std::fs::create_dir_all(p).map_err(|e| e.to_string())?;
                }
                std::fs::write(&dst, &png_bytes).map_err(|e| e.to_string())
            })
            .await;
            if wrote.is_ok() {
                let info = json!({"mode": "svg", "prompt": "", "negative": "", "seed": seed, "width": 0, "height": 0});
                let params = json!({"mode": "svg", "model": "UnlimitedSVG", "prompt": "", "negative": "", "seed": seed, "width": 0, "height": 0});
                if let Ok(iid) = app.db.add_image(&fname2, "AnimaWeb", "output", &info, &params, None) {
                    preview = app.db.image(iid)?.map(Value::Object).unwrap_or(Value::Null);
                    app.hub.send(json!({"type": "image", "job": Value::Null, "image": preview}));
                }
            }
        }
    }
    ok(json!({"ok": true, "svg": text, "file": name, "saved": saved_out.to_string_lossy(), "preview": preview, "job": pid}))
}

// ---------------------------------------------------------------- 圖層拆分（Ming-Image-0.2-Design-Layer）
// 純正 ComfyUI 節點就能跑（TextEncodeMingImageEdit / EmptyQwenImageLayeredLatentImage / LatentCutToBatch），
// 不需要自訂節點包。權重來自 StudioYebisu 的 FineQuant 轉檔（DiT int8_bf16mix、TE w4a8_mix 較省）。
const LAYER_DIT: &str = "ming_image_0.2_design_layer_yebisu_int8_bf16mix.safetensors";
const LAYER_TE: &str = "ming_image_0.2_ling_mini_2.0_layer_yebisu_w4a8_mix.safetensors";
const LAYER_VAE: &str = "ming_image_vae_bf16.safetensors";
const LAYER_REPO: &str = "https://huggingface.co/StudioYebisu-ship-it/Ming-Image-0.2-Design-Layer-FineQuant-ComfyUI/resolve/main";

fn layer_files(app: &Shared) -> [(PathBuf, &'static str, u64, String); 3] {
    let models = app.paths.comfy_root.join("models");
    [
        (models.join("diffusion_models").join(LAYER_DIT), "diffusion_models", 6_773_543_702, format!("{LAYER_REPO}/diffusion_models/{LAYER_DIT}")),
        (models.join("text_encoders").join(LAYER_TE), "text_encoders", 10_123_422_451, format!("{LAYER_REPO}/text_encoders/{LAYER_TE}")),
        (models.join("vae").join(LAYER_VAE), "vae", 253_816_616, format!("{LAYER_REPO}/vae/{LAYER_VAE}")),
    ]
}

/// GET /api/workshop/layers/status：三個權重檔在不在（ComfyUI 節點是內建的，只確認線上）
pub async fn layers_status(State(app): State<Shared>) -> ApiResult {
    let files: Vec<Value> = layer_files(&app)
        .iter()
        .map(|(p, kind, size, _)| json!({"kind": kind, "file": p.file_name().map(|f| f.to_string_lossy().to_string()), "size": size, "installed": p.is_file()}))
        .collect();
    let ready = files.iter().all(|f| f["installed"] == true);
    let ver = app
        .comfy
        .get("/system_stats")
        .await
        .ok()
        .and_then(|v| v.pointer("/system/comfyui_version").and_then(Value::as_str).map(str::to_owned))
        .unwrap_or_default();
    ok(json!({"ready": ready, "files": files, "comfy": app.comfy.live().online, "comfy_version": ver}))
}

/// POST /api/workshop/layers/install：逐一下載缺的權重（17GB，會照順序、可重複呼叫續傳）
pub async fn layers_install(State(app): State<Shared>, Body(_body): Body) -> ApiResult {
    static INSTALLING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _g = INSTALLING.lock().await;
    let client = reqwest::Client::builder()
        .proxy(crate::net::proxy())
        .user_agent("Mozilla/5.0 (anima-app workshop)")
        .connect_timeout(std::time::Duration::from_secs(20))
        .read_timeout(std::time::Duration::from_secs(120))
        .build()
        .map_err(|e| internal(e.to_string()))?;
    let mut done_files = vec![];
    for (path, _kind, size, url) in layer_files(&app) {
        if path.is_file() {
            done_files.push(json!({"file": path.file_name().map(|f| f.to_string_lossy().to_string()), "fresh": false}));
            continue;
        }
        if let Some(dir) = path.parent() {
            blocking({
                let dir = dir.to_path_buf();
                move || std::fs::create_dir_all(&dir).map_err(|e| e.to_string())
            })
            .await
            .map_err(|e| bad(format!("建立資料夾失敗：{e}")))?;
        }
        let name = path.file_name().map(|f| f.to_string_lossy().to_string()).unwrap_or_default();
        let hub = app.hub.clone();
        let job = crate::dl::Job { size: Some(size), ..crate::dl::Job::new(&client, &url) };
        crate::dl::fetch(&job, crate::dl::Dest::Path(path.clone()), &mut |done, total| {
            hub.send(json!({"type": "workshop", "kind": "layer_download", "file": name, "done": done, "total": total}));
        })
        .await
        .map_err(|e| bad(format!("下載 {name} 失敗：{e}")))?;
        done_files.push(json!({"file": name, "fresh": true}));
    }
    ok(json!({"ok": true, "files": done_files}))
}

/// POST /api/workshop/layers：一張圖拆成多個透明圖層（每層一張 RGBA PNG，全部收進圖庫）
pub async fn layers(State(app): State<Shared>, Body(body): Body) -> ApiResult {
    if !app.comfy.live().online {
        return Err(bad("ComfyUI 沒有連線：圖層拆分要靠它跑"));
    }
    let missing: Vec<String> = layer_files(&app)
        .iter()
        .filter(|(p, _, _, _)| !p.is_file())
        .map(|(p, _, _, _)| p.file_name().map(|f| f.to_string_lossy().to_string()).unwrap_or_default())
        .collect();
    if !missing.is_empty() {
        return Err(bad(format!("還缺權重：{}（按「下載權重」，約 17GB）", missing.join("、"))));
    }
    let image = body.get("image").and_then(Value::as_str).ok_or_else(|| bad("缺少 image（先挑一張圖）"))?;
    if image.is_empty() || image.contains(['/', '\\', ':']) {
        return Err(bad("image 只收 input 資料夾裡的檔名"));
    }
    let num = |k: &str, d: i64, lo: i64, hi: i64| body.get(k).and_then(Value::as_i64).unwrap_or(d).clamp(lo, hi);
    let fnum = |k: &str, d: f64, lo: f64, hi: f64| body.get(k).and_then(Value::as_f64).unwrap_or(d).clamp(lo, hi);
    let layers_n = num("layers", 6, 2, 12);
    // 長邊縮到 scale（預設 768）：這個模型的原生解析度是 464～672，太大只會變慢
    let scale = num("scale", 768, 256, 1536);
    let steps = num("steps", 12, 1, 60);
    let cfg = fnum("cfg", 2.0, 0.0, 20.0);
    let seed = num("seed", 42, 0, i64::MAX);
    let (w, h) = {
        // 依原圖比例算出 16 的倍數
        let (iw, ih) = image_size(&app, image).unwrap_or((1024, 1024));
        let k = (scale as f64) / (iw.max(ih) as f64);
        let w = ((iw as f64 * k).round() as i64).clamp(256, 1536);
        let h = ((ih as f64 * k).round() as i64).clamp(256, 1536);
        ((w / 16) * 16, (h / 16) * 16)
    };
    let prompt = body
        .get("prompt")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .filter(|p| !p.trim().is_empty())
        .unwrap_or_else(|| default_layer_prompt(layers_n));
    let nodes = json!({
        "1": {"class_type": "UNETLoader", "inputs": {"unet_name": LAYER_DIT, "weight_dtype": "default"}},
        "2": {"class_type": "CLIPLoader", "inputs": {"clip_name": LAYER_TE, "type": "lumina2"}},
        "3": {"class_type": "VAELoader", "inputs": {"vae_name": LAYER_VAE}},
        "4": {"class_type": "LoadImage", "inputs": {"image": image}},
        "5": {"class_type": "ImageScale", "inputs": {"image": ["4", 0], "upscale_method": "lanczos", "width": w, "height": h, "crop": "disabled"}},
        "6": {"class_type": "ModelSamplingFlux", "inputs": {"model": ["1", 0], "max_shift": 1.15, "base_shift": 0.5, "width": w, "height": h}},
        // images 是 Autogrow（key 一定要叫 image_1…），vae 給它才會把參考圖接進 latent 序列
        "7": {"class_type": "TextEncodeMingImageEdit", "inputs": {"clip": ["2", 0], "prompt": prompt,
            "images": {"image_1": ["5", 0]}, "vae": ["3", 0]}},
        "8": {"class_type": "ConditioningZeroOut", "inputs": {"conditioning": ["7", 0]}},
        "9": {"class_type": "EmptyQwenImageLayeredLatentImage", "inputs": {"width": w, "height": h, "layers": layers_n, "batch_size": 1}},
        "10": {"class_type": "KSampler", "inputs": {"model": ["6", 0], "positive": ["7", 0], "negative": ["8", 0], "latent_image": ["9", 0],
            "seed": seed, "steps": steps, "cfg": cfg, "sampler_name": "euler", "scheduler": "simple", "denoise": 1.0}},
        "11": {"class_type": "LatentCutToBatch", "inputs": {"samples": ["10", 0], "dim": "t", "slice_size": 1}},
        "12": {"class_type": "VAEDecode", "inputs": {"samples": ["11", 0], "vae": ["3", 0]}},
        "13": {"class_type": "SaveImage", "inputs": {"images": ["12", 0], "filename_prefix": "AnimaWeb/layer"}}
    });
    let pid = app.comfy.submit(&nodes, &json!({})).await.map_err(|e| bad(e.0))?;
    let mut files: Vec<(String, String)> = vec![];
    for _ in 0..1200 {
        tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
        let Ok(hh) = app.comfy.get(&format!("/history/{pid}")).await else { continue };
        let Some(entry) = hh.get(&pid) else { continue };
        if let Some(err) = entry.pointer("/status/messages").and_then(Value::as_array).and_then(|m| {
            m.iter().find(|x| x.get(0).and_then(Value::as_str) == Some("execution_error"))
        }) {
            return Err(bad(format!("ComfyUI 執行失敗：{}", err.get(1).cloned().unwrap_or(Value::Null))));
        }
        for (_, o) in entry.get("outputs").and_then(Value::as_object).into_iter().flatten() {
            for (_, list) in o.as_object().into_iter().flatten() {
                for f in list.as_array().into_iter().flatten() {
                    let Some(name) = f.get("filename").and_then(Value::as_str) else { continue };
                    if !name.to_lowercase().ends_with(".png") {
                        continue;
                    }
                    let sub = f.get("subfolder").and_then(Value::as_str).unwrap_or("").to_string();
                    if !files.iter().any(|(n, s)| n == name && *s == sub) {
                        files.push((name.to_string(), sub));
                    }
                }
            }
        }
        if !files.is_empty() {
            break;
        }
    }
    if files.is_empty() {
        return Err(bad("等不到成品：ComfyUI 跑了但沒有輸出圖片（看看 ComfyUI 視窗最後幾行）"));
    }
    // 每一層都存成獨立檔案並收進圖庫
    let stamp = chrono::Local::now().format("%Y%m%d_%H%M%S").to_string();
    let mut out = vec![];
    for (i, (name, sub)) in files.iter().enumerate() {
        let Ok(bytes) = app.comfy.view(name, sub, "output").await else { continue };
        let fname = format!("ws_layer_{stamp}_{:02}_{:04x}_00001_.png", i + 1, random_seed() & 0xffff);
        let dst = app.paths.output.join("AnimaWeb").join(&fname);
        let fname2 = fname.clone();
        let wrote = blocking(move || -> Result<(), String> {
            if let Some(p) = dst.parent() {
                std::fs::create_dir_all(p).map_err(|e| e.to_string())?;
            }
            std::fs::write(&dst, &bytes).map_err(|e| e.to_string())
        })
        .await;
        if wrote.is_err() {
            continue;
        }
        let info = json!({"mode": "layer", "prompt": prompt, "negative": "", "seed": seed, "width": w, "height": h});
        let params = json!({"mode": "layer", "model": "Ming-Image-0.2-Design-Layer", "prompt": prompt, "negative": "",
            "seed": seed, "width": w, "height": h, "layer": i + 1, "layers": files.len()});
        if let Ok(iid) = app.db.add_image(&fname2, "AnimaWeb", "output", &info, &params, None) {
            let img = app.db.image(iid)?.map(Value::Object).unwrap_or(Value::Null);
            app.hub.send(json!({"type": "image", "job": Value::Null, "image": img}));
            out.push(json!({"layer": i + 1, "image": img}));
        }
    }
    ok(json!({"ok": true, "layers": out, "count": out.len(), "job": pid, "prompt": prompt, "width": w, "height": h}))
}

/// 沒有給提示詞時的預設：模型要的是「逐層描述」，這裡給一個泛用版（使用者可以自己改）
fn default_layer_prompt(n: i64) -> String {
    format!(
        "Decompose this image into {n} layers with the following specifications:\n\nNumber of layers: {n}\nThe layers are ordered from the front-most element to the background; each layer is a separate RGBA element with transparent surroundings."
    )
}

/// 從 ComfyUI 的 input 資料夾讀圖片尺寸（拆圖層前要按比例縮）
fn image_size(app: &Shared, name: &str) -> Option<(u32, u32)> {
    let p = app.paths.comfy_root.join("input").join(name);
    image::image_dimensions(&p).ok()
}

/// 摳圖本體：回傳新圖庫紀錄（前端拿到 id 就能顯示 /img/<id>）
pub async fn matte(State(app): State<Shared>, Body(body): Body) -> ApiResult {
    let data = app.paths.data.clone();
    if !crate::matte::installed(&data) {
        return Err(bad("BEN3 模型還沒下載：按「安裝模型」或到設定頁下載（fp32 456MB）"));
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
    // 推理在阻塞執行緒裡跑（1024×1024 CPU 大約 3～8 秒，不要卡住伺服器）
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
