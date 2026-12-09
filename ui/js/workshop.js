// 工坊（2026-12-06）
//
// 为什么是一页獨立页：摳图、转 SVG、图層拆分、像素法线处理的是「任何一张图」，
// 跟遊戲管线無关。放在左側「工坊」分組，遊戲那組之后只放精靈表／Tileset／3D 这種「输出給引擎吃」的東西。
//
// 这一版（P0）有两个工具：
//   像素法线：单档 HTML（MIT，Pixel Art Lighter v3.6.1），同源 iframe 直接开，不重寫 ——
//             像素对齐、通道打包那些細節重寫等於重做一个工具
//   摳图（BEN3）：繪匣自己的后端跑 onnxruntime（/api/workshop/matte），不佔 ComfyUI 佇列，
//             ComfyUI 沒开也能用；模型 456MB（fp32、1024×1024），第一次按「安装模型」才下载
//
// iframe 的橋接方式（都是同源，所以直接拿它的 DOM／window，不用 postMessage）：
//   进：把图库的图（/img/<id>）做成 File 塞进它的 albedo 档案欄位，再觸發 change（它自己就會读）
//   出：点它的「Export Normal／Export Mask」，攔 URL.createObjectURL 拿 PNG Blob → 存进图库
//       （先关掉 showSaveFilePicker，不然它會走另存新档的系统视窗，我們就拿不到 bytes）
//
// 其余三个工具先列出來但标「还沒接」：不要让入口看起來能用、点下去卻是空的。
import { $, el, api, toast, pickFile, uploadFile, copyText } from "./util.js";
import { app } from "./state.js";
import { pickFromGallery } from "./gallery.js";

const TOOLS = [
  {
    id: "normal", name: "像素法线", ready: true,
    desc: "像素画專用的光照预览＋法线图／光照遮罩。丟一张图进去，调光源，导出法线 PNG。",
  },
  {
    id: "matte", name: "摳图", ready: true,
    desc: "BEN3 高品质去背（发絲、半透明、复雜边）。在繪匣自己的后端跑，不佔 ComfyUI 佇列；模型 456MB，第一次要下载。",
  },
  {
    id: "svg", name: "向量 SVG", ready: true,
    desc: "快速描边（VTracer，純前端）：线稿、Logo、像素图最适合；照片请用之后接的 AI 重画那條。",
  },
  {
    id: "layer", name: "图層拆分", ready: true,
    desc: "Ming-Image-0.2-Design-Layer：把一张图拆成多个可編輯的 RGBA 图層（Live2D／Photoshop 直接用），每層都會存進圖庫。",
  },
];

const FRAME_SRC = "/static/workshop/pixel-art-lighter.html";

