// 工坊（2026-12-06）
//
// 為什麼是一頁獨立頁：摳圖、轉 SVG、圖層拆分、像素法線處理的是「任何一張圖」，
// 跟遊戲管線無關。放在左側「工坊」分組，遊戲那組之後只放精靈表／Tileset／3D 這種「輸出給引擎吃」的東西。
//
// 這一版（P0）有兩個工具：
//   像素法線：單檔 HTML（MIT，Pixel Art Lighter v3.6.1），同源 iframe 直接開，不重寫 ——
//             像素對齊、通道打包那些細節重寫等於重做一個工具
//   摳圖（BEN3）：繪匣自己的後端跑 onnxruntime（/api/workshop/matte），不佔 ComfyUI 佇列，
//             ComfyUI 沒開也能用；模型 141MB，第一次按「安裝模型」才下載
//
// iframe 的橋接方式（都是同源，所以直接拿它的 DOM／window，不用 postMessage）：
//   進：把圖庫的圖（/img/<id>）做成 File 塞進它的 albedo 檔案欄位，再觸發 change（它自己就會讀）
//   出：點它的「Export Normal／Export Mask」，攔 URL.createObjectURL 拿 PNG Blob → 存進圖庫
//       （先關掉 showSaveFilePicker，不然它會走另存新檔的系統視窗，我們就拿不到 bytes）
//
// 其餘三個工具先列出來但標「還沒接」：不要讓入口看起來能用、點下去卻是空的。
import { $, el, api, toast, pickFile, uploadFile } from "./util.js";
import { app } from "./state.js";
import { pickFromGallery } from "./gallery.js";

const TOOLS = [
  {
    id: "normal", name: "像素法線", ready: true,
    desc: "像素畫專用的光照預覽＋法線圖／光照遮罩。丟一張圖進去，調光源，匯出法線 PNG。",
  },
  {
    id: "matte", name: "摳圖", ready: true,
    desc: "BEN3 高品質去背（髮絲、半透明、複雜邊）。在繪匣自己的後端跑，不佔 ComfyUI 佇列；模型 141MB，第一次要下載。",
  },
  {
    id: "svg", name: "向量 SVG", ready: true,
    desc: "快速描邊（VTracer，純前端）：線稿、Logo、像素圖最適合；照片請用之後接的 AI 重畫那條。",
  },
  {
    id: "layer", name: "圖層拆分", ready: false,
    desc: "Ming-Image-0.2-Design-Layer：把一張圖拆成可編輯的 RGBA 圖層（Live2D／PS 直接用）。",
  },
];

const FRAME_SRC = "/static/workshop/pixel-art-lighter.html";

// ---------------------------------------------------------------- 像素法線中文化（2026-12-08）
// 使用者回報「像素法線還是純英文」。工具的 HTML 是 Pixel Art Lighter v3.6.1 原檔（MIT），
// 不去動它的原始碼，改成同源 iframe 載好後套一層文字對照：換掉文字節點與 title/aria-label，
// 再用 MutationObserver 顧到後來才長出來的東西（對話框、提示、版本紀錄）。
const ZH = {
  "Albedo": "原圖（反照率）",
  "Normal": "法線圖",
  "Light Mask": "光照遮罩",
  "Browse": "瀏覽…",
  "Remove": "移除",
  "Create": "產生",
  "Modify": "調整",
  "Export": "匯出",
  "View": "檢視",
  "Final": "最終效果",
  "Light Color": "光源顏色",
  "Light Cursor": "光源跟隨",
  "Follow Mouse": "跟隨鼠標",
  "BG Color": "背景色",
  "Detect BG": "自動偵測背景",
  "Hide BG": "隱藏背景",
  "Brightness": "亮度",
  "Falloff": "衰減",
  "Height": "高度",
  "Ambient": "環境光",
  "Advanced": "進階",
  "Changelog": "版本紀錄",
  "Fit": "適應視窗",
  "Apply": "套用",
  "Cancel": "取消",
  "Create Normal Map": "產生法線圖",
  "Normal Strength": "法線強度",
  "Average Angle": "平均角度",
  "Merge Outlines": "合併外框",
  "Outline": "外框",
  "Outline Strength": "外框強度",
  "Pixel Art Lighter": "像素法線工具",
  "Normal Map": "法線圖",
  "Off": "關閉",
  "Follow": "跟隨",
  "Mouse": "鼠標",
  "Select the Albedo image to use.": "請先選一張原圖（Albedo）。",
  "Load Albedo Image": "載入原圖",
  "No file selected": "還沒選檔案",
  "Reset": "重設",
  "Reset All": "全部重設",
  "Save": "儲存",
  "OK": "確定",
};
// 長的優先換（"Light Mask" 不能被 "Light" 先吃掉）
const ZH_KEYS = Object.keys(ZH).sort((a, b) => b.length - a.length);
const ZH_MAP = new Map(ZH_KEYS.map((k) => [k.trim(), ZH[k]]));

