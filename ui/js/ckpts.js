// 模型頁（主模型／UNet／DiT）2026-12-06
// LoRA 頁有的東西，主模型也要有：伴生圖（預覽圖）、我的備註、標籤、分類、收藏、改名、預設參數、加到生成。
// 目的很單純：一排模型光看檔名看不出風格偏向，也沒地方寫「這顆適合什麼、幾步、會不會糊」。
//
// 資料從哪裡來
//   清單：/api/models/inventory（掃硬碟；ComfyUI 沒開也讀得到）
//   備忘：GET/POST /api/models/meta（2026-12-06 加的主程式路由，存在 anima.db 的 model_meta 表）
//         顯示名稱、我的備註、標籤、分類、收藏、伴生圖都在這裡；開頁一次讀完，之後每次只送改到的那一欄
import { $, el, api, toast, debounce, fmtBytes, pickFile, uploadFile, peekFor, tipFor, siteAnchor, webUrl } from "./util.js";
import { app } from "./state.js";

const META = "/api/models/meta";
const KIND_ZH = { diffusion_models: "UNet／DiT", checkpoints: "Checkpoint", other: "其他" };
const FAM = { anima: "Anima", qwen21: "Qwen 2.1", moss: "MOSS Image", krea2: "Krea 2", mmimage: "MiniMax H3 Image", sdxl: "SDXL", sd15: "SD1.5", flux: "Flux", sd3: "SD3", other: "其他" };
const PAGE = 60;

let items = [];          // [{name, key, size, root, external, family, kind, sub}]
let metas = new Map();   // 檔名 → meta
let shown = 0, loading = false, loadedOnce = false;
let metaReady = true;    // 主程式有沒有 /api/models/meta（舊版 exe 沒有：只讀得到清單，存不了備忘）

// ---------------------------------------------------------------- 備忘
// 新版主程式有 GET／POST /api/models/meta，備忘存在 anima.db 的 model_meta 表。
// 舊版 exe 沒有這支路由：退回「借放 lora_meta」的老辦法（鍵加 __ckpt:: 前綴，另用一列索引記哪些寫過），
// 這樣在還沒重新打包之前，這一頁照樣能改名、寫備註，只是資料暫時住在 lora_meta 裡。
const LEGACY_NS = "__ckpt::";
const LEGACY_INDEX = "__ckpt_index__";
let legacyKeys = new Set();

/** 一次讀完所有主模型的備忘。舊版主程式沒有這支路由 → 走借放 lora_meta 的退路。 */
async function loadMetas() {
  metas = new Map();
  try {
    const r = await api(META);
    for (const [name, m] of Object.entries(r?.items || {})) metas.set(name, m && typeof m === "object" ? m : {});
    metaReady = true;
    return;
  } catch (e) {
    // 404＝這台的主程式還是舊版（沒有這支路由）；其他錯誤照正常報出來
    metaReady = e.status !== 404;
    if (metaReady) { toast(`讀不到模型備忘：${e.message}`, "err"); return; }
  }
  // 退路：先讀索引，只讀寫過備忘的那幾顆（lora_meta 的 POST 會順手建空列，不能逐顆讀）
  try {
    const idx = await api("/api/loras/meta", { json: { name: LEGACY_INDEX } });
    legacyKeys = new Set((idx?.tags || []).filter((x) => typeof x === "string"));
    await Promise.all([...legacyKeys].map(async (key) => {
      try { metas.set(key, await api("/api/loras/meta", { json: { name: LEGACY_NS + key } }) || {}); }
      catch { /* 單一顆讀失敗就當沒有 */ }
    }));
  } catch { legacyKeys = new Set(); }
}
const metaOf = (it) => metas.get(it.key) || {};
/** 只送有改到的欄位：後端是合併寫回，沒送的欄位不會被洗掉 */
async function metaSet(key, patch) {
  const r = metaReady
    ? await api(META, { json: { name: key, ...patch } })
    : await api("/api/loras/meta", { json: { name: LEGACY_NS + key, ...patch } });
  metas.set(key, r || {});
  if (!metaReady && !legacyKeys.has(key)) {
    legacyKeys.add(key);
    api("/api/loras/meta", { json: { name: LEGACY_INDEX, tags: [...legacyKeys] } }).catch(() => {});
  }
  return r || {};
}