// ---------------------------------------------------------------- 像素法线中文化（2026-12-08）
// 使用者回报「像素法线还是純英文」。工具的 HTML 是 Pixel Art Lighter v3.6.1 原档（MIT），
// 不去動它的原始碼，改成同源 iframe 载好后套一層文字对照：換掉文字節点与 title/aria-label，
// 再用 MutationObserver 顧到后來才長出來的東西（对话框、提示、版本记录）。
const ZH = {
  "Albedo": "原图（反照率）",
  "Normal": "法线图",
  "Light Mask": "光照遮罩",
  "Browse": "浏览…",
  "Remove": "移除",
  "Create": "产生",
  "Modify": "调整",
  "Export": "导出",
  "View": "检视",
  "Final": "最終效果",
  "Light Color": "光源颜色",
  "Light Cursor": "光源跟随",
  "Follow Mouse": "跟随鼠标",
  "BG Color": "背景色",
  "Detect BG": "自動偵測背景",
  "Hide BG": "隐藏背景",
  "Brightness": "亮度",
  "Falloff": "衰減",
  "Height": "高度",
  "Ambient": "環境光",
  "Advanced": "进阶",
  "Changelog": "版本记录",
  "Fit": "适应视窗",
  "Apply": "套用",
  "Cancel": "取消",
  "Create Normal Map": "产生法线图",
  "Normal Strength": "法线强度",
  "Average Angle": "平均角度",
  "Merge Outlines": "合併外框",
  "Outline": "外框",
  "Outline Strength": "外框强度",
  "Pixel Art Lighter": "像素法线工具",
  "Normal Map": "法线图",
  "Off": "关闭",
  "Follow": "跟随",
  "Mouse": "鼠标",
  "Select the Albedo image to use.": "请先选一张原图（Albedo）。",
  "Load Albedo Image": "载入原图",
  "No file selected": "还沒选档案",
  "Reset": "重设",
  "Reset All": "全部重设",
  "Save": "储存",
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
  // 大小寫不敏感（工具里有些标题是全大寫）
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
    // 保留原本前后的空白，只換掉文字本体（原文常有換行＋縮排）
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
  // 工具原档的 main 是 max-width:1180px 置中（作者給线上版用的）；塞进工坊右边就留一大片空白。
  // 不改原档，直接在 iframe 里补一段样式让它撐滿可用寬高。
  try {
    if (!doc.getElementById("ws-fit")) {
      const st = doc.createElement("style");
      st.id = "ws-fit";
      st.textContent = `
        main { max-width: none !important; margin: 0 !important; padding: 0 10px 8px !important; }
        body { overflow-x: hidden; }
      `;
      doc.head.append(st);
    }
  } catch { /* 同源，保险用 */ }
  const run = () => { try { translateTree(doc.body); } catch { /* 还沒長好，等 observer */ } };
  run();
  // 動態內容（对话框、hover 提示）用 observer 补；自己改自己會再觸發一次，靠 zhText 查不到就停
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
let loaded = false;          // iframe src 设過沒
let hooked = false;          // 橋接掛好沒
let lastPng = null;          // 攔到的 PNG Blob
let lastPngAt = 0;

export function init() {
  $("#wsTools").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-tool]");
    if (b) pick(b.dataset.tool);
  });
  $("#wsFromGallery").onclick = () => pickFromGallery((rec) => feedFromGallery(rec));
  // 选档案：共用 util.js 的全域 #filePick（不用再多一个 input）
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
  // 取回成品：法线图／光照遮罩各一颗（工具里那两个 Export 按鈕）
  $("#wsTakeNormal").onclick = () => take("normal");
  $("#wsTakeMask").onclick = () => take("mask");

  // 摳图（BEN3）
  $("#wsMatteInstall").onclick = installModel;
  $("#wsMatteGallery").onclick = () => pickFromGallery((rec) => setMatteSource({ gallery_id: rec.id }, `/img/${rec.id}`, rec.filename));
  $("#wsMatteFile").onclick = async () => {
    const f = await pickFile("image/png,image/jpeg,image/webp");
    if (!f) return;
    try {
      const up = await uploadFile(f);
      setMatteSource({ image: up.name }, `/input/${encodeURIComponent(up.name)}`, f.name);
    } catch (e) { toast(`上传失敗：${e.message}`, "err"); }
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
  // 圖層拆分（Ming-Image-0.2-Design-Layer）
  $("#wsLayerGallery").onclick = () => pickFromGallery((rec) => setLayerSource(`/img/${rec.id}`, rec.filename));
  $("#wsLayerFile").onclick = async () => {
    const f = await pickFile("image/png,image/jpeg,image/webp");
    if (!f) return;
    setLayerSource(URL.createObjectURL(f), f.name);
  };
  $("#wsLayerInstall").onclick = installLayers;
  $("#wsLayerRun").onclick = runLayers;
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
      } catch (err) { toast(`上传失敗：${err.message}`, "err"); }
    });
    void tag;
  }
}

export function show() {
  paintTools();
  paintStage();
  if (cur === "matte") refreshMatteStatus();
  if (cur === "svg") { syncSvgPresetHint(); paintSvgMode(); refreshSvgStatus(); }
  if (cur === "layer") refreshLayerStatus();
  if (!loaded) {
    loaded = true;
    $("#wsFrame").src = FRAME_SRC;
    $("#wsFrame").addEventListener("load", () => {
      hooked = false;
      try { localizeFrame($("#wsFrame").contentWindow); } catch { /* 同源，保险用 */ }
      hook();
    });
  }
}

export function onState() { /* 目前不需要跟著 /api/state 重画 */ }

/** 画左边的工具清单（只有 ready 的能点） */
function paintTools() {
  const box = $("#wsTools");
  if (!box || box.childElementCount) { syncOn(); return; }
  box.replaceChildren(...TOOLS.map((t) => el("button", {
    class: "ws-tool" + (t.ready ? "" : " soon") + (t.id === cur ? " on" : ""),
    type: "button", "data-tool": t.id, disabled: !t.ready,
    title: t.ready ? t.desc : `${t.desc}（还沒接，先列出來让你知道方向）`,
  }, el("b", {}, t.name), el("small", {}, t.ready ? "可以用" : "还沒接"))));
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
  if (!t?.ready) return toast(`「${t?.name || id}」还沒接：${t?.desc || ""}`, "err");
  cur = id;
  show();
}

/** 哪一个工具的工作区要露出來（iframe 那个／摳图面板），工具列也跟著換 */
function paintStage() {
  const normal = cur === "normal";
  $("#wsFrame").parentElement.hidden = !normal;    // .ws-stage（放 iframe 的那块）
  $("#wsNormalBar").hidden = !normal;
  $("#wsHint").hidden = !normal;
  $("#wsMattePanel").hidden = cur !== "matte";
  $("#wsSvgPanel").hidden = cur !== "svg";
  $("#wsLayerPanel").hidden = cur !== "layer";
  if (!normal) $("#wsHint").textContent = "";
}

