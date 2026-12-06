// 工坊（2026-12-06）
//
// 為什麼是一頁獨立頁：摳圖、轉 SVG、圖層拆分、像素法線處理的是「任何一張圖」，
// 跟遊戲管線無關。放在左側「工坊」分組，遊戲那組之後只放精靈表／Tileset／3D 這種「輸出給引擎吃」的東西。
//
// 這一版（P0）只做「像素法線」：它是單檔 HTML（MIT，Pixel Art Lighter v3.6.1），
// 同源 iframe 直接開，不重寫 —— 像素對齊、通道打包那些細節重寫等於重做一個工具。
//
// iframe 的橋接方式（都是同源，所以直接拿它的 DOM／window，不用 postMessage）：
//   進：把圖庫的圖（/img/<id>）做成 File 塞進它的 albedo 檔案欄位，再觸發 change（它自己就會讀）
//   出：點它的「Export Normal／Export Mask」，攔 URL.createObjectURL 拿 PNG Blob → 存進圖庫
//       （先關掉 showSaveFilePicker，不然它會走另存新檔的系統視窗，我們就拿不到 bytes）
//
// 其餘三個工具先列出來但標「還沒接」：不要讓入口看起來能用、點下去卻是空的。
import { $, el, api, toast, pickFile } from "./util.js";
import { app } from "./state.js";
import { pickFromGallery } from "./gallery.js";

const TOOLS = [
  {
    id: "normal", name: "像素法線", ready: true,
    desc: "像素畫專用的光照預覽＋法線圖／光照遮罩。丟一張圖進去，調光源，匯出法線 PNG。",
  },
  {
    id: "matte", name: "摳圖", ready: false,
    desc: "BEN3：髮絲、半透明、複雜邊的高品質去背（圖與影片）。目前先用圖庫的「一鍵去背」（BiRefNet）。",
  },
  {
    id: "svg", name: "向量 SVG", ready: false,
    desc: "任意圖轉可編輯的向量檔。爆走：UnlimitedSVG 工作流（慢、像原圖）＋直接描邊（快、乾淨）。",
  },
  {
    id: "layer", name: "圖層拆分", ready: false,
    desc: "Ming-Image-0.2-Design-Layer：把一張圖拆成可編輯的 RGBA 圖層（Live2D／PS 直接用）。",
  },
];

const FRAME_SRC = "/static/workshop/pixel-art-lighter.html";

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
}

export function show() {
  paintTools();
  if (!loaded) {
    loaded = true;
    $("#wsFrame").src = FRAME_SRC;
    $("#wsFrame").addEventListener("load", () => { hooked = false; hook(); });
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