const norm = (s) => s.replace(/\s+/g, " ").trim();

function zhText(s) {
  const t = norm(s);
  if (!t) return null;
  if (ZH_MAP.has(t)) return ZH_MAP.get(t);
  // 大小寫不敏感（工具裡有些標題是全大寫）
  const low = t.toLowerCase();
  for (const [k, v] of ZH_MAP) if (k.toLowerCase() === low) return v;
  return null;
}

function translateTree(root) {
  const doc = root.ownerDocument || root;
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const jobs = [];
  while (walker.nextNode()) {
    const n = walker.currentNode;
    const rep = zhText(n.nodeValue);
    if (!rep) continue;
    // 保留原本前後的空白，只換掉文字本體（原文常有換行＋縮排）
    const m = /^(\s*)[\s\S]*?(\s*)$/.exec(n.nodeValue);
    jobs.push([n, `${m ? m[1] : ""}${rep}${m ? m[2] : ""}`]);
  }
  for (const [n, v] of jobs) n.nodeValue = v;
  for (const el2 of root.querySelectorAll?.("[title],[aria-label],[placeholder]") || []) {
    for (const attr of ["title", "aria-label", "placeholder"]) {
      const cur = el2.getAttribute(attr);
      const rep = cur && zhText(cur);
      if (rep) el2.setAttribute(attr, rep);
    }
  }
}

function localizeFrame(win) {
  const doc = win.document;
  const run = () => { try { translateTree(doc.body); } catch { /* 還沒長好，等 observer */ } };
  run();
  // 動態內容（對話框、hover 提示）用 observer 補；自己改自己會再觸發一次，靠 zhText 查不到就停
  const mo = new win.MutationObserver((muts) => {
    for (const m of muts) {
      for (const n of m.addedNodes) {
        if (n.nodeType === 1) translateTree(n);
        else if (n.nodeType === 3) {
          const rep = zhText(n.nodeValue);
          if (rep) n.nodeValue = rep;
        }
      }
    }
  });
  mo.observe(doc.body, { childList: true, subtree: true });
}

let cur = "normal";
let loaded = false;          // iframe src 設過沒
let hooked = false;          // 橋接掛好沒
let lastPng = null;          // 攔到的 PNG Blob
let lastPngAt = 0;