// ---------------------------------------------------------------- iframe 橋接
/** 同源 iframe：改成「不跳系统另存新档、把 PNG 交給我們」 */
function hook() {
  const w = $("#wsFrame").contentWindow;
  const d = $("#wsFrame").contentDocument;
  if (!w || !d) return;
  try {
    // 1) 关掉 File System Access 的另存新档：不然它會开系统视窗，bytes 我們就拿不到
    w.showSaveFilePicker = undefined;
    // 2) 攔 createObjectURL：它 fallback 會用 URL.createObjectURL(blob) + <a download> 下载
    const realCreate = w.URL.createObjectURL.bind(w.URL);
    w.URL.createObjectURL = (obj) => {
      if (obj instanceof w.Blob && obj.type === "image/png") { lastPng = obj; lastPngAt = Date.now(); }
      return realCreate(obj);
    };
    // 3) 顺手吃掉 <a download> 的点击（不然每按一次导出就多一个下载）
    const proto = w.HTMLAnchorElement.prototype;
    const realClick = proto.click;
    proto.click = function () { if (this.hasAttribute("download")) return; return realClick.call(this); };
    hooked = true;
  } catch (e) {
    console.error("像素法线橋接掛不上", e);
    toast("像素法线的橋接掛不上（可能是 iframe 被跨來源擋住）：取回成品要自己按工具里的 Export", "err");
  }
}

/** 把一张图餵进工具（它自己會读档、画预览） */
async function feed(file) {
  if (!loaded) show();
  if (!hooked) { await waitFor(() => hooked, 4000); }
  const d = $("#wsFrame").contentDocument;
  const inp = d?.getElementById("albedo-file");
  if (!inp) return toast("工具还沒準備好（找不到 albedo 欄位），等一下再試", "err");
  const name = /\.png$/i.test(file.name || "") ? file.name : "albedo.png";
  const png = /^image\/png$/.test(file.type) ? file : await toPng(file);
  const dt = new DataTransfer();
  dt.items.add(new File([png], name, { type: "image/png" }));
  inp.files = dt.files;
  inp.dispatchEvent(new Event("change", { bubbles: true }));
  $("#wsHint").textContent = `已送进去：${name}（在右边调光、按「生成法线」，再按上面的「取回法线图」存进图库）`;
  toast("图已送进像素法线工具", "ok");
}

async function feedFromGallery(rec) {
  if (!rec || rec.missing) return toast("这张的档案不见了", "err");
  try {
    const r = await fetch(`/img/${rec.id}`);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    await feed(await r.blob());
  } catch (e) { toast(`读不到图库那张图：${e.message}`, "err"); }
}

/** 非 PNG 先转成 PNG（工具只吃 PNG） */
async function toPng(blob) {
  const bmp = await createImageBitmap(blob);
  const c = document.createElement("canvas");
  c.width = bmp.width; c.height = bmp.height;
  c.getContext("2d").drawImage(bmp, 0, 0);
  bmp.close?.();
  return new Promise((ok) => c.toBlob(ok, "image/png"));
}

/** 点工具自己的导出键，把攔到的 PNG 存进图库
 *  工具的法线图／遮罩是「先按 Generate → 跳一个预览对话框 → 按 Apply 才真的算出來」，
 *  而那个对话框在 iframe 视窗外（它自己的版面很高），用座标点不到 —— 这里直接叫它的 DOM。 */
async function take(which) {
  if (!hooked) return toast("工具还沒準備好，等一下再試", "err");
  const d = $("#wsFrame").contentDocument;
  const say = (t) => { $("#wsHint").textContent = t; };
  const byId = (id) => d.getElementById(id);

  // 1) 先確保真的有图：Export 是灰的就代表还沒算，走一次 Generate → Apply
  let exportBtn = byId(which === "mask" ? "export-mask" : "export-normal");
  if (!exportBtn) return toast("找不到导出键：工具改版了嗎？", "err");
  if (exportBtn.disabled) {
    say(which === "mask" ? "正在算光照遮罩…" : "正在算法线图…");
    const genBtn = byId(which === "mask" ? "generate-mask" : "generate-normal");
    if (!genBtn || genBtn.disabled) {
      say("先送一张图进來");
      return toast(which === "mask" ? "还沒有图可以算遮罩：先送一张图进去" : "还沒有图可以算法线：先送一张图进去", "err");
    }
    genBtn.click();
    // 工具的流程是「Generate → 开预览对话框 → 按 Apply 才真的算」。apply 在预览算完前是 disabled 的
    // （工具自己會 disable），所以要等它亮才点得動；对话框很高、Apply 落在 iframe 视窗外，座标点不到 → 直接叫 DOM
    await waitFor(() => byId("generator")?.open, 3000);
    const applyNow = () => byId("generator-apply");
    const ready = await waitFor(() => applyNow() && !applyNow().disabled, 15000);
    if (ready) applyNow().click();
    else {
      say("工具的「Apply」一直沒亮：预览还在算，或这张图太大");
      return toast("算法线图卡住：工具里自己按 Generate → Apply，再按「取回法线图」", "err");
    }
    await waitFor(() => !byId("generator")?.open, 8000);
    const done = await waitFor(() => !byId(which === "mask" ? "export-mask" : "export-normal").disabled, 20000);
    exportBtn = byId(which === "mask" ? "export-mask" : "export-normal");
    if (!done) {
      say("按了 Apply 但 Export 还是灰的");
      return toast("沒算出成品：工具里確认一下 Generate → Apply 有沒有成功", "err");
    }
  }

  // 2) 导出：攔 URL.createObjectURL 拿 PNG
  say("正在导出…");
  lastPng = null;
  const at = Date.now();
  exportBtn.click();
  const got = await waitFor(() => lastPng, 4000);
  if (!got) {
    say("导出时沒攔到 PNG");
    return toast("沒攔到 PNG：工具可能改成别的方式导出，先自己按 Export 下载", "err");
  }
  if (lastPngAt < at - 50) return toast("攔到的是上一次的图，再按一次", "err");
  await saveToGallery(got, which);
}

