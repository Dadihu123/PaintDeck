VTracer（visioncortex）WebAssembly 版
=====================================

來源：npm `@visioncortex/vtracer` 1.0.0（https://github.com/visioncortex/vtracer）
授權：MIT OR Apache-2.0（上游 vtracer crate 為 MIT/Apache-2.0 雙授權，npm 套件標示 MIT OR Apache-2.0）
檔案：
  vtracer_wasm.js / vtracer_wasm_bg.wasm   原本是 wasm-pack 的 nodejs target
  vtracer.js                               改成瀏覽器 ESM：唯一改動是尾巴的 init
                                           （原本 require('fs') 同步讀檔 → fetch + WebAssembly.instantiate），
                                           匯出的 vectorize_bytes／vectorize_rgba 一行沒動

用途：工坊「向量 SVG」的快速描邊（線稿、Logo、像素圖）。照片類請用之後接的 UnlimitedSVG 工作流。