export function init() {
  $("#wsTools").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-tool]");
    if (b) pick(b.dataset.tool);
  });
  $("#wsFromGallery").onclick = () => pickFromGallery((rec) => feedFromGallery(rec));
  // 選檔案：共用 util.js 的全域 #filePick（不用再多一個 input）
  $("#wsPickFile").onclick = async () => {
    const f = await pickFile("image/png,image/jpeg,image/webp");
    if (f) feed(f);
  };
  const drop = $("#wsStage");
  drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("over"); });
  drop.addEventListener("dragleave", () => drop.classList.remove("over"));
  drop.addEventListener("drop", (e) => {
    e.preventDefault(); drop.classList.remove("over");
    const f = [...(e.dataTransfer?.files || [])].find((x) => /^image\//.test(x.type));
    if (f) feed(f);
  });
  // 取回成品：法線圖／光照遮罩各一顆（工具裡那兩個 Export 按鈕）
  $("#wsTakeNormal").onclick = () => take("normal");
  $("#wsTakeMask").onclick = () => take("mask");

  // 摳圖（BEN3）
  $("#wsMatteInstall").onclick = installModel;
  $("#wsMatteGallery").onclick = () => pickFromGallery((rec) => setMatteSource({ gallery_id: rec.id }, `/img/${rec.id}`, rec.filename));
  $("#wsMatteFile").onclick = async () => {
    const f = await pickFile("image/png,image/jpeg,image/webp");
    if (!f) return;
    try {
      const up = await uploadFile(f);
      setMatteSource({ image: up.name }, `/input/${encodeURIComponent(up.name)}`, f.name);
    } catch (e) { toast(`上傳失敗：${e.message}`, "err"); }
  };
  $("#wsMatteRun").onclick = runMatte;

  // 向量 SVG（純前端，VTracer wasm）
  $("#wsSvgGallery").onclick = () => pickFromGallery((rec) => setSvgSource(`/img/${rec.id}`, rec.filename));
  $("#wsSvgFile").onclick = async () => {
    const f = await pickFile("image/png,image/jpeg,image/webp");
    if (!f) return;
    setSvgSource(URL.createObjectURL(f), f.name);
  };
  $("#wsSvgRun").onclick = runSvg;
  $("#wsSvgPreset").onchange = () => { syncSvgPresetHint(); };
  $("#wsSvgMode").onchange = () => { paintSvgMode(); };
  $("#wsSvgInstallNode").onclick = () => installSvg("node");
  $("#wsSvgInstallModel").onclick = () => installSvg("model");
  $("#wsSvgAiRun").onclick = runSvgAi;
  for (const [zone, tag] of [[$("#wsMattePanel"), "panel"]]) {
    zone.addEventListener("dragover", (e) => { e.preventDefault(); zone.classList.add("over"); });
    zone.addEventListener("dragleave", () => zone.classList.remove("over"));
    zone.addEventListener("drop", async (e) => {
      e.preventDefault(); zone.classList.remove("over");
      const f = [...(e.dataTransfer?.files || [])].find((x) => /^image\//.test(x.type));
      if (!f) return;
      try {
        const up = await uploadFile(f);
        setMatteSource({ image: up.name }, `/input/${encodeURIComponent(up.name)}`, f.name);
      } catch (err) { toast(`上傳失敗：${err.message}`, "err"); }
    });
    void tag;
  }
}

export function show() {
  paintTools();
  paintStage();
  if (cur === "matte") refreshMatteStatus();
  if (cur === "svg") { syncSvgPresetHint(); paintSvgMode(); refreshSvgStatus(); }
  if (!loaded) {
    loaded = true;
    $("#wsFrame").src = FRAME_SRC;
    $("#wsFrame").addEventListener("load", () => {
      hooked = false;
      try { localizeFrame($("#wsFrame").contentWindow); } catch { /* 同源，保險用 */ }
      hook();
    });
  }
}

export function onState() { /* 目前不需要跟著 /api/state 重畫 */ }

/** 畫左邊的工具清單（只有 ready 的能點） */
function paintTools() {
  const box = $("#wsTools");
  if (!box || box.childElementCount) { syncOn(); return; }
  box.replaceChildren(...TOOLS.map((t) => el("button", {
    class: "ws-tool" + (t.ready ? "" : " soon") + (t.id === cur ? " on" : ""),
    type: "button", "data-tool": t.id, disabled: !t.ready,
    title: t.ready ? t.desc : `${t.desc}（還沒接，先列出來讓你知道方向）`,
  }, el("b", {}, t.name), el("small", {}, t.ready ? "可以用" : "還沒接"))));
  syncOn();
}
function syncOn() {
  for (const b of document.querySelectorAll("#wsTools button[data-tool]")) {
    b.classList.toggle("on", b.dataset.tool === cur);
  }
  const t = TOOLS.find((x) => x.id === cur);
  $("#wsHead").textContent = t ? t.name : "工坊";
  $("#wsDesc").textContent = t?.desc || "";
}

function pick(id) {
  const t = TOOLS.find((x) => x.id === id);
  if (!t?.ready) return toast(`「${t?.name || id}」還沒接：${t?.desc || ""}`, "err");
  cur = id;
  show();
}

/** 哪一個工具的工作區要露出來（iframe 那個／摳圖面板），工具列也跟著換 */
function paintStage() {
  const normal = cur === "normal";
  $("#wsFrame").parentElement.hidden = !normal;    // .ws-stage（放 iframe 的那塊）
  $("#wsNormalBar").hidden = !normal;
  $("#wsHint").hidden = !normal;
  $("#wsMattePanel").hidden = cur !== "matte";
  $("#wsSvgPanel").hidden = cur !== "svg";
  if (!normal) $("#wsHint").textContent = "";
}

// ---------------------------------------------------------------- iframe 橋接
/** 同源 iframe：改成「不跳系統另存新檔、把 PNG 交給我們」 */
function hook() {
  const w = $("#wsFrame").contentWindow;
  const d = $("#wsFrame").contentDocument;
  if (!w || !d) return;
  try {
    // 1) 關掉 File System Access 的另存新檔：不然它會開系統視窗，bytes 我們就拿不到
    w.showSaveFilePicker = undefined;
    // 2) 攔 createObjectURL：它 fallback 會用 URL.createObjectURL(blob) + <a download> 下載
    const realCreate = w.URL.createObjectURL.bind(w.URL);
    w.URL.createObjectURL = (obj) => {
      if (obj instanceof w.Blob && obj.type === "image/png") { lastPng = obj; lastPngAt = Date.now(); }
      return realCreate(obj);
    };
    // 3) 順手吃掉 <a download> 的點擊（不然每按一次匯出就多一個下載）
    const proto = w.HTMLAnchorElement.prototype;
    const realClick = proto.click;
    proto.click = function () { if (this.hasAttribute("download")) return; return realClick.call(this); };
    hooked = true;
  } catch (e) {
    console.error("像素法線橋接掛不上", e);
    toast("像素法線的橋接掛不上（可能是 iframe 被跨來源擋住）：取回成品要自己按工具裡的 Export", "err");
  }
}

/** 把一張圖餵進工具（它自己會讀檔、畫預覽） */
async function feed(file) {
  if (!loaded) show();
  if (!hooked) { await waitFor(() => hooked, 4000); }
  const d = $("#wsFrame").contentDocument;
  const inp = d?.getElementById("albedo-file");
  if (!inp) return toast("工具還沒準備好（找不到 albedo 欄位），等一下再試", "err");
  const name = /\.png$/i.test(file.name || "") ? file.name : "albedo.png";
  const png = /^image\/png$/.test(file.type) ? file : await toPng(file);
  const dt = new DataTransfer();
  dt.items.add(new File([png], name, { type: "image/png" }));
  inp.files = dt.files;
  inp.dispatchEvent(new Event("change", { bubbles: true }));
  $("#wsHint").textContent = `已送進去：${name}（在右邊調光、按「生成法線」，再按上面的「取回法線圖」存進圖庫）`;
  toast("圖已送進像素法線工具", "ok");
}

async function feedFromGallery(rec) {
  if (!rec || rec.missing) return toast("這張的檔案不見了", "err");
  try {
    const r = await fetch(`/img/${rec.id}`);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    await feed(await r.blob());
  } catch (e) { toast(`讀不到圖庫那張圖：${e.message}`, "err"); }
}

/** 非 PNG 先轉成 PNG（工具只吃 PNG） */
async function toPng(blob) {
  const bmp = await createImageBitmap(blob);
  const c = document.createElement("canvas");
  c.width = bmp.width; c.height = bmp.height;
  c.getContext("2d").drawImage(bmp, 0, 0);
  bmp.close?.();
  return new Promise((ok) => c.toBlob(ok, "image/png"));
}

/** 點工具自己的匯出鍵，把攔到的 PNG 存進圖庫
 *  工具的法線圖／遮罩是「先按 Generate → 跳一個預覽對話框 → 按 Apply 才真的算出來」，
 *  而那個對話框在 iframe 視窗外（它自己的版面很高），用座標點不到 —— 這裡直接叫它的 DOM。 */
async function take(which) {
  if (!hooked) return toast("工具還沒準備好，等一下再試", "err");
  const d = $("#wsFrame").contentDocument;
  const say = (t) => { $("#wsHint").textContent = t; };
  const byId = (id) => d.getElementById(id);

  // 1) 先確保真的有圖：Export 是灰的就代表還沒算，走一次 Generate → Apply
  let exportBtn = byId(which === "mask" ? "export-mask" : "export-normal");
  if (!exportBtn) return toast("找不到匯出鍵：工具改版了嗎？", "err");
  if (exportBtn.disabled) {
    say(which === "mask" ? "正在算光照遮罩…" : "正在算法線圖…");
    const genBtn = byId(which === "mask" ? "generate-mask" : "generate-normal");
    if (!genBtn || genBtn.disabled) {
      say("先送一張圖進來");
      return toast(which === "mask" ? "還沒有圖可以算遮罩：先送一張圖進去" : "還沒有圖可以算法線：先送一張圖進去", "err");
    }
    genBtn.click();
    // 工具的流程是「Generate → 開預覽對話框 → 按 Apply 才真的算」。apply 在預覽算完前是 disabled 的
    // （工具自己會 disable），所以要等它亮才點得動；對話框很高、Apply 落在 iframe 視窗外，座標點不到 → 直接叫 DOM
    await waitFor(() => byId("generator")?.open, 3000);
    const applyNow = () => byId("generator-apply");
    const ready = await waitFor(() => applyNow() && !applyNow().disabled, 15000);
    if (ready) applyNow().click();
    else {
      say("工具的「Apply」一直沒亮：預覽還在算，或這張圖太大");
      return toast("算法線圖卡住：工具裡自己按 Generate → Apply，再按「取回法線圖」", "err");
    }
    await waitFor(() => !byId("generator")?.open, 8000);
    const done = await waitFor(() => !byId(which === "mask" ? "export-mask" : "export-normal").disabled, 20000);
    exportBtn = byId(which === "mask" ? "export-mask" : "export-normal");
    if (!done) {
      say("按了 Apply 但 Export 還是灰的");
      return toast("沒算出成品：工具裡確認一下 Generate → Apply 有沒有成功", "err");
    }
  }

  // 2) 匯出：攔 URL.createObjectURL 拿 PNG
  say("正在匯出…");
  lastPng = null;
  const at = Date.now();
  exportBtn.click();
  const got = await waitFor(() => lastPng, 4000);
  if (!got) {
    say("匯出時沒攔到 PNG");
    return toast("沒攔到 PNG：工具可能改成別的方式匯出，先自己按 Export 下載", "err");
  }
  if (lastPngAt < at - 50) return toast("攔到的是上一次的圖，再按一次", "err");
  await saveToGallery(got, which);
}

// ---------------------------------------------------------------- 摳圖（BEN3，後端跑）
// 後端：src-tauri/src/server/api_workshop.rs ＋ src-tauri/src/matte.rs（onnxruntime，跟反推同一套）
let matteSrc = null;      // {gallery_id} 或 {image}
let matteBusy = false;
let matteState = { installed: false, size: 0 };

async function refreshMatteStatus() {
    try {
        matteState = await api("/api/workshop/matte/status");
        paintMatteState();
    } catch (e) {
        $("#wsMatteState").textContent = `讀不到模型狀態：${e.message}`;
    }
}

function paintMatteState(text) {
    const box = $("#wsMatteState");
    if (text) { box.textContent = text; return; }
    const mb = Math.round((matteState.size || 0) / 1048576);
    box.textContent = matteState.installed ? "模型已安裝，可以直接摳圖" : `還沒下載模型（${mb}MB）：按「安裝模型」`;
    $("#wsMatteInstall").hidden = !!matteState.installed;
    $("#wsMatteRun").disabled = !matteState.installed;
}

async function installModel() {
    $("#wsMatteInstall").disabled = true;
    paintMatteState("開始下載…（141MB，斷線會接著下載）");
    try {
        await api("/api/workshop/matte/install", { json: {}, timeout: 0 });
        await refreshMatteStatus();
        toast("BEN3 模型裝好了", "ok");
    } catch (e) {
        paintMatteState(`下載失敗：${e.message}`);
        toast(`下載失敗：${e.message}`, "err");
    } finally {
        $("#wsMatteInstall").disabled = false;
    }
}

/** ws 的 workshop 事件（目前只有模型下載進度） */
export function onEvent(m) {
    if (m?.kind === "svg_download" && m.total) {
        paintSvgAiState(`下載權重 ${Math.round((100 * m.done) / m.total)}%（${Math.round(m.done / 1048576)}／${Math.round(m.total / 1048576)} MB）`);
        return;
    }
    if (m?.kind === "matte_download" && m.total) {
        const pct = Math.round((100 * m.done) / m.total);
        paintMatteState(`下載模型 ${pct}%（${Math.round(m.done / 1048576)}／${Math.round(m.total / 1048576)} MB）`);
    }
}

function setMatteSource(body, url, label) {
    matteSrc = body;
    $("#wsMatteIn").replaceChildren(el("img", { src: url, alt: "", loading: "lazy" }),
        el("div", { class: "muted sm ws-cap" }, label || ""));
    $("#wsMatteOut").replaceChildren(el("span", { class: "muted sm" }, "按「摳圖」開始"));
    $("#wsMatteMsg").textContent = "";
}

async function runMatte() {
    if (!matteSrc) return toast("先選一張圖", "err");
    if (matteBusy) return;
    matteBusy = true;
    $("#wsMatteRun").disabled = true;
    $("#wsMatteMsg").textContent = "摳圖中…（第一次會載入模型，約 3～10 秒）";
    try {
        const rec = await api("/api/workshop/matte", { json: { ...matteSrc }, timeout: 5 * 60 * 1000 });
        $("#wsMatteOut").replaceChildren(el("img", { class: "ws-alpha", src: `/img/${rec.id}`, alt: "", loading: "lazy" }),
            el("div", { class: "muted sm ws-cap" }, `${rec.width}×${rec.height}・已存進圖庫（id ${rec.id}）`));
        $("#wsMatteMsg").textContent = `完成：${rec.filename}`;
        toast(`摳好了，已存進圖庫（id ${rec.id}）`, "ok");
        app.refreshState?.();
        import("./gallery.js").then((g) => g.invalidate?.()).catch(() => {});
    } catch (e) {
        $("#wsMatteMsg").textContent = `失敗：${e.message}`;
        toast(`摳圖失敗：${e.message}`, "err");
    } finally {
        matteBusy = false;
        $("#wsMatteRun").disabled = !matteState.installed;
    }
}

// ---------------------------------------------------------------- 向量 SVG（VTracer wasm，純前端）
// 為什麼純前端：描邊是確定性演算法，不需要 GPU、不吃 ComfyUI 佇列，1 秒內就有結果。
// 照片類的「重畫成向量」要 AI（UnlimitedSVG 工作流），之後再接一條；這裡先把線稿／Logo／像素圖顧好。
const SVG_PRESETS = {
  // 參數是 vtracer 的 Config（snake_case）：色塊數＝color_precision、細節抹除＝filter_speckle
  lineart: { colormode: "binary", hierarchical: "stacked", mode: "spline", filter_speckle: 4, corner_threshold: 60, length_threshold: 4.0, max_iterations: 10, splice_threshold: 45, path_precision: 2 },
  logo:    { colormode: "color",  hierarchical: "stacked", mode: "spline", filter_speckle: 8, color_precision: 6, layer_difference: 16, corner_threshold: 60, length_threshold: 4.0, max_iterations: 10, splice_threshold: 45, path_precision: 2 },
  pixel:   { colormode: "color",  hierarchical: "stacked", mode: "polygon", filter_speckle: 0, color_precision: 8, layer_difference: 8, corner_threshold: 60, length_threshold: 2.0, max_iterations: 10, splice_threshold: 45, path_precision: 1 },
  photo:   { colormode: "color",  hierarchical: "cutout",  mode: "spline", filter_speckle: 10, color_precision: 8, layer_difference: 24, corner_threshold: 60, length_threshold: 4.0, max_iterations: 10, splice_threshold: 45, path_precision: 2 },
};
const SVG_HINT = {
  lineart: "黑白兩色、線條優先：漫畫、線稿、剪影",
  logo: "色塊乾淨、抹掉小雜點：Logo、圖示、貼紙",
  pixel: "硬邊多邊形、不抹細節：像素圖、8-bit 素材",
  photo: "色塊多、檔案會很大：只建議小圖或先縮圖",
};

let svgImg = null;         // 目前選的圖（HTMLImageElement，已載好）
let svgUrl = "";
let svgBusy = false;
let svgLast = "";          // 上一次轉出來的 SVG 字串
let vtracer = null;        // wasm 模組（第一次轉才載）

function syncSvgPresetHint() {
  const k = $("#wsSvgPreset").value;
  $("#wsSvgState").textContent = SVG_HINT[k] || "";
}

function setSvgSource(url, label) {
  svgUrl = url;
  svgImg = null;
  svgLast = "";
  $("#wsSvgIn").replaceChildren(el("img", { src: url, alt: "", loading: "lazy" }),
    el("div", { class: "muted sm ws-cap" }, label || ""));
  $("#wsSvgOut").replaceChildren(el("span", { class: "muted sm" }, "按「轉 SVG」開始"));
  $("#wsSvgMsg").textContent = "";
}

// ---------------------------------------------------------------- AI 重畫（ComfyUI ＋ UnlimitedSVG）
// 後端：src-tauri/src/server/api_workshop.rs 的 /api/workshop/svg*（節點包隨程式附、權重 2.3～3.5GB）
let svgAiState = null;

function paintSvgMode() {
  const ai = $("#wsSvgMode").value === "ai";
  $("#wsSvgAiBar").hidden = !ai;
  $("#wsSvgPreset").hidden = ai;          // 描邊預設對 AI 沒意義
  if (ai) refreshSvgStatus();
  else syncSvgPresetHint();
}

function paintSvgAiState(text) {
  const box = $("#wsSvgAiState");
  if (box) box.textContent = text;
}

async function refreshSvgStatus() {
  const box = $("#wsSvgAiState");
  try {
    svgAiState = await api("/api/workshop/svg/status");
  } catch (e) {
    box.textContent = `讀不到狀態：${e.message}`;
    return;
  }
  const hasModel = (svgAiState.models || []).length > 0;
  // ComfyUI 太舊（節點包要 0.47+ 才有 comfy.text_encoders.token_stream）：裝了也載不進去，直接講清楚
  if (svgAiState.too_old) {
    box.textContent = `ComfyUI ${svgAiState.comfy_version} 太舊：UnlimitedSVG 節點要 0.47.1 以上（舊版少了 comfy.text_encoders.token_stream），裝了也載不進去`;
    $("#wsSvgInstallNode").hidden = true;
    $("#wsSvgInstallModel").hidden = true;
    $("#wsSvgAiRun").disabled = true;
    return;
  }
  const bits = [];
  bits.push(svgAiState.node ? (svgAiState.restart_needed ? "節點已裝（要重開 ComfyUI）" : "節點已裝") : "還沒裝節點");
  bits.push(hasModel ? `權重：${svgAiState.models.join("、")}` : "還沒下載權重");
  bits.push(svgAiState.comfy ? "ComfyUI 連線中" : "ComfyUI 沒連線");
  if (svgAiState.comfy_version) bits.push(`ComfyUI ${svgAiState.comfy_version}`);
  box.textContent = bits.join("・");
  $("#wsSvgInstallNode").hidden = !!svgAiState.node && !svgAiState.restart_needed;
  $("#wsSvgInstallModel").hidden = hasModel;
  $("#wsSvgAiRun").disabled = !(svgAiState.node && !svgAiState.restart_needed && hasModel && svgAiState.comfy);
}

async function installSvg(part) {
  const btn = part === "node" ? $("#wsSvgInstallNode") : $("#wsSvgInstallModel");
  btn.disabled = true;
  $("#wsSvgAiState").textContent = part === "node" ? "複製節點包…" : "開始下載權重（可續傳）…";
  try {
    const r = await api("/api/workshop/svg/install", { json: { part, variant: $("#wsSvgVariant").value }, timeout: 0 });
    toast(part === "node" ? `節點裝好了${r.restart ? "，請重開 ComfyUI" : ""}` : "權重下載完成", "ok");
    await refreshSvgStatus();
  } catch (e) {
    $("#wsSvgAiState").textContent = `失敗：${e.message}`;
    toast(`安裝失敗：${e.message}`, "err");
  } finally {
    btn.disabled = false;
  }
}

/** 把目前選的圖送進 ComfyUI 的 input（AI 那條要 LoadImage 讀得到） */
async function svgImageToInput() {
  const r = await fetch(svgUrl);
  if (!r.ok) throw new Error(`讀不到要轉的圖（HTTP ${r.status}）`);
  const blob = await r.blob();
  const name = (svgUrl.split("/").pop() || "image").replace(/[?#].*$/, "");
  const file = new File([blob], /\.(png|jpe?g|webp)$/i.test(name) ? name : "workshop_in.png", { type: blob.type || "image/png" });
  const up = await uploadFile(file);
  return up.name;
}

async function runSvgAi() {
  if (!svgUrl) return toast("先選一張圖", "err");
  if (svgBusy) return;
  svgBusy = true;
  $("#wsSvgAiRun").disabled = true;
  $("#wsSvgMsg").textContent = "上傳圖片…";
  try {
    const image = await svgImageToInput();
    $("#wsSvgMsg").textContent = "AI 重畫中…（第一次會載入 3.5GB 模型，之後約 100 秒／張；完成前不要關掉）";
    const t0 = performance.now();
    const r = await api("/api/workshop/svg", { json: { image, variant: $("#wsSvgVariant").value, sampling: "greedy" }, timeout: 0 });
    const ms = Math.round(performance.now() - t0);
    const kb = Math.round(new Blob([r.svg]).size / 1024);
    const paths = (r.svg.match(/<path/g) || []).length;
    const url = URL.createObjectURL(new Blob([r.svg], { type: "image/svg+xml" }));
    const dl = el("button", { class: "akey sm", type: "button", "data-ic": "floppy", title: "下載 .svg" }, "下載 SVG");
    dl.onclick = () => {
      const a = el("a", { href: url, download: `vector_ai_${Date.now()}.svg` });
      document.body.append(a); a.click(); a.remove();
    };
    $("#wsSvgOut").replaceChildren(el("img", { class: "ws-svgprev", src: url, alt: "" }), dl,
      el("div", { class: "muted sm ws-cap" }, `${paths} 條路徑・${kb} KB・${Math.round(ms / 1000)} 秒`));
    $("#wsSvgMsg").textContent = `完成：SVG 存在 ${r.saved}${r.preview?.id ? `；預覽圖已進圖庫（id ${r.preview.id}）` : ""}`;
    toast(`AI 重畫完成：${paths} 條路徑、${kb} KB`, "ok");
    if (r.preview?.id) { app.refreshState?.(); import("./gallery.js").then((g) => g.invalidate?.()).catch(() => {}); }
  } catch (e) {
    $("#wsSvgMsg").textContent = `失敗：${e.message}`;
    toast(`AI 轉 SVG 失敗：${e.message}`, "err");
  } finally {
    svgBusy = false;
    $("#wsSvgAiRun").disabled = false;
  }
}

/** 把圖畫進 canvas 拿 RGBA（vtracer 收 raw RGBA） */
function imageToRgba(img, maxSide = 1600) {
  const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
  const w = Math.max(1, Math.round(img.naturalWidth * scale));
  const h = Math.max(1, Math.round(img.naturalHeight * scale));
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(img, 0, 0, w, h);
  return { data: ctx.getImageData(0, 0, w, h).data, w, h };
}

async function loadVtracer() {
  if (vtracer?.ready()) return vtracer;
  const mod = await import("/static/vendor/vtracer/vtracer.js");
  await mod.init();
  vtracer = mod;
  return mod;
}

async function runSvg() {
  if (!svgUrl) return toast("先選一張圖", "err");
  if (svgBusy) return;
  svgBusy = true;
  $("#wsSvgRun").disabled = true;
  $("#wsSvgMsg").textContent = "載入描邊引擎…（第一次會抓 wasm，之後很快）";
  try {
    if (!svgImg) {
      svgImg = await new Promise((ok, no) => {
        const im = new Image();
        im.onload = () => ok(im);
        im.onerror = () => no(new Error("讀不到這張圖"));
        im.src = svgUrl;
      });
    }
    const mod = await loadVtracer();
    const { data, w, h } = imageToRgba(svgImg);
    $("#wsSvgMsg").textContent = `描邊中…（${w}×${h}）`;
    const t0 = performance.now();
    const svg = mod.vectorize_rgba(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), w, h, SVG_PRESETS[$("#wsSvgPreset").value] || SVG_PRESETS.lineart);
    const ms = Math.round(performance.now() - t0);
    svgLast = svg;
    const kb = Math.round(new Blob([svg]).size / 1024);
    const paths = (svg.match(/<path/g) || []).length;
    const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
    const dl = el("button", { class: "akey sm", type: "button", "data-ic": "floppy", title: "下載 .svg" }, "下載 SVG");
    dl.onclick = () => {
      const a = el("a", { href: url, download: `vector_${Date.now()}.svg` });
      document.body.append(a); a.click(); a.remove();
    };
    $("#wsSvgOut").replaceChildren(el("img", { class: "ws-svgprev", src: url, alt: "" }), dl,
      el("div", { class: "muted sm ws-cap" }, `${paths} 條路徑・${kb} KB・${ms} ms`));
    $("#wsSvgMsg").textContent = "完成。想更乾淨：換「Logo／圖示」；想保留更多色：換「照片」。";
    toast(`轉好了：${paths} 條路徑、${kb} KB（${ms} ms）`, "ok");
  } catch (e) {
    $("#wsSvgMsg").textContent = `失敗：${e.message}`;
    toast(`轉 SVG 失敗：${e.message}`, "err");
  } finally {
    svgBusy = false;
    $("#wsSvgRun").disabled = false;
  }
}

/** 存進圖庫（跟「匯入圖片」同一條路：/api/gallery/import/upload） */
async function saveToGallery(blob, which) {
  const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
  const name = `ws_${which}_${stamp}.png`;
  const fd = new FormData();
  fd.append("file", blob, name);
  try {
    const r = await api("/api/gallery/import/upload", { method: "POST", body: fd, timeout: 120000 });
    const ok1 = r?.imported?.[0];
    const dup = r?.dup?.[0];
    if (ok1) {
      toast(`已存進圖庫：${name}（id ${ok1.id}）`, "ok");
      app.refreshState?.();
      galleryKick();
    } else if (dup) toast(`圖庫裡已經有同樣的圖了（id ${dup.id}）`, "ok");
    else toast(`沒有存進去：${r?.failed?.[0]?.error || "原因不明"}`, "err");
  } catch (e) { toast(`存進圖庫失敗：${e.message}`, "err"); }
}

/** 圖庫頁如果開著，讓它下次進來重新載入（不然看不到剛存的） */
function galleryKick() {
  import("./gallery.js").then((g) => g.invalidate?.()).catch(() => {});
}

/** 等一個條件成立（避免為了幾百毫秒的載入而亂猜） */
function waitFor(fn, ms) {
  return new Promise((res) => {
    const t0 = Date.now();
    const tick = () => {
      let v = null;
      try { v = fn(); } catch { v = null; }
      if (v) return res(v);
      if (Date.now() - t0 > ms) return res(null);
      setTimeout(tick, 80);
    };
    tick();
  });
}