// ---------------------------------------------------------------- 摳图（BEN3，后端跑）
// 后端：src-tauri/src/server/api_workshop.rs ＋ src-tauri/src/matte.rs（onnxruntime，跟反推同一套）
let matteSrc = null;      // {gallery_id} 或 {image}
let matteBusy = false;
let matteState = { installed: false, size: 0 };

async function refreshMatteStatus() {
    try {
        matteState = await api("/api/workshop/matte/status");
        paintMatteState();
    } catch (e) {
        $("#wsMatteState").textContent = `读不到模型狀態：${e.message}`;
    }
}

function paintMatteState(text) {
    const box = $("#wsMatteState");
    if (text) { box.textContent = text; return; }
    const mb = Math.round((matteState.size || 0) / 1048576);
    box.textContent = matteState.installed ? "模型已安装，可以直接摳图" : `还沒下载模型（${mb}MB）：按「安装模型」`;
    $("#wsMatteInstall").hidden = !!matteState.installed;
    $("#wsMatteRun").disabled = !matteState.installed;
}

async function installModel() {
    $("#wsMatteInstall").disabled = true;
    paintMatteState("开始下载…（456MB，斷线會接著下载）");
    try {
        await api("/api/workshop/matte/install", { json: {}, timeout: 0 });
        await refreshMatteStatus();
        toast("BEN3 模型装好了", "ok");
    } catch (e) {
        paintMatteState(`下载失敗：${e.message}`);
        toast(`下载失敗：${e.message}`, "err");
    } finally {
        $("#wsMatteInstall").disabled = false;
    }
}

/** ws 的 workshop 事件（目前只有模型下载进度） */
export function onEvent(m) {
    if (m?.kind === "svg_download" && m.total) {
        paintSvgAiState(`下载權重 ${Math.round((100 * m.done) / m.total)}%（${Math.round(m.done / 1048576)}／${Math.round(m.total / 1048576)} MB）`);
        return;
    }
    if (m?.kind === "matte_download" && m.total) {
        const pct = Math.round((100 * m.done) / m.total);
        paintMatteState(`下载模型 ${pct}%（${Math.round(m.done / 1048576)}／${Math.round(m.total / 1048576)} MB）`);
    }
}

function setMatteSource(body, url, label) {
    matteSrc = body;
    $("#wsMatteIn").replaceChildren(el("img", { src: url, alt: "", loading: "lazy" }),
        el("div", { class: "muted sm ws-cap" }, label || ""));
    $("#wsMatteOut").replaceChildren(el("span", { class: "muted sm" }, "按「摳图」开始"));
    $("#wsMatteMsg").textContent = "";
}

async function runMatte() {
    if (!matteSrc) return toast("先选一张图", "err");
    if (matteBusy) return;
    matteBusy = true;
    $("#wsMatteRun").disabled = true;
    $("#wsMatteMsg").textContent = "摳图中…（第一次會载入模型，約 3～10 秒）";
    try {
        const rec = await api("/api/workshop/matte", { json: { ...matteSrc }, timeout: 5 * 60 * 1000 });
        $("#wsMatteOut").replaceChildren(el("img", { class: "ws-alpha", src: `/img/${rec.id}`, alt: "", loading: "lazy" }),
            el("div", { class: "muted sm ws-cap" }, `${rec.width}×${rec.height}・已存进图库（id ${rec.id}）`));
        $("#wsMatteMsg").textContent = `完成：${rec.filename}`;
        toast(`摳好了，已存进图库（id ${rec.id}）`, "ok");
        app.refreshState?.();
        import("./gallery.js").then((g) => g.invalidate?.()).catch(() => {});
    } catch (e) {
        $("#wsMatteMsg").textContent = `失敗：${e.message}`;
        toast(`摳图失敗：${e.message}`, "err");
    } finally {
        matteBusy = false;
        $("#wsMatteRun").disabled = !matteState.installed;
    }
}

