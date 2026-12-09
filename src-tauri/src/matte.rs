//! BEN3 摳圖（2026-12-07，工坊第一個後端工具）
//!
//! 模型：mohvfx/ben3-onnx 的 ONNX fp32 版（456MB、1024×1024 輸入），DINOv3 ViT-B/16 + DPT。
//! 官方 repo（PramaLLC/BEN3）是 443MB 的 .pth＋torch，這裡走 ONNX：繪匣本來就靠 onnxruntime.dll
//! 跑反推（tagger.rs），同一支執行環境就能用，不必再帶一個 Python 環境。
//!
//! 為什麼換掉原本那顆（2026-12-10）：原本是社群 int8 量化版（148MB、512×512 輸入）。
//! 量化損失＋一半的解析度，摳出來的邊緣明顯毛（髮絲、半透明處最明顯），使用者回報「邊緣太次」。
//! 換成 fp32＋1024 之後邊緣細節好一個檔次，代價是檔案 148MB → 456MB、推理慢一些。
//!
//! 規格（社群卡的 config.json 與 ONNX 檔一致）
//!   輸入  image: float32 [1, 3, 1024, 1024]（NCHW，RGB，0～1）
//!   輸出  mask:  float32 [1, 1, 1024, 1024]（0～1，直接就是前景遮罩）
//!
//! 前處理照官方 ben3.py：整張縮到 SIDE×SIDE（不保持長寬比，cv2 INTER_LANCZOS4 → 這裡用 Lanczos3）、
//! RGB、除以 255；輸出用 bilinear 放大回原尺寸、乘 255 取整（F.interpolate(align_corners=False) → Triangle）。
//!
//! 跟現有的「一鍵去背」（ComfyUI 的 BiRefNet，graphs.rs 的 rembg 模式）的關係：兩個都留。
//! BiRefNet 走 ComfyUI 佇列；BEN3 這條「不佔佇列、可以離線、邊緣更乾淨」。
use image::{imageops::FilterType, GrayImage, RgbaImage};
use ort::session::builder::GraphOptimizationLevel;
use ort::session::Session;
use ort::value::Tensor;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

/// 模型檔名（放在 <資料>\models\matte\ 底下，跟 ComfyUI 的模型分開：這支是繪匣自己載入的）
pub const FILE: &str = "ben3-1024-fp32.onnx";
pub const URL: &str = "https://huggingface.co/mohvfx/ben3-onnx/resolve/main/ben3.onnx";
/// 下載時用來核對大小（社群卡 config.json 寫的 477,779,410 bytes）
pub const SIZE: u64 = 477_779_410;
/// 模型固定的輸入邊長（fp32 版 1024；舊的 int8 版是 512）
pub const SIDE: u32 = 1024;

pub fn dir(data: &Path) -> PathBuf {
    data.join("models").join("matte")
}

pub fn path(data: &Path) -> PathBuf {
    dir(data).join(FILE)
}

pub fn installed(data: &Path) -> bool {
    path(data).is_file()
}

/// 載入過的 session（第一次用到才載；ONNX Runtime 自己會多執行緒，一次只跑一張）
static SESSION: OnceLock<Mutex<Option<(PathBuf, String, Session)>>> = OnceLock::new();

fn with_session<T>(model: &Path, f: impl FnOnce(&mut Session, &str) -> Result<T, String>) -> Result<T, String> {
    // onnxruntime.dll 跟反推共用同一個載入器（tagger::init_ort 有全域快取，先叫它一次就好）
    crate::tagger::init_ort(model.parent().unwrap_or(model))?;
    let cell = SESSION.get_or_init(|| Mutex::new(None));
    let mut guard = cell.lock().unwrap_or_else(|e| e.into_inner());
    let reload = !matches!(guard.as_ref(), Some((p, _, _)) if p == model);
    if reload {
        let sess = Session::builder()
            .map_err(|e| format!("載入 BEN3 模型失敗：{e}"))?
            .with_optimization_level(GraphOptimizationLevel::All)
            .map_err(|e| format!("載入 BEN3 模型失敗：{e}"))?
            .commit_from_file(model)
            .map_err(|e| format!("載入 BEN3 模型失敗（檔案可能不完整，重新下載一次）：{e}"))?;
        let input = sess
            .inputs()
            .first()
            .map(|i| i.name().to_string())
            .unwrap_or_else(|| "pixel_values".into());
        *guard = Some((model.to_path_buf(), input, sess));
    }
    let (_, input, sess) = guard.as_mut().expect("剛剛一定載好了");
    f(sess, input)
}

