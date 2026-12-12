use anima_app::{graphs::SAM3_CKPT, paths::Paths, server};
use axum::{extract::WebSocketUpgrade, routing::{get, post}, Json, Router};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use std::time::Duration;

async fn serve(router: Router) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    base
}

#[tokio::test]
async fn cached_parent_starts_one_face_repair_without_browser_events() {
    let root = std::env::temp_dir().join(format!("paintdeck_sam3_{:016x}", rand::random::<u64>()));
    let mut paths = Paths::new(&root, &root.join("ui"), Some(root.join("comfy")));
    paths.res = root.join("res");
    let model = "synthetic.safetensors";
    std::fs::create_dir_all(&paths.unet_dirs[0]).unwrap();
    std::fs::write(paths.unet_dirs[0].join(model), b"synthetic").unwrap();
    std::fs::create_dir_all(&paths.output).unwrap();
    let mut mask = std::io::Cursor::new(Vec::new());
    image::GrayImage::from_pixel(128, 128, image::Luma([255])).write_to(&mut mask, image::ImageFormat::Png).unwrap();
    let prompts = Arc::new(Mutex::new(Vec::new()));
    let received = prompts.clone();
    let fake = Router::new()
        .route("/ws", get(|ws: WebSocketUpgrade| async {
            ws.on_upgrade(|mut socket| async move { while socket.recv().await.is_some() {} })
        }))
        .route("/object_info/CheckpointLoaderSimple", get(|| async {
            Json(json!({"CheckpointLoaderSimple":{"input":{"required":{"ckpt_name":[[SAM3_CKPT]]}}}}))
        }))
        .route("/prompt", post(move |Json(request): Json<Value>| {
            let received = received.clone();
            async move {
                let mut seen = received.lock().unwrap();
                seen.push(request);
                Json(json!({"prompt_id":format!("test-{}", seen.len())}))
            }
        }))
        .route("/history/test-1", get(|| async {
            Json(json!({"test-1":{
                "status":{"status_str":"success", "messages":[["execution_cached", {"nodes":["9"]}]]},
                "outputs":{"9":{"images":[{"type":"output", "filename":"base.png"}]}}
            }}))
        }))
        .route("/history/test-2", get(|| async {
            Json(json!({"test-2":{"status":{"status_str":"success"}, "outputs":{"6":{"images":[{"type":"temp", "filename":"mask.png"}]}}}}))
        }))
        .route("/view", get(move || { let bytes = mask.get_ref().clone(); async move { bytes } }))
        .route("/history/test-3", get(|| async {
            Json(json!({"test-3":{"status":{"status_str":"success"}, "outputs":{"9":{"images":[{"type":"output", "filename":"face.png"}]}}}}))
        }));
    let app = server::start(paths, &serve(fake).await).await.unwrap();
    let base = serve(server::router(app.clone())).await;
    tokio::time::timeout(Duration::from_secs(10), async {
        while !app.comfy.live().online { tokio::time::sleep(Duration::from_millis(10)).await; }
    }).await.unwrap();
    let mut params = json!({"mode":"txt2img", "model":model, "seed":7, "prompt":"fixture", "negative":"",
        "width":128, "height":128, "steps":10, "cfg":1, "sampler":"euler", "scheduler":"simple"});
    let original = app.db.add_image("base.png", "", "output", &params, &params, Some("original")).unwrap();
    image::RgbImage::new(128, 128).save(app.paths.output.join("base.png")).unwrap();
    params["sam3_auto"] = json!({"enabled":true, "denoise":0.55});
    let reply: Value = reqwest::Client::new().post(format!("{base}/api/generate"))
        .json(&json!({"params":params})).send().await.unwrap().json().await.unwrap();
    assert_eq!(reply["jobs"][0]["sam3"], true, "{reply}");
    let job = tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            let result: Value = reqwest::get(format!("{base}/api/jobs?ids=test-1")).await.unwrap().json().await.unwrap();
            if result["jobs"][0]["status"] == "done" { break result["jobs"][0].clone(); }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }).await.unwrap();
    assert_eq!(job["images"], json!([{"id":original,"deleted":0}]));
    assert_eq!(job["sam3"]["jobs"][0]["job"], "test-3", "{job}");
    assert_eq!(app.db.q("SELECT id FROM images", []).unwrap().len(), 2);
    let seen = prompts.lock().unwrap();
    assert_eq!(seen.len(), 3);
    assert!(seen[1]["prompt"].as_object().unwrap().values().any(|node| node["class_type"] == "SAM3_Detect"));
    let child = &seen[2]["extra_data"]["extra_pnginfo"]["anima_params"];
    assert_eq!(child["mode"], "detail");
    assert_eq!(child["denoise"], 0.55);
    assert_eq!(child["detail"]["what"], "face");
    assert!(child.get("sam3_auto").is_none());
}