// ---------------------------------------------------------------- 顯示用的欄位
const bare = (name) => String(name || "").replace(/\.safetensors$/i, "").split(/[\\/]/).pop();
// 顯示名稱：自己改過的 → 檔案自己寫的名字（GGUF 的 general.name 等）→ 檔名。
// 檔名常常是下載當下的舊名字（例如 Checkpoint Diffusion Model.gguf 其實是 Realism V2.5），
// 有 fileTitle 才看得出來是哪顆。
const titleOf = (it) => metaOf(it).title || it.fileTitle || bare(it.name);
const noteOf = (it) => metaOf(it).user_note || "";
const tagsOf = (it) => {
  const t = metaOf(it).tags;
  return Array.isArray(t) ? t.filter((x) => typeof x === "string" && x.trim()) : [];
};
const famLabel = (it) => FAM[it.family] || app.state?.models?.family_names?.[it.family] || "其他";
const catOf = (it) => metaOf(it).category || "";
const favOf = (it) => !!metaOf(it).fav;
/** 伴生圖：preview 存 "img:<input 檔名>"（自己上傳）或 "gal:<圖庫 id>"（從圖庫挑一張） */
function previewUrl(it) {
  const p = String(metaOf(it).preview || "");
  if (p.startsWith("img:")) return `/input/${encodeURIComponent(p.slice(4))}`;
  if (p.startsWith("gal:")) return `/thumb/${encodeURIComponent(p.slice(4))}`;
  // 沒自己挑過：模型旁邊放同名圖（<檔名>.png/.jpg/.webp）就當伴生圖，跟 LoRA 一樣
  if (!p && it.local_preview) return `/api/models/local-preview?root=${encodeURIComponent(it.root)}&name=${encodeURIComponent(it.name)}`;
  return "";
}
/** 這顆能不能在生成頁選（只有內建流程認得的家族、而且真的在模型選單裡才行） */
const canGenerate = (it) => (app.state?.models?.unets || []).includes(it.name.replace(/\//g, "\\"));

// ---------------------------------------------------------------- 進頁面
export function init() {
  $("#ckQ").oninput = debounce(() => render(true), 150);
  for (const id of ["#ckFamily", "#ckKind", "#ckFav"]) $(id).onchange = () => render(true);
  $("#ckRefresh").onclick = () => load(true);
}

export function show() { load(!loadedOnce); }

export function onState() {
  if (!loadedOnce) return;
  fillFilters();
  if (app.page === "models") render(true);
}

async function load(force = false) {
  if (loading) return;
  loading = true;
  const grid = $("#ckGrid");
  if (force || !items.length) grid.replaceChildren(el("div", { class: "empty-span muted pad" }, "讀取模型清單…"));
  let inv;
  try {
    inv = await api("/api/models/inventory", { timeout: 0 });
  } catch (e) {
    grid.replaceChildren(el("div", { class: "empty-span muted pad" }, `讀不到模型清單：${e.message}`));
    loading = false;
    return;
  }
  const groups = (inv.groups || []).filter((g) => g.kind === "diffusion_models" || g.kind === "checkpoints");
  items = [];
  for (const g of groups) for (const f of g.files || []) {
    items.push({ name: f.name, key: f.name, size: f.size, root: f.root, external: !!f.external, family: f.family || "", sub: f.sub || "", kind: g.kind, fileTitle: f.file_title || "", local_preview: !!f.local_preview });
  }
  // 備忘：一次讀完（一個請求，不管有幾顆模型）
  await loadMetas();
  loadedOnce = true;
  loading = false;
  fillFilters();
  render(true);
}

function fillFilters() {
  const fill = (id, options) => {
    const box = $(id), old = box.value;
    box.replaceChildren(...options.map(([value, label]) => el("option", { value }, label)));
    box.value = [...box.options].some((o) => o.value === old) ? old : "";
  };
  const fams = [...new Set(items.map(famLabel))].sort((a, b) => (a === "其他") - (b === "其他") || a.localeCompare(b));
  fill("#ckFamily", [["", "全部家族"], ...fams.map((f) => [f, f])]);
  const kinds = [...new Set(items.map((it) => it.kind))];
  fill("#ckKind", [["", "全部種類"], ...kinds.map((k) => [k, KIND_ZH[k] || k])]);
}

function filtered() {
  const q = $("#ckQ").value.trim().toLowerCase(), fam = $("#ckFamily").value, kind = $("#ckKind").value;
  const fav = $("#ckFav").checked;
  return items.filter((it) => {
    if (fam && famLabel(it) !== fam) return false;
    if (kind && it.kind !== kind) return false;
    if (fav && !favOf(it)) return false;
    if (!q) return true;
    return [titleOf(it), it.name, famLabel(it), noteOf(it), tagsOf(it).join(" "), catOf(it)].join(" ").toLowerCase().includes(q);
  });
}

function render(reset = true) {
  const g = $("#ckGrid");
  if (!g) return;
  // 排序：收藏優先，其餘照檔名（照顯示名稱排的話，改個名字卡片就跳位置，很難找）
  const list = filtered().sort((a, b) => (favOf(b) ? 1 : 0) - (favOf(a) ? 1 : 0) || a.name.localeCompare(b.name));
  if (reset) { shown = 0; g.replaceChildren(); }
  const end = Math.min(list.length, shown + PAGE);
  for (const it of list.slice(shown, end)) g.append(card(it));
  shown = end;
  $("#ckTotal").textContent = `${list.length} / ${items.length} 個`;
  if (!metaReady) g.prepend(el("div", { class: "warnbox sm", style: "grid-column:1/-1" },
    "這台的主程式還是舊版（沒有 /api/models/meta）：備忘先存在 LoRA 的備忘表裡（改名、備註照樣能用）。",
    " ", el("b", {}, "重新打包主程式後會自動搬過去"), "——新版讀的是 model_meta 表，兩邊不會打架。"));
  if (!items.length) g.append(el("div", { class: "empty-span muted pad" }, "硬碟上找不到主模型。到「設定 → 模型與工作流」加資料夾或下載模型。"));
  else if (!list.length) g.append(el("div", { class: "empty-span muted pad" }, "沒有符合條件的模型。"));
}

// ---------------------------------------------------------------- 卡片
function card(it) {
  const url = previewUrl(it);
  const tags = tagsOf(it);
  const ph = el("div", { class: "ph" + (url ? " zoom" : " none"), title: url ? "點一下看大圖" : "還沒有伴生圖：按下面的「換伴生圖」挑一張，之後一眼就看出這顆的風格" });
  if (url) {
    const img = el("img", { class: "ph-img", src: url, alt: "", loading: "lazy" });
    img.onerror = () => { ph.classList.remove("zoom"); ph.replaceChildren(...phName(it)); };
    ph.append(img);
    ph.onclick = () => openImage(it);
    peekFor(ph, () => previewUrl(it));
  } else ph.append(...phName(it));

  return el("div", { class: "card ck-card" },
    ph,
    el("div", { class: "bd" },
      el("div", { class: "t" },
        tipFor(el("span", { class: "clamp-title" }, titleOf(it)), () => titleOf(it)),
        el("span", { class: "badge fam" }, famLabel(it)),
        el("span", { class: "badge" + (it.kind === "checkpoints" ? " src" : "") , title: it.kind === "checkpoints" ? "放在 models\\checkpoints" : "放在 models\\diffusion_models" }, KIND_ZH[it.kind] || it.kind),
        it.external ? el("span", { class: "badge", title: it.root }, "外部資料夾") : null),
      tipFor(el("div", { class: "st" }, it.name), () => `${it.name}\n${fmtBytes(it.size)}\n${it.root}`),
      el("div", { class: "lora-card-meta" },
        catOf(it) ? el("span", { class: "badge" }, catOf(it)) : null,
        ...tags.slice(0, 8).map((tag) => el("button", {
          class: "chip", type: "button", title: `只看標籤：${tag}`,
          onclick: () => { $("#ckQ").value = tag; render(true); },
        }, tag))),
      noteOf(it) ? tipFor(el("div", { class: "lora-user-note clamp-desc pre" }, noteOf(it)), () => noteOf(it)) : null,
      el("div", { class: "ft ck-ft" },
        el("button", { class: "btn sm primary", type: "button", title: canGenerate(it) ? "把生成頁的模型換成這顆" : "生成頁的模型選單裡沒有這顆（家族不是內建畫得出來的，或放在 checkpoints）", disabled: !canGenerate(it), onclick: () => addToGen(it) }, "加到生成"),
        el("button", { class: "btn sm", type: "button", title: "改顯示名稱（清空回到檔名）", onclick: () => editText(it, "title") }, "改名"),
        el("button", { class: "btn sm", type: "button", title: "我的備註：適合什麼、幾步、會不會糊…只給自己看", onclick: () => editText(it, "user_note") }, noteOf(it) ? "備註 ✎" : "加備註"),
        el("button", { class: "btn sm", type: "button", title: "標籤（逗號分隔）", onclick: () => editText(it, "tags") }, "標籤"),
        el("button", { class: "btn sm", type: "button", title: "挑一張圖當這顆模型的伴生圖：上傳，或從圖庫挑", onclick: () => pickPreview(it) }, "換伴生圖"),
        el("button", { class: "btn sm", type: "button", title: canGenerate(it) ? "開生成頁的「模型預設」：步數、CFG、尺寸…切到這顆時自動套用" : "這顆不在生成頁的模型選單裡", disabled: !canGenerate(it), onclick: () => defaultsFor(it) }, "預設參數"),
        el("button", { class: "btn sm", type: "button", title: it.root, onclick: () => reveal(it) }, "開資料夾"),
        // 已經下載的模型也可以手動貼網址綁定（跟 LoRA 一樣）：補來源連結、伴生圖，可順便改成 C 站的檔名
        el("button", { class: "btn sm", type: "button", title: "貼上 C 站模型頁網址：補來源連結與伴生圖（可以順便改成 C 站的檔名）", onclick: () => bindUrl(it) }, metaOf(it).source_url ? "換連結" : "綁定網址"),
        // 官網／C 站連結：跟 LoRA 頁同一顆 ↗ 圖示（util.js 的 siteAnchor），
        // 網域自動用 civitai.red（.com 會擋掉部分模型頁），按住 Shift 點換 .com
        (metaOf(it).source_url ? siteAnchor(metaOf(it).source_url, `在 C 站開啟：${webUrl(metaOf(it).source_url)}`) : null),
        // 刪除（2026-12-08 使用者要的）：跟 LoRA 一樣搬到「待刪除\模型」，不是直接刪掉，後悔還撈得回來
        el("button", { class: "btn sm danger", type: "button", title: "搬到「待刪除\\模型」（不是真的刪，搬回去就能再用）", onclick: () => remove(it) }, "移到待刪除"),
        el("button", { class: "icon", type: "button", title: "收藏", "aria-label": "收藏", onclick: () => toggleFav(it) }, favOf(it) ? "★" : "☆"))));
}

/** 手動綁定：貼 C 站網址 → 抓版本資料、補來源與伴生圖；可選擇順便改成 C 站的檔名 */
async function bindUrl(it) {
  const url = window.prompt("貼上 C 站模型頁網址（civitai.com 或 civitai.red 都可以）", metaOf(it).source_url || "");
  if (!url) return;
  const renaming = window.confirm("要不要順便把檔名改成 C 站上的名稱？\n（會一起更新模型預設參數、索引與備忘；不改也可以）");
  try {
    const r = await api("/api/models/bind", { json: { root: it.root, name: it.name, url: url.trim(), rename: renaming }, timeout: 120000 });
    toast(`已綁定：${r.model || ""} ${r.version || ""}${r.renamed ? `，檔名改成 ${r.renamed.new}` : ""}`, "ok");
    load(true);
  } catch (e) {
    toast(`綁定失敗：${e.message}`, "err");
  }
}

async function remove(it) {
  if (!confirm(`要把「${titleOf(it)}」搬到「待刪除\\模型」嗎？\n檔案：${it.root}${it.root.includes("/") ? "/" : "\\"}${it.name}\n（不是直接刪掉，之後還能從資料夾撈回來）`)) return;
  try {
    const r = await api("/api/models/delete", { json: { root: it.root, name: it.name, trash: true } });
    toast(r.moved_to ? `已搬到 ${r.moved_to}` : "已移到待刪除", "ok");
    load(true);
  } catch (e) {
    toast(`刪除失敗：${e.message}`, "err");
  }
}

function phName(it) {
  return [el("div", { class: "ph-name" }, titleOf(it)), el("div", { class: "ph-note" }, famLabel(it) + "・" + fmtBytes(it.size))];
}

function openImage(it) {
  const url = previewUrl(it);
  if (!url) return;
  const img = $("#ckBigImg");
  $("#ckBigTitle").textContent = titleOf(it);
  $("#ckBigMeta").textContent = [it.name, famLabel(it), fmtBytes(it.size), catOf(it)].filter(Boolean).join("・");
  img.src = url;
  $("#ckBig").hidden = false;
}

// ---------------------------------------------------------------- 動作
async function addToGen(it) {
  const g = await import("./gen.js");
  if (!g.chooseModel(it.name.replace(/\//g, "\\"))) return toast("生成頁的模型選單裡沒有這顆", "err");
  app.showPage("gen");
  toast(`已換成「${titleOf(it)}」`, "ok");
}

async function defaultsFor(it) {
  const g = await import("./gen.js");
  if (!g.openDefaultsFor(it.name.replace(/\//g, "\\"))) return toast("生成頁的模型選單裡沒有這顆", "err");
}

async function reveal(it) {
  const sep = it.root.includes("/") ? "/" : "\\";
  try { await api("/api/reveal", { json: { path: it.root + sep + it.name.replace(/\//g, sep) } }); }
  catch (e) { toast(e.message, "err"); }
}

async function toggleFav(it) {
  await metaSet(it.key, { fav: !favOf(it) });
  render(true);
}

// 改名／備註／標籤共用一個彈窗（跟 LoRA 頁一樣：多行、可以寫很多）
let editing = null;
function ensureDialog() {
  if ($("#ckDlg")) return;
  const dlg = el("div", { class: "modal", id: "ckDlg", hidden: true },
    el("div", { class: "dialog wide" },
      el("div", { class: "row between" }, el("b", { id: "ckDlgTitle" }, "編輯"), el("button", { class: "minikey red", type: "button", "data-close": "", "aria-label": "關閉" }, "×")),
      el("div", { class: "muted sm", id: "ckDlgHint" }),
      el("textarea", { id: "ckDlgText", class: "lte-text", rows: "8", spellcheck: "false", "aria-label": "內容" }),
      el("div", { class: "row gap" },
        el("span", { class: "grow" }),
        el("button", { class: "akey", type: "button", "data-close": "" }, "取消"),
        el("button", { class: "akey go", type: "button", id: "ckDlgSave" }, "儲存"))));
  document.body.append(dlg);
  $("#ckDlgSave").onclick = async () => {
    const fn = editing?.save;
    const v = $("#ckDlgText").value;
    $("#ckDlg").hidden = true;
    editing = null;
    await fn?.(v);
  };
}

const FIELD = {
  title: {
    label: "改顯示名稱", rows: 3,
    hint: (it) => `只改這一頁看到的名字，檔案不動（檔案還是 ${it.name}）。清空＝回到檔名。`,
    value: (it) => metaOf(it).title || "",
    save: (it, v) => metaSet(it.key, { title: v.trim() }),
  },
  user_note: {
    label: "我的備註", rows: 10,
    hint: () => "只給自己看：這顆適合什麼、幾步、CFG、會不會糊、配哪個 VAE／加速 LoRA 比較穩。不會進提示詞，也不會影響生成。",
    value: (it) => metaOf(it).user_note || "",
    save: (it, v) => metaSet(it.key, { user_note: v.trim() }),
  },
  tags: {
    label: "標籤", rows: 3,
    hint: () => "用逗號分隔，例：寫實, 二次元, 暗色調。標籤可以拿來搜尋（搜尋框打標籤就找得到）。",
    value: (it) => tagsOf(it).join(", "),
    save: (it, v) => metaSet(it.key, { tags: v.split(/[,，\n]/).map((x) => x.trim()).filter(Boolean).slice(0, 40) }),
  },
};

async function editText(it, field) {
  ensureDialog();
  const f = FIELD[field];
  editing = { it, save: async (v) => { await f.save(it, v); render(true); toast("已儲存", "ok"); } };
  $("#ckDlgTitle").textContent = `${f.label}：${titleOf(it)}`;
  $("#ckDlgHint").textContent = f.hint(it);
  const ta = $("#ckDlgText");
  ta.rows = f.rows;
  ta.value = f.value(it);
  $("#ckDlg").hidden = false;
  setTimeout(() => ta.focus(), 30);
}

// ---------------------------------------------------------------- 伴生圖
let pickTarget = null;
function ensurePicker() {
  if ($("#ckPick")) return;
  const grid = el("div", { class: "cards compact", id: "ckPickGrid" });
  const dlg = el("div", { class: "modal", id: "ckPick", hidden: true },
    el("div", { class: "dialog wide" },
      el("div", { class: "row between" }, el("b", { id: "ckPickTitle" }, "伴生圖"), el("button", { class: "minikey red", type: "button", "data-close": "", "aria-label": "關閉" }, "×")),
      el("div", { class: "muted sm" }, "挑一張最能代表這顆模型風格的圖：從圖庫挑最近的作品，或上傳一張。之後卡片上就會顯示它（滑過看大圖）。"),
      el("div", { class: "row gap wrap" },
        el("button", { class: "akey sm", type: "button", id: "ckPickUpload", "data-ic": "floppy" }, "上傳一張圖"),
        el("button", { class: "akey sm", type: "button", id: "ckPickClear" }, "清除伴生圖"),
        el("span", { class: "muted sm", id: "ckPickMsg" })),
      grid));
  document.body.append(dlg);
  $("#ckPickUpload").onclick = async () => {
    const f = await pickFile("image/*");
    if (!f || !pickTarget) return;
    $("#ckPickMsg").textContent = "上傳中…";
    try {
      const up = await uploadFile(f);
      await metaSet(pickTarget.key, { preview: "img:" + up.name });
      $("#ckPick").hidden = true;
      render(true);
      toast("伴生圖已換好", "ok");
    } catch (e) { $("#ckPickMsg").textContent = "上傳失敗：" + e.message; }
  };
  $("#ckPickClear").onclick = async () => {
    if (!pickTarget) return;
    await metaSet(pickTarget.key, { preview: "" });
    $("#ckPick").hidden = true;
    render(true);
    toast("已清掉伴生圖", "ok");
  };
}

async function pickPreview(it) {
  ensurePicker();
  pickTarget = it;
  $("#ckPickTitle").textContent = `換伴生圖：${titleOf(it)}`;
  $("#ckPickMsg").textContent = "";
  $("#ckPick").hidden = false;
  const grid = $("#ckPickGrid");
  grid.replaceChildren(el("div", { class: "muted sm pad" }, "讀圖庫…"));
  let recs = [];
  try { recs = (await api("/api/gallery?offset=0&limit=60&q=&sort=new")).items || []; }
  catch (e) { grid.replaceChildren(el("div", { class: "warnbox sm" }, `讀不到圖庫：${e.message}`)); return; }
  if (!recs.length) { grid.replaceChildren(el("div", { class: "muted sm pad" }, "圖庫還沒有圖：先用上面「上傳一張圖」。")); return; }
  grid.replaceChildren(...recs.map((r) => {
    const b = el("button", { class: "ck-pick", type: "button", title: r.prompt || r.filename || "" },
      el("img", { src: `/thumb/${r.id}`, alt: "", loading: "lazy" }));
    b.onclick = async () => {
      await metaSet(it.key, { preview: "gal:" + r.id });
      $("#ckPick").hidden = true;
      render(true);
      toast("伴生圖已換好", "ok");
    };
    return b;
  }));
}