/// 摳圖：收一張圖的 bytes，回前景 RGBA（原始尺寸、alpha＝遮罩）
pub fn cutout(png: &[u8], model: &Path) -> Result<RgbaImage, String> {
    let img = image::load_from_memory(png).map_err(|e| format!("讀不到這張圖（只收 PNG／JPEG／WebP）：{e}"))?;
    let (w, h) = (img.width().max(1), img.height().max(1));

    // 前處理：整張縮到 SIDE×SIDE（跟官方一樣不保持長寬比）、RGB、0～1，排成 NCHW
    let small = img.resize_exact(SIDE, SIDE, FilterType::Lanczos3).to_rgb8();
    let n = (SIDE * SIDE) as usize;
    let mut data = vec![0f32; 3 * n];
    for (i, p) in small.pixels().enumerate() {
        data[i] = p.0[0] as f32 / 255.0;
        data[n + i] = p.0[1] as f32 / 255.0;
        data[2 * n + i] = p.0[2] as f32 / 255.0;
    }

    let alpha = with_session(model, |sess, input| {
        let t = Tensor::from_array(([1usize, 3, SIDE as usize, SIDE as usize], data))
            .map_err(|e| format!("BEN3 前處理失敗：{e}"))?;
        let out = sess
            .run(ort::inputs![input => t])
            .map_err(|e| format!("BEN3 推理失敗：{e}"))?;
        let (shape, vals) = out[0]
            .try_extract_tensor::<f32>()
            .map_err(|e| format!("BEN3 輸出格式不對：{e}"))?;
        if vals.len() < n {
            return Err(format!("BEN3 輸出的遮罩太小（{shape:?}）"));
        }
        Ok(vals[..n].to_vec())
    })?;

    // 遮罩：0～1 → 0～255，再 bilinear 放大回原尺寸（官方 align_corners=False 的雙線性）
    let mut mask = GrayImage::new(SIDE, SIDE);
    for (i, px) in mask.pixels_mut().enumerate() {
        px.0[0] = (alpha[i].clamp(0.0, 1.0) * 255.0).round() as u8;
    }
    let full = image::imageops::resize(&mask, w, h, FilterType::Triangle);

    // 前景＝原圖接上遮罩當 alpha（跟官方 putalpha 一樣，不另外去背或補邊）
    let mut rgba = img.to_rgba8();
    for (i, px) in rgba.pixels_mut().enumerate() {
        px.0[3] = full.as_raw()[i];
    }
    Ok(rgba)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn model_paths_live_under_data_models_matte() {
        let data = Path::new("C:/x/data");
        assert_eq!(path(data), data.join("models").join("matte").join(FILE));
        assert!(!installed(data), "沒有檔案時要說沒裝");
    }

    /// 真的跑一次推理（需要模型檔；沒有就跳過，CI 不上 456MB 的權重）
    #[test]
    fn cutout_on_synthetic_image() {
        let data = std::env::var_os("ANIMA_MATTE_DIR").map(PathBuf::from);
        let Some(model) = data.map(|d| path(&d)).filter(|p| p.is_file()) else {
            eprintln!("跳過：沒有設 ANIMA_MATTE_DIR 或模型檔不在，CI 不上權重");
            return;
        };
        // 白底紅圓：正中央要有前景、四角要透明
        let mut im = image::RgbImage::new(320, 320);
        for (x, y, p) in im.enumerate_pixels_mut() {
            let (dx, dy) = (x as f32 - 160.0, y as f32 - 160.0);
            *p = if dx * dx + dy * dy < 100.0 * 100.0 { image::Rgb([210, 40, 40]) } else { image::Rgb([250, 250, 250]) };
        }
        let mut png = Vec::new();
        image::DynamicImage::ImageRgb8(im)
            .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
            .unwrap();
        let out = cutout(&png, &model).unwrap();
        assert_eq!(out.dimensions(), (320, 320));
        assert!(out.get_pixel(160, 160).0[3] > 200, "正中央要是不透明的");
        assert!(out.get_pixel(2, 2).0[3] < 40, "四角要透明");
    }
}