// ---------------------------------------------------------------- 向量 SVG（VTracer wasm，純前端）
// 为什么純前端：描边是確定性演算法，不需要 GPU、不吃 ComfyUI 佇列，1 秒內就有結果。
// 照片類的「重画成向量」要 AI（UnlimitedSVG 工作流），之后再接一條；这里先把线稿／Logo／像素图顧好。
//
// 2026-12-10 校準（使用者回報「純色圖示轉出來線條深淺不均，比免費工具差」）：
//   兇手是 filter_speckle＝4——它把線條邊緣的小碎塊當雜點吃掉，細的地方就被啃出缺口、
//   看起來一節粗一節細。做了一輪參數對照（512 原圖／2× 上採樣／模糊＋二值化／cutout／polygon）：
//   filter_speckle 歸零 + path_precision 3~4 + length_threshold 2 的線條最飽滿、圓弧最順；
//   再把短邊不足 1024 的圖先放大到 1024 描邊，曲線就不必貼著像素格走（落差比 512 明顯）。
const SVG_PRESETS = {
  // 參数是 vtracer 的 Config（snake_case）：色块数＝color_precision、細節抹除＝filter_speckle
  lineart: { colormode: "binary", hierarchical: "stacked", mode: "spline", filter_speckle: 0, corner_threshold: 60, length_threshold: 2.0, max_iterations: 10, splice_threshold: 60, path_precision: 4 },
  logo:    { colormode: "color",  hierarchical: "stacked", mode: "spline", filter_speckle: 2, color_precision: 6, layer_difference: 16, corner_threshold: 60, length_threshold: 2.0, max_iterations: 10, splice_threshold: 60, path_precision: 3 },
  pixel:   { colormode: "color",  hierarchical: "stacked", mode: "polygon", filter_speckle: 0, color_precision: 8, layer_difference: 8, corner_threshold: 60, length_threshold: 2.0, max_iterations: 10, splice_threshold: 45, path_precision: 1 },
  photo:   { colormode: "color",  hierarchical: "cutout",  mode: "spline", filter_speckle: 10, color_precision: 8, layer_difference: 24, corner_threshold: 60, length_threshold: 4.0, max_iterations: 10, splice_threshold: 45, path_precision: 3 },
};
const SVG_HINT = {
  lineart: "黑白两色、线條優先：漫画、线稿、剪影、純色圖示",
  logo: "色块乾淨、抹掉小雜点：Logo、图示、貼紙",
  pixel: "硬边多边形、不抹細節：像素图、8-bit 素材",
  photo: "色块多、档案會很大：只建議小图或先縮图",
};

/** 描邊前先把圖放大到至少這個短邊（線稿／圖示才需要；照片放大只是變慢） */
function svgMinSide(preset) {
  return preset === "lineart" || preset === "logo" ? 1024 : 0;
}

let svgImg = null;         // 目前选的图（HTMLImageElement，已载好）
let svgUrl = "";
let svgBusy = false;
let svgLast = "";          // 上一次转出來的 SVG 字串
let vtracer = null;        // wasm 模組（第一次转才载）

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
  $("#wsSvgOut").replaceChildren(el("span", { class: "muted sm" }, "按「转 SVG」开始"));
  $("#wsSvgMsg").textContent = "";
}

// ---------------------------------------------------------------- 圖層拆分（Ming-Image-0.2-Design-Layer）
// 後端：/api/workshop/layers*（純正 ComfyUI 節點，權重 17GB：DiT 6.8G＋文字編碼器 10G＋VAE 254M）
let layerUrl = "", layerName = "", layerBusy = false;

function setLayerSource(url, label) {
  layerUrl = url;
  layerName = label || "";
  $("#wsLayerIn").replaceChildren(el("img", { src: url, alt: "", loading: "lazy" }),
    el("div", { class: "muted sm ws-cap" }, label || ""));
  $("#wsLayerOut").replaceChildren(el("span", { class: "muted sm" }, "按「拆圖層」開始：會依序跑出每一層，全部存進圖庫"));
  $("#wsLayerMsg").textContent = "";
}

async function refreshLayerStatus() {
  const box = $("#wsLayerState");
  let st;
  try {
    st = await api("/api/workshop/layers/status");
  } catch (e) {
    box.textContent = `讀不到狀態：${e.message}`;
    return;
  }
  const missing = (st.files || []).filter((f) => !f.installed);
  const bits = [st.ready ? "權重已就緒" : `還缺 ${missing.length} 個檔（${missing.map((f) => f.kind).join("、")}）`];
  bits.push(st.comfy ? "ComfyUI 連線中" : "ComfyUI 沒連線");
  if (st.comfy_version) bits.push(`ComfyUI ${st.comfy_version}`);
  box.textContent = bits.join("・");
  $("#wsLayerInstall").hidden = !!st.ready;
  $("#wsLayerRun").disabled = !(st.ready && st.comfy);
}

async function installLayers() {
  const btn = $("#wsLayerInstall");
  btn.disabled = true;
  $("#wsLayerMsg").textContent = "開始下載權重（約 17GB，可續傳；完成前不要關掉）…";
  try {
    await api("/api/workshop/layers/install", { json: {}, timeout: 0 });
    toast("圖層拆分權重下載完成", "ok");
    await refreshLayerStatus();
  } catch (e) {
    $("#wsLayerMsg").textContent = `下載失敗：${e.message}`;
    toast(`下載失敗：${e.message}`, "err");
  } finally {
    btn.disabled = false;
  }
}

/** 跟 AI 重畫一樣：把圖送進 ComfyUI 的 input，LoadImage 才讀得到 */
async function layerImageToInput() {
  const r = await fetch(layerUrl);
  if (!r.ok) throw new Error(`讀不到要拆的圖（HTTP ${r.status}）`);
  const blob = await r.blob();
  const name = (layerName || layerUrl.split("/").pop() || "image").replace(/[?#].*$/, "");
  const file = new File([blob], /\.(png|jpe?g|webp)$/i.test(name) ? name : "layer_in.png", { type: blob.type || "image/png" });
  const up = await uploadFile(file);
  return up.name;
}

async function runLayers() {
  if (!layerUrl) return toast("先選一張圖", "err");
  if (layerBusy) return;
  layerBusy = true;
  $("#wsLayerRun").disabled = true;
  $("#wsLayerOut").replaceChildren(el("span", { class: "muted sm" }, "處理中…"));
  try {
    $("#wsLayerMsg").textContent = "上傳圖片…";
    const image = await layerImageToInput();
    $("#wsLayerMsg").textContent = "拆分中…（第一次要載入 17GB 權重，可能幾分鐘；之後一張約 1～3 分鐘）";
    const t0 = performance.now();
    const body = {
      image,
      layers: Number($("#wsLayerN").value) || 6,
      scale: Number($("#wsLayerScale").value) || 768,
    };
    const prompt = $("#wsLayerPrompt").value.trim();
    if (prompt) body.prompt = prompt;
    const r = await api("/api/workshop/layers", { json: body, timeout: 0 });
    const secs = Math.round((performance.now() - t0) / 1000);
    const cards = (r.layers || []).map((x) => {
      const url = `/img/${x.image.id}`;
      return el("a", { class: "ws-layer", href: url, target: "_blank", rel: "noopener", title: `第 ${x.layer} 層（點開看原始 PNG）` },
        el("img", { src: `/thumb/${x.image.id}`, alt: `第 ${x.layer} 層`, loading: "lazy" }),
        el("span", { class: "muted sm" }, `第 ${x.layer} 層`));
    });
    $("#wsLayerOut").replaceChildren(...(cards.length ? cards : [el("span", { class: "muted sm" }, "沒有輸出")]));
    $("#wsLayerMsg").textContent = `完成：${r.count} 層・${r.width}×${r.height}・${secs} 秒・全部已存進圖庫`;
    toast(`拆好了：${r.count} 層`, "ok");
    app.refreshState?.();
    import("./gallery.js").then((g) => g.invalidate?.()).catch(() => {});
  } catch (e) {
    $("#wsLayerMsg").textContent = `失敗：${e.message}`;
    toast(`拆分失敗：${e.message}`, "err");
  } finally {
    layerBusy = false;
    $("#wsLayerRun").disabled = false;
  }
}

// ---------------------------------------------------------------- AI 重画（ComfyUI ＋ UnlimitedSVG）
// 后端：src-tauri/src/server/api_workshop.rs 的 /api/workshop/svg*（節点包随程式附、權重 2.3～3.5GB）
let svgAiState = null;

function paintSvgMode() {
  const ai = $("#wsSvgMode").value === "ai";
  $("#wsSvgAiBar").hidden = !ai;
  $("#wsSvgPreset").hidden = ai;          // 描边预设对 AI 沒意义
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
    box.textContent = `读不到狀態：${e.message}`;
    return;
  }
  const hasModel = (svgAiState.models || []).length > 0;
  // ComfyUI 太旧（節点包要 0.47+ 才有 comfy.text_encoders.token_stream）：装了也载不进去，直接講清楚
  if (svgAiState.too_old) {
    box.textContent = `ComfyUI ${svgAiState.comfy_version} 太旧：UnlimitedSVG 節点要 0.47.1 以上（旧版少了 comfy.text_encoders.token_stream），装了也载不进去`;
    $("#wsSvgInstallNode").hidden = true;
    $("#wsSvgInstallModel").hidden = true;
    $("#wsSvgAiRun").disabled = true;
    return;
  }
  const bits = [];
  bits.push(svgAiState.node ? (svgAiState.restart_needed ? "節点已装（要重开 ComfyUI）" : "節点已装") : "还沒装節点");
  bits.push(hasModel ? `權重：${svgAiState.models.join("、")}` : "还沒下载權重");
  bits.push(svgAiState.comfy ? "ComfyUI 连线中" : "ComfyUI 沒连线");
  if (svgAiState.comfy_version) bits.push(`ComfyUI ${svgAiState.comfy_version}`);
  box.textContent = bits.join("・");
  $("#wsSvgInstallNode").hidden = !!svgAiState.node && !svgAiState.restart_needed;
  $("#wsSvgInstallModel").hidden = hasModel;
  $("#wsSvgAiRun").disabled = !(svgAiState.node && !svgAiState.restart_needed && hasModel && svgAiState.comfy);
}

async function installSvg(part) {
  const btn = part === "node" ? $("#wsSvgInstallNode") : $("#wsSvgInstallModel");
  btn.disabled = true;
  $("#wsSvgAiState").textContent = part === "node" ? "复制節点包…" : "开始下载權重（可續传）…";
  try {
    const r = await api("/api/workshop/svg/install", { json: { part, variant: $("#wsSvgVariant").value }, timeout: 0 });
    toast(part === "node" ? `節点装好了${r.restart ? "，请重开 ComfyUI" : ""}` : "權重下载完成", "ok");
    await refreshSvgStatus();
  } catch (e) {
    $("#wsSvgAiState").textContent = `失敗：${e.message}`;
    toast(`安装失敗：${e.message}`, "err");
  } finally {
    btn.disabled = false;
  }
}

/** 把目前选的图送进 ComfyUI 的 input（AI 那條要 LoadImage 读得到） */
async function svgImageToInput() {
  const r = await fetch(svgUrl);
  if (!r.ok) throw new Error(`读不到要转的图（HTTP ${r.status}）`);
  const blob = await r.blob();
  const name = (svgUrl.split("/").pop() || "image").replace(/[?#].*$/, "");
  const file = new File([blob], /\.(png|jpe?g|webp)$/i.test(name) ? name : "workshop_in.png", { type: blob.type || "image/png" });
  const up = await uploadFile(file);
  return up.name;
}

async function runSvgAi() {
  if (!svgUrl) return toast("先选一张图", "err");
  if (svgBusy) return;
  svgBusy = true;
  $("#wsSvgAiRun").disabled = true;
  $("#wsSvgMsg").textContent = "上传图片…";
  try {
    const image = await svgImageToInput();
    $("#wsSvgMsg").textContent = "AI 重画中…（第一次會载入 3.5GB 模型，之后約 100 秒／张；完成前不要关掉）";
    const t0 = performance.now();
    const r = await api("/api/workshop/svg", { json: { image, variant: $("#wsSvgVariant").value, sampling: "greedy" }, timeout: 0 });
    const ms = Math.round(performance.now() - t0);
    const kb = Math.round(new Blob([r.svg]).size / 1024);
    const paths = (r.svg.match(/<path/g) || []).length;
    const url = URL.createObjectURL(new Blob([r.svg], { type: "image/svg+xml" }));
    const name = `vector_ai_${Date.now()}.svg`;
    const dl = el("button", { class: "akey sm", type: "button", "data-ic": "floppy", title: "下载 .svg" }, "下载 SVG");
    dl.onclick = () => {
      const a = el("a", { href: url, download: name });
      document.body.append(a); a.click(); a.remove();
      toast(`已开始下载 ${name}（如果没看到文件，用旁边的「复制代码」）`, "ok");
    };
    const cp = el("button", { class: "akey sm", type: "button", "data-ic": "copy", title: "把 SVG 原始码复制到剪贴板" }, "复制代码");
    cp.onclick = async () => {
      try {
        await copyText(r.svg);
        toast(`已复制 SVG 原始码（${kb} KB）`, "ok");
      } catch (e) { toast(`复制失败：${e.message}`, "err"); }
    };
    $("#wsSvgOut").replaceChildren(el("img", { class: "ws-svgprev", src: url, alt: "" }),
      el("div", { class: "row gap" }, dl, cp),
      el("div", { class: "muted sm ws-cap" }, `${paths} 條路徑・${kb} KB・${Math.round(ms / 1000)} 秒`));
    $("#wsSvgMsg").textContent = `完成：SVG 存在 ${r.saved}${r.preview?.id ? `；预览图已进图库（id ${r.preview.id}）` : ""}`;
    toast(`AI 重画完成：${paths} 條路徑、${kb} KB`, "ok");
    if (r.preview?.id) { app.refreshState?.(); import("./gallery.js").then((g) => g.invalidate?.()).catch(() => {}); }
  } catch (e) {
    $("#wsSvgMsg").textContent = `失敗：${e.message}`;
    toast(`AI 转 SVG 失敗：${e.message}`, "err");
  } finally {
    svgBusy = false;
    $("#wsSvgAiRun").disabled = false;
  }
}

/** 把图画进 canvas 拿 RGBA（vtracer 收 raw RGBA） */
function imageToRgba(img, maxSide = 1600, minSide = 0) {
  const w0 = img.naturalWidth || 1, h0 = img.naturalHeight || 1;
  let scale = Math.min(1, maxSide / Math.max(w0, h0));
  // 線稿／圖示：短邊不足 minSide 就先放大（最多 2 倍）。512 的圖直接描邊，曲線只能貼著像素格走，
  // 線條會一節一節；放大後邊緣是連續的灰階過渡，描出來的圓弧和斜線才順（2026-12-10 實測）
  const short = Math.min(w0, h0);
  if (minSide && short * scale < minSide) scale = Math.min(2, minSide / short);
  const w = Math.max(1, Math.round(w0 * scale));
  const h = Math.max(1, Math.round(h0 * scale));
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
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
  if (!svgUrl) return toast("先选一张图", "err");
  if (svgBusy) return;
  svgBusy = true;
  $("#wsSvgRun").disabled = true;
  $("#wsSvgMsg").textContent = "载入描边引擎…（第一次會抓 wasm，之后很快）";
  try {
    if (!svgImg) {
      svgImg = await new Promise((ok, no) => {
        const im = new Image();
        im.onload = () => ok(im);
        im.onerror = () => no(new Error("读不到这张图"));
        im.src = svgUrl;
      });
    }
    const mod = await loadVtracer();
    const preset = $("#wsSvgPreset").value;
    const { data, w, h } = imageToRgba(svgImg, 1600, svgMinSide(preset));
    $("#wsSvgMsg").textContent = `描边中…（${w}×${h}）`;
    const t0 = performance.now();
    const svg = mod.vectorize_rgba(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), w, h, SVG_PRESETS[preset] || SVG_PRESETS.lineart);
    const ms = Math.round(performance.now() - t0);
    svgLast = svg;
    const kb = Math.round(new Blob([svg]).size / 1024);
    const paths = (svg.match(/<path/g) || []).length;
    const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
    const name = `vector_${Date.now()}.svg`;
    const dl = el("button", { class: "akey sm", type: "button", "data-ic": "floppy", title: "下载 .svg" }, "下载 SVG");
    dl.onclick = () => {
      const a = el("a", { href: url, download: name });
      document.body.append(a); a.click(); a.remove();
      toast(`已开始下载 ${name}（如果没看到文件，用旁边的「复制代码」）`, "ok");
    };
    // WebView2 有時候會把 blob: 的 <a download> 靜默吃掉（按了完全沒反應），所以留一個一定拿得到的出口
    const cp = el("button", { class: "akey sm", type: "button", "data-ic": "copy", title: "把 SVG 原始码复制到剪贴板（贴进编辑器存成 .svg）" }, "复制代码");
    cp.onclick = async () => {
      try {
        await copyText(svg);
        toast(`已复制 SVG 原始码（${kb} KB）`, "ok");
      } catch (e) { toast(`复制失败：${e.message}`, "err"); }
    };
    $("#wsSvgOut").replaceChildren(el("img", { class: "ws-svgprev", src: url, alt: "" }),
      el("div", { class: "row gap" }, dl, cp),
      el("div", { class: "muted sm ws-cap" }, `${paths} 條路徑・${kb} KB・${ms} ms`));
    $("#wsSvgMsg").textContent = "完成。想更乾淨：換「Logo／图示」；想保留更多色：換「照片」。";
    toast(`转好了：${paths} 條路徑、${kb} KB（${ms} ms）`, "ok");
  } catch (e) {
    $("#wsSvgMsg").textContent = `失敗：${e.message}`;
    toast(`转 SVG 失敗：${e.message}`, "err");
  } finally {
    svgBusy = false;
    $("#wsSvgRun").disabled = false;
  }
}

/** 存进图库（跟「汇入图片」同一條路：/api/gallery/import/upload） */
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
      toast(`已存进图库：${name}（id ${ok1.id}）`, "ok");
      app.refreshState?.();
      galleryKick();
    } else if (dup) toast(`图库里已經有同样的图了（id ${dup.id}）`, "ok");
    else toast(`沒有存进去：${r?.failed?.[0]?.error || "原因不明"}`, "err");
  } catch (e) { toast(`存进图库失敗：${e.message}`, "err"); }
}

/** 图库页如果开著，让它下次进來重新载入（不然看不到刚存的） */
function galleryKick() {
  import("./gallery.js").then((g) => g.invalidate?.()).catch(() => {});
}

/** 等一个條件成立（避免为了幾百毫秒的载入而亂猜） */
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
