// LoRA：已安裝清單頁、挑選視窗（加到生成）、觸發詞與預設強度編輯、移到待刪除
import { $, el, api, toast, openModal, closeModal, debounce, store, pickFile, makeDrop, tipFor, peekFor, siteUrl, webUrl, siteAnchor } from "./util.js";
import { app } from "./state.js";
import { setIc } from "./deck.js";

let list = [], pickCb = null, pickFam = null, pickAll = false, shown = 0, pickShown = 0, pickOpts = {};
let byFile = new Map();
const pickSel = new Set();   // 多選時勾了哪些（l.name）
// 卡片／列表兩種排法（2026-11-17 網友：「或者是列表化选择」）：LoRA 庫和挑選視窗各記各的
const view = { page: store.get("lora_view", "grid"), pick: store.get("lora_pick_view", "grid") };
const PAGE = 60;
// 排序（2026-12-08 網友：「本地 lora 排序沒有按新下載排序」）：fav＝收藏優先再照名稱（原本的）、new＝最新下載（檔案放進來的時間，後端 added）、name＝名稱
let sortBy = ["fav", "new", "name"].includes(store.get("lora_sort", "fav")) ? store.get("lora_sort", "fav") : "fav";
const byName = (a, b) => (a.title || a.name).localeCompare(b.title || b.name);
export function sortLoras(arr, how = sortBy) {
  const out = arr.slice();
  if (how === "new") return out.sort((a, b) => (b.added || 0) - (a.added || 0) || byName(a, b));
  if (how === "name") return out.sort(byName);
  return out.sort((a, b) => (b.fav ? 1 : 0) - (a.fav ? 1 : 0) || byName(a, b));
}
function setSort(how) {
  sortBy = how;
  store.set("lora_sort", how);
  for (const id of ["#loraSort", "#lpSort"]) $(id).value = how;
  list = sortLoras(list);
}
const KIND_ZH = { style: "畫風", character: "角色", clothing: "服裝", concept: "概念", pose: "姿勢", detail: "細節", lighting: "光影", other: "其他" };
const KINDS = Object.entries(KIND_ZH);

// ---------------------------------------------------------------- 分類名稱歸一（2026-11-30）
// 使用者輸入「畫風／画风／style」「服裝／服装／clothing」都要落回內建分類的 id，不能多一個同名的自訂分類；
// 輸入「未分類／未分类／默認／默认／全部分類／全部分类」＝自動分類（存空字串），不要變成自訂分類。
const CAT_ALIAS = {
  style: ["畫風", "画风", "風格", "风格", "藝術風格", "艺术风格", "style", "artstyle", "art style"],
  character: ["角色", "人物", "人設", "人设", "character", "chara"],
  clothing: ["服裝", "服装", "服飾", "服饰", "衣服", "衣著", "衣着", "clothing", "outfit", "costume"],
  concept: ["概念", "主題", "主题", "概念設計", "概念设计", "concept", "subject"],
  pose: ["姿勢", "姿势", "動作", "动作", "體態", "体态", "pose", "action"],
  detail: ["細節", "细节", "材質", "材质", "質感", "质感", "detail", "texture"],
  lighting: ["光影", "燈光", "灯光", "光線", "光线", "lighting", "light"],
  other: ["其他", "其它", "other"],
};
const CAT_AUTO = ["", "自動", "自动", "未分類", "未分类", "尚未分類", "尚未分类", "默認", "默认", "預設", "预设", "全部分類", "全部分类", "全部", "auto", "none", "uncategorized"];
/** 比對用的鍵：去掉前後空白、中間連續空白收一個、英文轉小寫 */
const catKey = (s) => String(s ?? "").trim().replace(/\s+/g, " ").toLowerCase();
const CAT_LOOKUP = new Map();
for (const [id, names] of Object.entries(CAT_ALIAS)) for (const n of names) CAT_LOOKUP.set(catKey(n), id);
const CAT_AUTO_SET = new Set(CAT_AUTO.map(catKey));
/** 使用者輸入／舊資料的分類 → 內建 id、"未分類"（空字串）或自訂分類名稱 */
export function normalizeCategory(raw) {
  const key = catKey(raw);
  if (!key || CAT_AUTO_SET.has(key)) return "";
  return CAT_LOOKUP.get(key) || String(raw).trim().replace(/\s+/g, " ");
}
/** 分類清單去重用：內建分類回 id，自訂分類回「歸一後的鍵」 */
const catDedupeKey = (c) => KIND_ZH[c] ? `k:${c}` : `c:${catKey(c)}`;

/** 標籤歸一：去空白、去重（忽略大小寫），最多 60 個 */
function cleanTags(raw) {
  const out = [], seen = new Set();
  for (const s of raw) {
    const t = String(s ?? "").trim().replace(/\s+/g, " ");
    if (!t || t.length > 40) continue;
    const k = t.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(t);
    if (out.length >= 60) break;
  }
  return out;
}

export function init() {
  $("#loraQ").oninput = debounce(() => renderPage(true), 150);
  for (const id of ["#loraFamily", "#loraCategory", "#loraTag", "#loraFav"]) $(id).onchange = () => renderPage(true);
  $("#loraMore").onclick = () => renderPage(false);
  $("#loraLearn").onclick = () => $("#assistBtn").click();
  $("#lpQ").oninput = debounce(() => { pickShown = 0; renderPicker(); }, 150);
  $("#loraRefresh").onclick = async () => { await app.refreshState(); toast("已重新整理", "ok"); };
  for (const id of ["#loraSort", "#lpSort"]) {
    $(id).value = sortBy;
    $(id).onchange = (e) => { setSort(e.target.value); renderPage(true); if ($("#loraPicker")?.hidden === false) { pickShown = 0; renderPicker(); } };
  }
  $("#loraView").onclick = () => { view.page = view.page === "list" ? "grid" : "list"; store.set("lora_view", view.page); renderPage(true); };
  $("#loraTidyNames").onclick = () => tidyTitleNames();
  $("#lpAdd").onclick = () => {
    const trig = !pickOpts.noTrig && $("#lpTrig").checked, cb = pickCb;
    const chosen = list.filter((x) => pickSel.has(x.name));
    closeModal("#loraPicker");
    for (const l of chosen) cb(l, trig);
  };
  $("#lpView").onclick = () => { view.pick = view.pick === "list" ? "grid" : "list"; store.set("lora_pick_view", view.pick); pickShown = 0; renderPicker(); };
  initPreviewDialog();
  initEditors();
  initViewer();
  initBind();
}

// 切換鈕寫「現在按下去會變成什麼」
function syncViewBtn(btn, mode, box) {
  btn.textContent = mode === "list" ? "▦ 卡片" : "☰ 列表";
  btn.title = mode === "list" ? "改回大卡片（看得到大預覽圖）" : "改成一行一個的列表（一次看比較多）";
  box.classList.toggle("as-list", mode === "list");
}

export function onState(st) {
  list = sortLoras(st.models?.loras || []);
  siblings = siblingCount();          // 先算好「同連結有幾個檔案」，卡片才會知道要不要補版本小標
  const previous = byFile;
  byFile = new Map(list.map(l => [l.name, l]));
  for (const l of list) {
    if (!coverAsked.has(l.name)) continue;
    const old = previous.get(l.name);
    if (l.preview && !l.preview_custom && old?.brokenPreview === l.preview) l.brokenPreview = l.preview;
    if (!coverAsked.get(l.name)) {
      if (l.preview && !l.brokenPreview) coverAsked.delete(l.name);
      else l.coverFailed = true;
    }
  }
  for (const name of coverAsked.keys()) if (!byFile.has(name)) coverAsked.delete(name);
  if (app.page === "loras") { fillFilters(); renderPage(true); }
  if ($("#loraPicker")?.hidden === false) { pickShown = 0; renderPicker(); }
}

export function showPage() { fillFilters(); renderPage(true); }

const title = (l) => l.title || l.name.replace(/\.safetensors$/, "");

/** 同一個 C 站連結（同一個 modelId）在本地有幾個檔案
 *  只有 >1 的時候才會「全都同名、分不出誰是誰」，版本小標和整理名稱都只針對這種情況做，
 *  單一版本的模型不補版本、不動名字（不然整排卡片會多一堆沒用的版本字）。 */
function siblingCount() {
  const n = new Map();
  for (const l of list) {
    const id = l.source?.modelId ?? l.modelId;
    if (id) n.set(String(id), (n.get(String(id)) || 0) + 1);
  }
  return n;
}
let siblings = new Map();
/** 這個 LoRA 有沒有「同連結的兄弟檔」（有才需要版本小標） */
const hasSiblings = (l) => {
  const id = l.source?.modelId ?? l.modelId;
  return !!id && (siblings.get(String(id)) || 0) > 1;
};

function versionBadge(l) {
  const v = String(l.version || "").trim();
  if (!v) return null;
  if (!hasSiblings(l)) return null;          // 只有這一個版本：不需要小標
  const t = String(l.title || "");
  if (t && t.toLowerCase().includes(v.toLowerCase())) return null;
  return el("span", { class: "badge ver", title: `同一個 C 站連結裡有 ${siblings.get(String(l.source?.modelId ?? l.modelId))} 個檔案，這是「${v}」那一版` }, v);
}

/** 卡匣上要顯示的名字：有自訂名稱用名稱，檔名不一樣才另外列出來（固定舞台 A 案：長名字換行、不切掉） */
export function loraNames(t, file) {
  const bare = String(file || "").replace(/\.safetensors$/, "");
  const name = t || bare;
  return { name, file: name === bare ? null : file };
}
/** 多選挑選視窗的加入鍵 */
export function pickAddLabel(n) { return `加入 ${n} 個`; }
const famName = (l) => app.state?.models?.family_names?.[l.family] || "";
// 卡片的底模小標和「模型」篩選：照站上判斷的家族分組，名稱用 Civitai 的寫法（2026-10-28 使用者：同一個底模出現「Anima」「Anima（動漫）」、「MOSS」「MOSS Image」兩個選項）
const FAM_LABEL = { anima: "Anima", moss: "MOSS Image", qwen21: "Qwen 2.1", sdxl: "SDXL", sd15: "SD1.5", flux: "Flux", sd3: "SD3", mmimage: "MiniMax H3 Image" };
const tagsOf = (l) => Array.isArray(l.tags) ? l.tags.filter((x) => typeof x === "string" && x.trim()) : [];
const categoryOf = (l) => {
  // 手動分類先歸一：舊資料裡的「畫風／服裝／未分類」要回到內建分類或自動分類，不能留在自訂分類裡
  const manual = l.category ? normalizeCategory(l.category) : "";
  if (manual) return manual;
  if (KIND_ZH[l.agent?.kind] && l.agent?.kind !== "other") return l.agent.kind;
  const words = (tagsOf(l).join(" ") + " " + title(l) + " " + (l.agent?.desc_zh || l.agent?.desc || "")).toLowerCase();
  const clues = [
    ["character", /character|人物|角色|chara|cosplay/],
    ["clothing", /clothing|outfit|costume|fashion|服裝|服饰|衣服/],
    ["pose", /pose|姿勢|姿势|動作|动作/],
    ["lighting", /lighting|light effect|光影|燈光|灯光/],
    ["style", /style|artstyle|畫風|画风|aesthetic|anime style/],
    ["detail", /detail|texture|細節|细节|材質|材质/],
    ["concept", /concept|subject|object|背景|場景|场景/],
  ];
  return clues.find(([, re]) => re.test(words))?.[0] || l.agent?.kind || "";
};
const categoryLabel = (c) => KIND_ZH[c] || c || "未分類";
const modelLabel = (l) => FAM_LABEL[l.family] || l.base_model || "其他";
const match = (l, q) => !q || (title(l) + " " + modelLabel(l) + " " + l.name + " " + (l.triggers || []).join(" ") + " " + tagsOf(l).join(" ") + " " + categoryLabel(categoryOf(l)) + " " + (l.note || "") + " " + (l.user_note || "") + " " + (l.agent?.desc_zh || "") + " " + (l.agent?.desc || "")).toLowerCase().includes(q.toLowerCase());
// 生圖助手對這個 LoRA 的認識（agent.rs 的 parse_lora_desc 寫進 lora_meta.agent）
// 說明最多 3 行（CLAMP），滑過或 Tab 聚焦看完整的；「改用途」用多行彈窗寫，不再用 prompt()
function agentDesc(l) {
  const a = l.agent;
  if (!a?.desc) return null;
  const src = a.src === "user" ? "你寫的" : a.src === "probe" ? "助手試畫比較後寫的" : "助手讀線索寫的";
  const full = String(a.desc_zh || a.desc);
  return tipLine(el("div", { class: "agent-desc" },
    el("span", { class: "ag-kind" + (a.sure === false ? " unsure" : "") }, "助手：" + (KIND_ZH[a.kind] || a.kind || "其他") + (a.sure === false ? "？" : "")),
    el("span", { class: "clamp-desc pre" }, full), el("span", { class: "muted sm" }, `（${src}）`)), full);
}
// 預覽圖的順序：自己下載／抓過存的 → 模型旁邊的同名圖 → 程式附的封面縮圖（cover_file，2026-11-08：不用連網）
// 換過的預覽圖檔名不變（custom_<雜湊>.jpg），用 preview_t 讓瀏覽器重抓
const previewUrl = (l) => l.preview ? `/lora_preview/${encodeURIComponent(l.preview)}` + (l.preview_t ? `?v=${Math.round(l.preview_t)}` : "")
  : l.local_preview ? `/api/loras/local-preview?name=${encodeURIComponent(l.name)}`
  : l.cover_file ? `/api/loras/bundled-cover/${encodeURIComponent(l.cover_file)}` : "";
// 模糊成人預覽圖：LoRA 標成人的，或封面那張圖 C 站的尺度等級大於 1（同下載中心的 cover_nsfw）
const blurOf = (l) => !!app.state?.settings?.blur_nsfw && (!!l.nsfw || (l.preview_nsfw ?? l.cover_nsfw ?? 1) > 1);

// 保留原本的短片，不用假 .jpg 或把整頁影片一起播放。大圖視窗另提供播放控制。
export function previewVideo(url, attrs={}, controls=false) {
  const v = el("video", {
    class:"ph-img", muted:true, loop:true, playsinline:true, preload:"metadata", loading:"lazy",
    controls, ...attrs, src:url
  });
  v.muted = true;
  if (!controls) {
    v.onmouseenter = () => v.play().catch(()=>{});
    v.onmouseleave = () => v.pause();
  }
  return v;
}

function isVideo(l) {
  return l.preview ? /\.(mp4|webm)$/i.test(l.preview) : !!(l.local_preview && l.local_video);
}

// 助手的清單也可能比下載完成的廣播早一步開啟。
export function miniPreview(l) {
  const item = byFile.get(l.name) || l;
  const url = previewUrl(item);
  const box = el("div",{class:"ph", "data-lora":item.name});
  if (url) fillPh(box, item);
  return box;
}

// 生成頁 LoRA 卡匣：滑過名稱，旁邊浮出預覽圖（2026-12-02 Discord 使用者要的，比較好認 LoRA）
let tip = null;
// 卡匣重畫時滑鼠還停在舊的那顆上，收不到 mouseleave：重畫前先收掉
export function hideHoverPreview() { tip?.remove(); tip = null; }
/**
 * 生成頁 LoRA 卡匣的懸浮預覽（2026-12-08 第二版）
 * 使用者回報「模型頁的懸浮圖很好、LoRA 還是太小」：尺寸跟模型頁的 peekFor 對齊（最寬 1100／84vw、最高 82vh），
 * 而且點一下就開大圖（跟 LoRA 頁卡片一樣）。
 */
export function hoverPreview(target, l) {
  const hide = hideHoverPreview;
  target.title = l ? title(l) : "";
  target.addEventListener("mouseleave", hide);
  target.addEventListener("mouseenter", () => {
    const url = l && previewUrl(l);
    hide();
    if (!url) return;
    const video = isVideo(l);
    const img = video ? previewVideo(url) : el("img", { src: url, alt: "" });
    const box = el("div", { class: "lora-tip big" }, img);
    document.body.append((tip = box));
    img.onerror = () => box.remove();
    if (video) img.play().catch(() => {});
    // LoRA 的封面只有 450～640px：跟 peekFor（模型頁）一樣把太小的圖放大到下限，兩邊看起來一致
    const bump = () => {
      const w = img.videoWidth || img.naturalWidth, h = img.videoHeight || img.naturalHeight;
      if (!w || !h) return;
      const targetW = Math.min(1000, Math.round(innerWidth * 0.8));
      if (w >= targetW) return;
      const k = Math.min(targetW / w, (innerHeight * 0.82) / h);
      if (k > 1) img.style.width = `${Math.round(w * k)}px`;
    };
    // 放在滑鼠右側（放不下就翻左邊），垂直置中；用實際量到的大小算，圖還沒載好就先給個估計值
    const put = () => {
      const w = box.offsetWidth || Math.min(1100, innerWidth * 0.84);
      const h = box.offsetHeight || Math.min(innerHeight * 0.82, 800);
      const r = target.getBoundingClientRect();
      const left = r.right + 14 + w <= innerWidth - 8 ? r.right + 14 : Math.max(8, r.left - w - 14);
      const top = Math.max(8, Math.min(r.top, innerHeight - h - 8));
      box.style.left = `${left}px`;
      box.style.top = `${top}px`;
    };
    const fit = () => { bump(); put(); };
    if (video ? img.readyState >= 1 : img.complete) fit();
    else {
      put();
      img.addEventListener(video ? "loadedmetadata" : "load", fit, { once: true });
    }
  });
}

// 卡片上方的圖：有圖用 <img>（載不出來換成寫著名字的替代卡）；還在抓封面的先寫名字＋「正在抓封面…」（2026-11-07：預載的 LoRA 整片黑不好找）
function ph(l, attrs = {}) {
  const box = el("div", { class: "ph", "data-lora": l.name, ...attrs });
  fillPh(box, l);
  return box;
}
function fillPh(box, l) {
  const url = previewUrl(l);
  const empty = waiting => {
    box.classList.toggle("has-clip",false);
    box.replaceChildren(
      el("div", { class: "ph-name" }, title(l)),
      el("div", { class: "ph-note" }, waiting ? "正在抓封面…" : "沒有預覽圖"));
    if (!waiting && box.dataset?.repair && !l.preview_custom && canRepair(l)) {
      box.append(el("button", {class:"btn sm", type:"button", onclick:()=>retryCover(l)}, "補抓預覽"));
    }
  };
  box.classList.toggle("blur", blurOf(l));
  box.classList.toggle("has-clip", !!url && isVideo(l));
  if (!url || (l.preview && l.brokenPreview===l.preview)) {
    return empty(!!coverAsked.get(l.name) || (l.cover && !l.coverFailed && !coverAsked.has(l.name)));
  }
  const media = isVideo(l) ? previewVideo(url, {title:"滑過靜音播放"}, box.id==="lpvPh")
    : el("img", { class:"ph-img", src:url, loading:"lazy", alt:"" });
  media.onerror = () => {
    if (box.firstElementChild !== media || previewUrl(l)!==url) return;
    // 舊版有時把 200 的錯誤頁存成 .jpg。只為同一個壞檔補一次，不能覆蓋自訂圖。
    if (l.preview && !l.preview_custom && canRepair(l)) {
      l.brokenPreview = l.preview;
      if (!coverAsked.has(l.name)) requestCovers([l.name], {broken:l.preview});
      empty(!!coverAsked.get(l.name));
      if (prevLora?.name===l.name) updateRetry(l);
    } else empty(false);
  };
  box.replaceChildren(media);
}
function canRepair(l) {
  return !!(l.cover || l.versionId || (l.source==="modelscope" && l.modelId));
}
// 沒預覽圖、抓得到封面的（/api/state 的 cover）：後端在背景抓，抓完廣播 lora_cover（main.js 轉給 onCover）
// 排隊中存本次請求的識別物件，已完成存 null。先前的逾時計時器不能把新一次補抓標成失敗。
const coverAsked = new Map();
const COVER_WAIT = 120000;
function askCovers(items) {
  const names = items.filter(l => l.cover && !l.preview && !l.preview_custom && !coverAsked.has(l.name)).map(l=>l.name);
  if (names.length) requestCovers(names);
}
function requestCovers(names, extra={}) {
  const ticket = {};
  for (const name of names) coverAsked.set(name,ticket);
  const fail = () => {
    for (const name of names) {
      if (coverAsked.get(name)===ticket) onCover({name,failed:true});
    }
  };
  api("/api/loras/covers", {json:{names,...extra}}).then(r=>{
    if (r?.queued===0) {
      fail();
      if (extra.retry) toast("目前沒有可排入的預覽，請重新整理清單。");
    }
  }).catch(fail);
  setTimeout(fail, COVER_WAIT);
}
export function onCover(m) {
  coverAsked.set(m.name,null);
  for (const l of [byFile.get(m.name), app.state?.models?.loras?.find(x=>x.name===m.name), prevLora]) {
    if (!l || l.name!==m.name || l.preview_custom) continue;
    if (m.failed) l.coverFailed = true;
    else {
      Object.assign(l, {preview:m.preview, preview_nsfw:m.nsfw});
      delete l.coverFailed;
      delete l.brokenPreview;
    }
  }
  const l = byFile.get(m.name);
  if (l) for (const box of document.querySelectorAll(".ph[data-lora]")) if (box.dataset.lora===m.name) fillPh(box,l);
  if (prevLora?.name===m.name) updateRetry(prevLora);
}

function fillFilters() {
  const fill = (id, options) => {
    const box = $(id), old = box.value;
    box.replaceChildren(...options.map(([value, label]) => el("option", { value }, label)));
    box.value = [...box.options].some((o) => o.value === old) ? old : "";
  };
  const families = [...new Set(list.map(modelLabel))].sort((a, b) => (a === "其他") - (b === "其他") || a.localeCompare(b));
  // 自訂分類：歸一後再去重（同名只留一個，大小寫／空白不同的算同一個；舊資料的「畫風」「未分類」也不會多出重複項）
  const customCats = new Map();
  for (const l of list) {
    const c = categoryOf(l);
    if (!c || KIND_ZH[c]) continue;
    const k = catDedupeKey(c);
    if (!customCats.has(k)) customCats.set(k, c);
  }
  const categories = [...customCats.values()].sort((a, b) => a.localeCompare(b));
  const counts = new Map();
  for (const l of list) for (const tag of tagsOf(l)) counts.set(tag, (counts.get(tag) || 0) + 1);
  const tags = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  fill("#loraFamily", [["", "全部模型"], ...families.map((f) => [f, f])]);
  fill("#loraCategory", [["", "全部分類"], ["_none", "未分類"], ...KINDS.map(([id, label]) => [id, label]), ...categories.map((c) => [c, c])]);
  fill("#loraTag", [["", "常用標籤"], ...tags.slice(0, 100).map(([tag, n]) => [tag, `${tag} (${n})`])]);
}

function filtered() {
  const q = $("#loraQ").value.trim(), fam = $("#loraFamily").value, category = $("#loraCategory").value, tag = $("#loraTag").value;
  return list.filter((l) => match(l, q) && (!fam || modelLabel(l) === fam) && (!category || (category === "_none" ? !categoryOf(l) : categoryOf(l) === category)) && (!tag || tagsOf(l).includes(tag)) && (!$("#loraFav").checked || l.fav));
}

function loraListIssue() {
  if (!app.state) return "正在讀取 LoRA 清單…";
  if (app.state.online === false) return "ComfyUI 還沒連上，LoRA 清單要等 ComfyUI 開好才讀得到。右上角燈號變綠後，請按「重新整理清單」。";
  const error = app.state.models?.error;
  return error ? `讀 LoRA 清單失敗：${error}。請按「重新整理清單」再試一次。` : "";
}

function renderPage(reset = true) {
  const items = filtered(), g = $("#loraGrid");
  if (reset) { shown = 0; g.replaceChildren(); }
  syncViewBtn($("#loraView"), view.page, g);
  const end = Math.min(items.length, shown + PAGE);
  for (const l of items.slice(shown, end)) g.append(view.page === "list" ? row(l) : card(l));
  askCovers(items.slice(shown, end));
  shown = end;
  $("#loraMore").hidden = shown >= items.length;
  $("#loraTotal").textContent = `${items.length} / ${list.length} 個`;
  if (!list.length) g.append(el("div", { class: "empty-span muted pad" }, loraListIssue() || "還沒有 LoRA。到「Civitai」分頁搜尋下載。"));
  else if (!items.length) g.append(el("div", { class: "empty-span muted pad" }, "沒有符合條件的 LoRA。"));
}

// 預覽圖可以直接拖一張圖上去換掉
function dropPh(l, attrs) {
  const box = ph(l, { "data-repair":"1", title: "把圖拖到這裡就能換成這個 LoRA 的預覽圖", ...attrs });
  makeDrop(box, (f) => setPreview(l, f, isAdult(l)));
  return box;
}
const isAdult = (l) => !!l.nsfw || (l.preview_nsfw ?? l.cover_nsfw ?? 1) > 1;

// ---------------------------------------------------------------- 卡片文字的上限與提示（2026-11-30）
// 標題 2 行、說明 3 行（行數在 util.js 的 CLAMP）；滑過或 Tab 聚焦時用浮層顯示完整內容，
// 不用原生 title（會被卡片的 overflow:hidden 裁掉、也只有一行）。
function tipLine(node, text) {
  const t = String(text ?? "");
  return tipFor(node, () => t);
}
function clampLine(text, cls, extra = {}) {
  return tipLine(el("div", { class: cls, ...extra }, text), text);
}
/** 站上網址：使用者綁定的優先，其次是下載時記下來的（兩者都是「這個 LoRA 在站上的頁面」） */
const srcUrl = (l) => l.source?.url || l.url || "";
const srcName = (l) => ({ civitai: "Civitai", modelscope: "ModelScope", hf: "Hugging Face" })[l.source?.site] || "Civitai";

/** 標題：文字套 2 行上限（滑過看全名），後面的底模／分類小標籤照舊排在後面 */
function titleSpan(l) {
  return tipLine(el("span", { class: "clamp-title" }, (l.fav ? "★ " : "") + title(l)), title(l));
}

// 列表模式的一行：小縮圖（滑過放大）＋名稱、觸發詞＋強度＋按鈕
function row(l) {
  const add = () => import("./gen.js").then((g) => { g.addLora(l, true); app.showPage("gen"); toast(`已加入「${title(l)}」`, "ok"); });
  const u = srcUrl(l);
  const t = el("div", { class: "t" }, titleSpan(l), modelLabel(l) ? el("span", { class: "badge fam" }, modelLabel(l)) : null,
    el("span", { class: "badge" + (!l.category ? " auto" : ""), title: l.category ? "手動分類" : "自動分類" }, categoryLabel(categoryOf(l))));
  return el("div", { class: "card lrow" },
    cardPh(l),
    el("div", { class: "bd" },
      t,
      tipLine(el("div", { class: "st" }, l.name), l.name),
      l.triggers?.length ? tipLine(el("div", { class: "trig" }, "觸發詞：" + l.triggers.join(", ")), l.triggers.join(", ")) : null,
      l.user_note ? noteLine(l.user_note) : null),
    el("div", { class: "ft" },
      el("span", { class: "sub" }, "強度"),
      el("input", { type: "number", step: "any", inputmode: "decimal", value: l.strength ?? 0.8, style: "width:62px", "aria-label": "預設強度", title: "預設強度：沒有上下限（有些 LoRA 要 -10～10）", onchange: (e) => setStrength(l, e.target.value) }),
      el("button", { class: "btn sm primary", onclick: add }, "加到生成"),
      el("button", { class: "btn sm", onclick: () => openPreview(l) }, "換預覽圖"),
      el("button", { class: "btn sm", onclick: () => editTriggers(l) }, "改觸發詞"),
      iconBtn("pencil", "改顯示名稱", "改名（清空回到檔名）", () => editTitle(l)),
      iconBtn("folder", `分類：${categoryLabel(categoryOf(l))}`, "換分類或新增分類", () => editCategory(l)),
      iconBtn("tags", "編輯標籤", "標籤", () => editTags(l)),
      iconBtn("tip", "改用途（助手挑 LoRA 看的一句話）", "改用途", () => editAgentDesc(l)),
      iconBtn("memo", l.user_note ? "看／改我的備註" : "加我的備註（只給自己看）", "我的備註", () => editUserNote(l)),
      iconBtn("external", u ? `已綁定：${webUrl(u)}` : "綁定站上網址（Civitai）", u ? "已綁定站上網址" : "綁定站上網址", () => openBind(l)),
      el("button", { class: "icon", title: "收藏", "aria-label": "收藏", onclick: () => setMeta(l, { fav: !l.fav }, true) }, l.fav ? "★" : "☆"),
      u ? siteAnchor(u, `在 ${srcName(l)} 開啟`) : null));
}

/** 小圖示按鈕（列表模式空間有限）：title＋aria-label 都有，鍵盤也按得到。
 *  圖示用 ICONS 裡的線條圖（setIc），不用 emoji —— emoji 在按鈕裡大小、基線都不一致。 */
const iconBtn = (icon, label, title, onclick) => {
  const b = el("button", { class: "icon", type: "button", "aria-label": label, title, onclick });
  setIc(b, icon);
  return b;
};

/** 卡片上方的圖：滑過看大圖、點一下開大圖查看器（拖一張圖上去換預覽圖照舊） */
function cardPh(l, opts = {}) {
  const box = dropPh(l, {
    title: false, tabindex: "0", role: "button",
    "aria-label": `看「${title(l)}」的預覽圖大圖（也可以把圖拖進來換預覽圖）`,
    onkeydown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openImgView(l); } },
  });
  box.addEventListener("click", () => openImgView(l));
  if (opts.peek !== false) peekFor(box, () => isVideo(l) ? "" : previewUrl(l), { blur: () => blurOf(l) });
  return box;
}

/** 我的備註那一行：前面放「便條」線條圖示（跟生成頁的備註按鈕同一個圖） */
function noteLine(text, cls = "lora-user-note") {
  const node = tipLine(el("div", { class: cls }, String(text)), String(text));
  setIc(node, "memo");
  return node;
}

function card(l) {
  const u = srcUrl(l);
  const cat = categoryLabel(categoryOf(l));
  const desc = l.note || "";
  return el("div", { class: "card" },
    cardPh(l),
    el("div", { class: "bd" },
      el("div", { class: "t" }, titleSpan(l),
        modelLabel(l) ? el("span", { class: "badge fam" }, modelLabel(l)) : null,
        versionBadge(l),
        l.source ? el("span", { class: "badge lora-src", title: `已綁定 ${srcName(l)} 模型頁` }, srcName(l)) : null),
      tipLine(el("div", { class: "st" }, l.name), l.name),
      el("div", { class: "lora-card-meta" },
        el("span", { class: "badge" + (!l.category ? " auto" : ""), title: l.category ? "手動分類" : "依助手認識結果、標籤與名稱自動分類" }, cat),
        ...tagsOf(l).slice(0, 8).map((tag) => el("button", { class: "chip", type: "button", title: `只看標籤：${tag}`, onclick: () => { const box = $("#loraTag"); if (![...box.options].some((o) => o.value === tag)) box.append(el("option", { value: tag }, tag)); box.value = tag; renderPage(true); } }, tag))),
      l.triggers?.length ? clampLine("觸發詞：" + l.triggers.join(", "), "trig clamp-desc pre") : el("div", { class: "st" }, "沒有觸發詞"),
      desc ? clampLine(desc, "st clamp-desc pre") : null,
      l.user_note ? noteLine(l.user_note, "lora-user-note clamp-desc pre") : null,
      agentDesc(l),
      el("div", { class: "ft" },
        el("span", { class: "sub" }, "預設強度"),
        el("input", { type: "number", step: "any", inputmode: "decimal", value: l.strength ?? 0.8, style: "width:70px", "aria-label": "預設強度", title: "預設強度：沒有上下限（有些 LoRA 要 -10～10）", onchange: (e) => setStrength(l, e.target.value) })),
      el("div", { class: "ft" },
        el("button", { class: "btn sm primary", onclick: () => { import("./gen.js").then((g) => { g.addLora(l, true); app.showPage("gen"); toast(`已加入「${title(l)}」`, "ok"); }); } }, "加到生成"),
        el("button", { class: "btn sm", onclick: () => editTriggers(l) }, "改觸發詞"),
        el("button", { class: "btn sm", title: "改顯示名稱：同一個 C 站連結下載好幾個檔案（不同衣服、不同版本）時，名稱都一樣看不出差別；這裡可以自己取，清空就回到檔名", onclick: () => editTitle(l) }, "改名"),
        el("button", { class: "btn sm", title: "選一張圖、貼上或拖進來，當這個 LoRA 的預覽圖", onclick: () => openPreview(l) }, "換預覽圖"),
        el("button", { class: "btn sm", title: "選分類或新增分類", onclick: () => editCategory(l) }, "分類"),
        el("button", { class: "btn sm", title: "編輯標籤（可用標籤池快速加回來）", onclick: () => editTags(l) }, "標籤"),
        el("button", { class: "btn sm", title: "生圖助手靠這句話決定什麼時候掛這個 LoRA", onclick: () => editAgentDesc(l) }, "改用途"),
        el("button", { class: "btn sm", title: "我的備註：只給自己看，不會給助手挑 LoRA，也不會進提示詞", onclick: () => editUserNote(l) }, l.user_note ? "備註 ✎" : "加備註"),
        el("button", { class: "btn sm", title: u ? `已綁定：${webUrl(u)}\n可以換網址或解除綁定` : "貼上 Civitai 模型頁網址，抓標題、標籤、觸發詞、封面（先預覽再套用）", onclick: () => openBind(l) }, u ? "已綁定" : "綁定網址"),
        el("button", { class: "icon", title: "收藏", "aria-label": "收藏", onclick: () => setMeta(l, { fav: !l.fav }, true) }, l.fav ? "★" : "☆"),
        u ? siteAnchor(u, `在 ${srcName(l)} 開啟`) : null,
        el("button", { class: "btn sm danger", title: "把這個 LoRA 檔搬到「待刪除」資料夾（不是真的刪，搬回去就能再用）", onclick: () => remove(l) }, "移到待刪除"))));
}

// 移到待刪除：檔案和預覽圖搬到 <資料>\待刪除\LoRA\，觸發詞等備註留著（搬回 LoRA 資料夾就回來）
async function remove(l) {
  if (!confirm(`把「${title(l)}」移到待刪除？\n\n檔案不會真的刪掉，會搬到生圖站資料夾的「待刪除\\LoRA」裡；想再用就搬回 LoRA 資料夾。\n生成頁、預設組裡用到它的地方會找不到這個 LoRA。`)) return;
  try {
    const r = await api("/api/loras/delete", { json: { name: l.name } });
    toast(`已移到待刪除：${r.moved_to}`, "ok");
    await app.refreshState();
    fillFilters(); renderPage(true);
  } catch (e) { toast(e.message, "err"); }
}

/** 預設強度：只收真的數字。空白／亂打就還原，不要把 0 或 NaN 寫進 lora_meta
 *  （2026-12-06：不再限制 -2～3，滑桿類 LoRA 要 -10～10 才正常） */
function setStrength(l, raw) {
  const txt = String(raw ?? "").trim();
  const n = txt === "" ? NaN : +txt;
  if (!Number.isFinite(n)) { renderPage(true); return; }
  setMeta(l, { strength: n });
}

async function setMeta(l, patch, rerender) {
  Object.assign(l, await api("/api/loras/meta", { json: { name: l.name, ...patch } }));
  if (rerender) { await app.refreshState(); fillFilters(); renderPage(true); }
}

// ---------------------------------------------------------------- 彈窗共用（2026-11-30）
// 這個視窗怎麼關都走同一條路：關掉、把焦點還回去（鍵盤使用者不會迷路）；有沒存的修改先問一聲。
let modalReturn = null;   // 開彈窗前游標在哪（焦點還回去用）
function closeAndRestore(sel) {
  closeModal(sel);
  const back = modalReturn;
  modalReturn = null;
  setTimeout(() => { if (back && typeof back.focus === "function" && back.isConnected !== false) back.focus(); }, 0);
}
function wireModal(sel, o = {}) {
  const modal = $(sel);
  if (!modal) return () => {};
  const close = () => {
    if (o.dirty?.() && !confirm(o.ask || "還沒有儲存，要放棄剛剛的修改嗎？")) return;
    o.onClose?.();
    closeAndRestore(sel);
  };
  // capture：比 util.js 那個「[data-close] 直接關」的全域監聽先跑，才能攔下來問
  modal.addEventListener("click", (e) => {
    const closer = e.target.closest?.("[data-close]");
    if (!closer && !e.target.classList?.contains("modal")) return;
    e.preventDefault();
    e.stopPropagation();
    close();
  }, true);
  modal.oncancel = close;
  return close;
}

// ---------------------------------------------------------------- 主程式版本探測（2026-11-30）
// 「綁定站上網址」和「我的備註」需要新版主程式：前者是新路由 /api/loras/bind，後者是 /api/loras/meta
// 白名單多了 user_note。只把網頁覆蓋到舊版 anima-server.exe／anima-app.exe 上時，要講清楚，
// 不要讓使用者以為備註存好了（舊版會默默忽略未知欄位，重畫之後就不見了）。
let backendCaps = null;
async function backendCapsOf() {
  if (backendCaps) return backendCaps;
  let ok = false;
  try {
    // 空 body 一定被擋：新主程式回 400「LoRA 名稱不對」，路由不存在才是 404
    await api("/api/loras/bind", { json: {}, timeout: 8000 });
    ok = true;
  } catch (e) {
    ok = e.status === 400 || /LoRA 名稱不對|缺少 name/.test(e.message || "");
  }
  backendCaps = { bind: ok, userNote: ok };
  return backendCaps;
}
async function needBackend(what) {
  if ((await backendCapsOf())[what]) return true;
  const tip = what === "bind"
    ? "「綁定站上網址」要新的 anima-server.exe（新路由 /api/loras/bind）"
    : "「我的備註」要重新打包的主程式（lora_meta 才會存 user_note）";
  toast(`這台的主程式還是舊版：${tip}。現在只更新了網頁，重新打包後才會生效。`, "err");
  return false;
}

// ---------------------------------------------------------------- 我的備註／改用途／觸發詞：多行編輯彈窗
let teSave = null, teDirty = false;
function openTextEditor(o) {
  modalReturn = document.activeElement;
  teSave = o.onSave;
  teDirty = false;
  $("#lteTitle").textContent = o.title || "編輯";
  $("#lteHint").textContent = o.hint || "";
  const ta = $("#lteText");
  ta.value = o.value || "";
  ta.rows = o.rows || 9;
  $("#lteSave").textContent = o.saveLabel || "儲存";
  openModal("#loraTextEditor");
  setTimeout(() => { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }, 30);
}
function initEditors() {
  $("#lteText").addEventListener("input", () => { teDirty = true; });
  $("#lteSave").onclick = () => {
    const fn = teSave, v = $("#lteText").value;
    teSave = null;
    teDirty = false;
    const back = modalReturn;
    modalReturn = null;
    closeModal("#loraTextEditor");
    setTimeout(() => { if (back && typeof back.focus === "function" && back.isConnected !== false) back.focus(); }, 0);
    fn?.(v);
  };
  wireModal("#loraTextEditor", { dirty: () => teDirty, ask: "這個編輯視窗還沒儲存，要放棄剛剛打的內容嗎？" });
  initCategoryEditor();
  initTagEditor();
}

/** 我的備註：只給自己看（不給助手挑 LoRA、不進提示詞），跟「改用途」是兩件事 */
async function editUserNote(l) {
  if (!(await needBackend("userNote"))) return;
  openTextEditor({
    title: `我的備註：${title(l)}`,
    hint: "只給自己看：記使用經驗、注意事項（例：0.7 以上會糊、配夜景很穩、要配 XX 觸發詞）。這一段不會給生圖助手挑 LoRA，也不會出現在提示詞裡。",
    value: l.user_note || "",
    rows: 10,
    onSave: (v) => setMeta(l, { user_note: v.trim() }, true),
  });
}

/** 改用途：生圖助手挑 LoRA 時看的那一句。自己寫的會蓋掉助手猜的；清空＝讓助手重新認識 */
function editAgentDesc(l) {
  const a = l.agent || {};
  openTextEditor({
    title: `改用途：${title(l)}`,
    hint: "給生圖助手看的用途說明：什麼時候該掛這個 LoRA、會把畫面變成什麼樣子。中文、英文都可以，想寫幾行就寫幾行。\n清空＝讓助手之後重新認識。",
    value: (a.desc_zh || a.desc || "").trim(),
    onSave: (v) => {
      const t = v.trim();
      return setMeta(l, { agent: t ? { ...a, desc: t, desc_zh: t, kind: a.kind || "other", sure: true, src: "user", t: Date.now() / 1000 } : {} }, true);
    },
  });
}

function editTriggers(l) {
  openTextEditor({
    title: `觸發詞：${title(l)}`,
    hint: "用逗號分隔（半形、全形都可以），一行一個也可以。生成時「自動加入觸發詞」會把它們加進提示詞。",
    value: (l.triggers || []).join(", "),
    rows: 6,
    onSave: (v) => setMeta(l, { triggers: cleanTags(v.split(/[,，\n]/)) }, true),
  });
}

/** 改顯示名稱（2026-12-06）：C 站一個連結裡放好幾個檔案（不同衣服、不同底模）時，
 *  下載下來標題全是同一個模型名，卡片看起來一模一樣。這裡改成自己想要的名字。
 *  只改「顯示名稱」欄位，檔名不動（檔名是 ComfyUI 載入用的，改了會抓不到）。清空＝回到檔名。 */
function editTitle(l) {
  const bare = l.name.replace(/\.safetensors$/, "");
  openTextEditor({
    title: `改顯示名稱：${title(l)}`,
    hint: `只改卡片／卡匣上看到的名字，檔案不會動（檔案還是 ${l.name}，ComfyUI 照樣載得到）。\n清空＝回到檔名「${bare}」。\n同一個連結下載了好幾個檔案時，建議寫成「模型名 · 版本或服裝」。`,
    value: l.title || "",
    rows: 3,
    saveLabel: "改名字",
    onSave: async (v) => {
      const t = v.trim();
      await setMeta(l, { title: t }, true);
      toast(t ? `已改名為「${t}」` : `已改回檔名「${bare}」`, "ok");
    },
  });
}

/** 依版本整理名稱（2026-12-06）
 *  只處理「同一個 C 站連結下有兩個以上本地檔案」的情況 —— 那才會全部同名、看不出差別。
 *  條件很保守，避免把你手寫的中文標題改掉：
 *    1. 這個 modelId 在本地有 >1 個檔案
 *    2. 這個檔案有版本名
 *    3. 目前的顯示名稱裡沒有版本名
 *    4. 目前的名稱「等於檔案原名」或「跟兄弟檔撞名」（自己取過獨特名字的不動）
 *  改法是「名稱 · 版本」。 */
function versionedTitle(l, titleMap) {
  const v = String(l.version || "").trim();
  if (!v) return "";
  if (!hasSiblings(l)) return "";
  const t = String(l.title || "").trim();
  const bare = l.name.replace(/\.safetensors$/, "").split(/[\\/]/).pop();
  if (t.toLowerCase().includes(v.toLowerCase())) return "";
  // 沒取過名字、或跟別人撞名：才需要補版本
  const collides = (titleMap.get(t) || 0) > 1;
  if (t && t !== bare && !collides) return "";
  const base = t || bare;
  return `${base} · ${v}`;
}
async function tidyTitleNames() {
  // 同一組（modelId）裡撞名的有幾個
  const titleMap = new Map();
  for (const l of list) {
    const t = String(l.title || "").trim();
    if (t) titleMap.set(t, (titleMap.get(t) || 0) + 1);
  }
  const todo = list.map((l) => [l, versionedTitle(l, titleMap)]).filter(([, t]) => t);
  if (!todo.length) return toast("沒有需要整理的名稱：同連結的檔案都已經有名稱上分得出來的版本了", "ok");
  const groups = new Map();
  for (const [l] of todo) groups.set(l.modelId ?? l.source?.modelId, (groups.get(l.modelId ?? l.source?.modelId) || 0) + 1);
  const sample = todo.slice(0, 8).map(([l, t]) => `・${title(l)} → ${t}`).join("\n");
  if (!confirm(`要把 ${todo.length} 個 LoRA 的顯示名稱補上版本嗎？（${groups.size} 個連結）\n\n${sample}${todo.length > 8 ? "\n…（還有其他）" : ""}\n\n只改顯示名稱，不動檔案；自己取過獨特名字的不會被改；改完還能個別「改名」。`)) return;
  let ok = 0, bad = 0;
  for (const [l, t] of todo) {
    try { Object.assign(l, await api("/api/loras/meta", { json: { name: l.name, title: t } })); ok++; }
    catch { bad++; }
  }
  await app.refreshState();
  fillFilters(); renderPage(true);
  toast(bad ? `已整理 ${ok} 個，${bad} 個失敗` : `已整理 ${ok} 個 LoRA 的名稱`, bad ? "err" : "ok");
}

// ---------------------------------------------------------------- 分類：列出現成的（內建＋自訂）也可以打新的
let catLora = null, catDirty = false;
function catOptions() {
  const custom = new Map();
  for (const l of list) {
    const c = categoryOf(l);
    if (c && !KIND_ZH[c]) custom.set(catDedupeKey(c), c);
  }
  return [...custom.values()].sort((a, b) => a.localeCompare(b));
}
/** resetInput=false 用在打字當下：只重畫格子與高亮，不要把使用者正在打的内容蓋掉 */
function paintCategoryEditor(resetInput = true) {
  const l = catLora;
  if (!l) return;
  const input = $("#lcInput");
  if (resetInput) {
    const manual = l.category ? normalizeCategory(l.category) : "";
    input.value = manual ? categoryLabel(manual) : "";
  }
  const cur = normalizeCategory(input.value);
  $("#lcTitle").textContent = `分類：${title(l)}`;
  const items = [["", "自動分類（未分類）"], ...KINDS, ...catOptions().map((c) => [c, c])];
  $("#lcList").replaceChildren(...items.map(([, label]) => el("option", { value: label })));
  $("#lcGrid").replaceChildren(...items.map(([id, label]) =>
    el("button", {
      class: "chip" + (id === "" ? " auto" : "") + (catDedupeKey(id) === catDedupeKey(cur) ? " on" : ""),
      type: "button", title: id ? `套用「${label}」` : "恢復自動分類",
      onclick: () => { input.value = id ? label : ""; catDirty = true; paintCategoryEditor(false); },
    }, label)));
}
function initCategoryEditor() {
  $("#lcInput").addEventListener("input", () => { catDirty = true; paintCategoryEditor(false); });
  $("#lcSave").onclick = async () => {
    const l = catLora;
    if (!l) return;
    // 歸一：內建分類（含簡繁、英文寫法）存 id；「未分類／默認／全部分類」存空字串；其他存成自訂分類
    const cat = normalizeCategory($("#lcInput").value);
    const back = modalReturn;
    modalReturn = null;
    closeModal("#loraCat");
    setTimeout(() => { if (back && typeof back.focus === "function") back.focus(); }, 0);
    catLora = null;
    catDirty = false;
    await setMeta(l, { category: cat }, true);
    toast(cat ? `已改成「${categoryLabel(cat)}」` : "已改回自動分類", "ok");
  };
  wireModal("#loraCat", { dirty: () => catDirty && !!catLora, ask: "分類還沒儲存，要放棄嗎？", onClose: () => { catLora = null; } });
}

async function editCategory(l) {
  modalReturn = document.activeElement;
  catLora = l;
  catDirty = false;
  paintCategoryEditor();
  openModal("#loraCat");
  setTimeout(() => $("#lcInput").focus(), 30);
}

// ---------------------------------------------------------------- 標籤：chip 立即移除、標籤池點一下加回來
let tagLora = null, tagDraft = [], tagDirty = false;
/** 所有 LoRA 的標籤使用次數（標籤池照這個排） */
function tagPool() {
  const out = new Map();
  for (const l of list) for (const t of tagsOf(l)) {
    const k = t.toLowerCase();
    const cur = out.get(k) || { tag: t, n: 0 };
    cur.n += 1;
    out.set(k, cur);
  }
  return [...out.values()].sort((a, b) => b.n - a.n || a.tag.localeCompare(b.tag));
}
function paintTagEditor() {
  const l = tagLora;
  if (!l) return;
  $("#ltTitle").textContent = `標籤：${title(l)}`;
  const chips = tagDraft.map((t) => el("span", { class: "chip" }, t,
    el("button", {
      class: "x", type: "button", title: `移除「${t}」`, "aria-label": `移除標籤 ${t}`,
      onclick: () => { tagDraft = tagDraft.filter((x) => x !== t); tagDirty = true; paintTagEditor(); },
    }, "×")));
  $("#ltChips").replaceChildren(...(chips.length ? chips : [el("span", { class: "muted sm" }, "這個 LoRA 還沒有標籤：可以從下面的標籤池點，或在上面的輸入框打新的。")]));
  const pool = tagPool();
  const has = new Set(tagDraft.map((t) => t.toLowerCase()));
  $("#ltPool").replaceChildren(...(pool.length ? pool.slice(0, 400).map(({ tag, n }) => {
    const on = has.has(tag.toLowerCase());
    return el("button", {
      class: "chip" + (on ? " on" : ""), type: "button", disabled: on,
      title: on ? `「${tag}」已經加了` : `加入「${tag}」`,
      onclick: () => { tagDraft = cleanTags([...tagDraft, tag]); tagDirty = true; paintTagEditor(); },
    }, tag, el("span", { class: "n" }, String(n)));
  }) : [el("span", { class: "muted sm" }, "其他 LoRA 也都還沒有標籤。")]));
}
function takeTagInput(flush) {
  const box = $("#ltNew"), parts = box.value.split(/[,，]/);
  const rest = flush ? "" : parts.pop();
  const add = cleanTags(parts);
  if (add.length) { tagDraft = cleanTags([...tagDraft, ...add]); tagDirty = true; paintTagEditor(); }
  box.value = rest ?? "";
}
function initTagEditor() {
  $("#ltNew").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); takeTagInput(true); } });
  $("#ltNew").addEventListener("input", () => { if (/[,，]/.test($("#ltNew").value)) takeTagInput(false); });
  $("#ltClear").onclick = () => { tagDraft = []; tagDirty = true; paintTagEditor(); };
  $("#ltSave").onclick = async () => {
    const l = tagLora;
    if (!l) return;
    takeTagInput(true);
    const tags = cleanTags(tagDraft);
    const back = modalReturn;
    modalReturn = null;
    closeModal("#loraTags");
    setTimeout(() => { if (back && typeof back.focus === "function") back.focus(); }, 0);
    tagLora = null;
    tagDirty = false;
    await setMeta(l, { tags }, true);
    toast(tags.length ? `已存 ${tags.length} 個標籤` : "已清空標籤", "ok");
  };
  wireModal("#loraTags", { dirty: () => tagDirty && !!tagLora, ask: "標籤還沒儲存，要放棄嗎？", onClose: () => { tagLora = null; } });
}

async function editTags(l) {
  modalReturn = document.activeElement;
  tagLora = l;
  tagDraft = tagsOf(l).slice();
  tagDirty = false;
  $("#ltNew").value = "";
  paintTagEditor();
  openModal("#loraTags");
  setTimeout(() => $("#ltNew").focus(), 30);
}

// ---------------------------------------------------------------- 大圖查看器（卡片預覽圖點一下／按 Enter）
function initViewer() {
  wireModal("#loraViewer", { onClose: () => $("#lvMedia").replaceChildren() });
}
function openImgView(l) {
  const url = previewUrl(l);
  if (!url) {
    toast("這個 LoRA 還沒有預覽圖：把圖拖到卡片上，或按「換預覽圖」選一張", "err");
    return;
  }
  modalReturn = document.activeElement;
  $("#lvTitle").textContent = title(l);
  const img = isVideo(l) ? previewVideo(url, {}, true) : el("img", {src:url, alt:""});
  img.classList.toggle("blur", blurOf(l));
  img.addEventListener("click", () => img.classList.remove("blur"));
  $("#lvMedia").replaceChildren(img);
  $("#lvMeta").textContent = [l.name, modelLabel(l), categoryLabel(categoryOf(l)),
    l.triggers?.length ? "觸發詞：" + l.triggers.join(", ") : "", l.source?.url || ""].filter(Boolean).join("・");
  openModal("#loraViewer");
  setTimeout(() => $("#loraViewer .minikey")?.focus(), 30);
}
// 生成頁的 LoRA 卡匣：名稱旁的便條圖示打開我的備註（唯讀也能直接改成想要的內容）
export function openUserNote(name) {
  const l = list.find((x) => x.name === name) || app.state?.models?.loras?.find((x) => x.name === name);
  if (!l) return false;
  if (!l.user_note) toast("這個 LoRA 還沒有我的備註：到 LoRA 頁按「加備註」寫一段", "err");
  editUserNote(l);
  return true;
}
/** 有沒有我的備註（生成頁決定要不要顯示便條圖示） */
export function userNoteOf(name) {
  const l = list.find((x) => x.name === name) || app.state?.models?.loras?.find((x) => x.name === name);
  return l?.user_note || "";
}

// ---------------------------------------------------------------- 綁定站上網址（Civitai；之後可擴充其他站台）
// Civitai 的 civitai.red 是另一個入口（同一個後端、同一把金鑰）：貼進來時先用 util.js 的 siteUrl 換回 civitai.com。
// 新版主程式自己也認 civitai.red（parse_model_url），這裡對舊版主程式一樣有效。
let bindLora = null, bindInfo = null;
const SITE_NAME = { civitai: "Civitai" };
function bindNowText(l) {
  const s = l.source;
  if (!s) return "還沒綁定站上網址。手動放進 LoRA 資料夾的模型也可以綁。";
  return `已綁定 ${SITE_NAME[s.site] || s.site}：模型 #${s.modelId ?? "?"}${s.versionId ? `／版本 #${s.versionId}` : ""}${s.base_model ? `・底模 ${s.base_model}` : ""}`;
}
function paintBind(detail) {
  $("#lbindNow").textContent = bindNowText(bindLora);
  $("#lbindUnbind").hidden = !bindLora?.source;
  const box = $("#lbindPreview");
  const fields = $("#lbindFields");
  if (!detail) {
    box.hidden = true;
    fields.hidden = true;
    $("#lbindApply").disabled = true;
    box.replaceChildren();
    fields.replaceChildren();
    return;
  }
  bindInfo = detail;
  const now = bindLora || {};
  const list1 = (v) => (Array.isArray(v) ? v : []).filter((x) => typeof x === "string" && x.trim());
  box.hidden = false;
  box.replaceChildren(
    el("div", { class: "ph" + (detail.cover ? "" : " none") }, detail.cover ? el("img", { class: "ph-img", src: detail.cover, alt: "", loading: "lazy" }) : "沒有封面"),
    el("div", { class: "lbind-kv" },
      el("div", {}, el("b", {}, detail.title || "（沒有標題）"), detail.version_name ? `（${detail.version_name}）` : ""),
      el("div", { class: "muted sm" }, [detail.creator, detail.base_model, detail.type, detail.nsfw ? "成人" : ""].filter(Boolean).join("・")),
      el("div", { class: "muted sm" }, `模型 #${detail.modelId ?? "?"}${detail.versionId ? `／版本 #${detail.versionId}` : ""}`),
      el("div", { class: "muted sm" }, list1(detail.tags).length ? "標籤：" + list1(detail.tags).join(", ") : "站上沒有標籤"),
      el("div", { class: "muted sm" }, list1(detail.triggers).length ? "觸發詞：" + list1(detail.triggers).join(", ") : "站上沒有觸發詞"),
      detail.description ? el("div", { class: "lbind-desc" }, detail.description) : el("div", { class: "muted sm" }, "站上沒有說明")));
  // 要套哪些欄位：預設「本來沒有才勾」，已經有的要自己勾（會標「會蓋掉」）
  const has = (v) => (Array.isArray(v) ? v.length > 0 : !!v);
  const field = (key, label, hasNow, note) => {
    const cb = el("input", { type: "checkbox", checked: !hasNow, id: `lbind-${key}` });
    return el("label", { class: "check", for: `lbind-${key}` }, cb, label, hasNow ? el("span", { class: "keep" }, `（已經有了，勾了會蓋掉${note ? "：" + note : ""}）`) : null);
  };
  const rep = (key, label) => {
    const cb = el("input", { type: "checkbox", id: `lbind-rep-${key}` });
    return el("label", { class: "check sm", for: `lbind-rep-${key}` }, cb, label);
  };
  fields.hidden = false;
  fields.replaceChildren(
    el("div", { class: "lbl" }, "要套用到這個 LoRA 的資料（站上的說明和底模會存成關聯資訊）"),
    field("title", "標題", has(now.title), now.title || ""),
    field("tags", list1(detail.tags).length ? `標籤（${list1(detail.tags).length} 個，預設合併）` : "標籤（站上沒有）", has(now.tags)),
    rep("tags", "標籤改成「只用站上的」"),
    field("triggers", list1(detail.triggers).length ? "觸發詞（預設合併）" : "觸發詞（站上沒有）", has(now.triggers)),
    rep("triggers", "觸發詞改成「只用站上的」"),
    field("cover", "封面當預覽圖", has(now.preview || now.local_preview || now.cover_file), "現在的預覽圖"),
    el("div", { class: "muted sm" }, "分類、預設強度、改用途、我的備註不會被動到。"));
  $("#lbindApply").disabled = false;
}
function initBind() {
  $("#lbindFetch").onclick = doBindPreview;
  $("#lbindUrl").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); doBindPreview(); } });
  $("#lbindApply").onclick = doBindApply;
  $("#lbindUnbind").onclick = doBindClear;
  wireModal("#loraBind", { onClose: () => { bindLora = null; bindInfo = null; } });
}
async function openBind(l) {
  if (!(await needBackend("bind"))) return;
  modalReturn = document.activeElement;
  bindLora = l;
  bindInfo = null;
  const url = srcUrl(l);
  $("#lbindTitle").textContent = `綁定站上網址：${title(l)}`;
  $("#lbindUrl").value = url;
  $("#lbindMsg").textContent = url
    ? "按「讀取」看站上的資料；已經綁過的話，可以直接換成別的網址。"
    : "貼上 Civitai 的模型頁或版本頁網址（civitai.com 或 civitai.red 都可以，例：https://civitai.com/models/123456?modelVersionId=789），按「讀取」先看會抓到什麼。";
  paintBind(null);
  openModal("#loraBind");
  setTimeout(() => $("#lbindUrl").focus(), 30);
}
async function doBindPreview() {
  if (!bindLora) return;
  const pasted = $("#lbindUrl").value.trim();
  if (!pasted) { toast("先貼上模型頁網址", "err"); return; }
  const url = siteUrl(pasted);
  const btn = $("#lbindFetch");
  btn.disabled = true;
  $("#lbindMsg").textContent = "讀取中…";
  try {
    const r = await api("/api/loras/bind", { json: { name: bindLora.name, url } });
    // 用剛讀到的資料當「現在有什麼」的參考，但已經存下來的還是以本機為準
    paintBind(r.preview);
    $("#lbindMsg").textContent = url !== pasted
      ? "讀到了（civitai.red 的網址已自動換成 civitai.com）。勾選要套用的欄位，再按「套用」。"
      : "讀到了。勾選要套用的欄位，再按「套用」。";
  } catch (e) {
    paintBind(null);
    $("#lbindMsg").textContent = "讀取失敗：" + e.message;
    toast(e.message, "err");
  } finally {
    btn.disabled = false;
  }
}
async function doBindApply() {
  const l = bindLora;
  if (!l || !bindInfo) return;
  const url = siteUrl($("#lbindUrl").value.trim());
  const val = (sel) => !!$(sel)?.checked;
  const fields = { title: val("#lbind-title"), tags: val("#lbind-tags"), triggers: val("#lbind-triggers"), cover: val("#lbind-cover") };
  const replace = { tags: val("#lbind-rep-tags"), triggers: val("#lbind-rep-triggers") };
  if (!Object.values(fields).some(Boolean)) {
    toast("沒有勾任何要套用的欄位：勾一項，或直接按取消", "err");
    return;
  }
  const btn = $("#lbindApply");
  btn.disabled = true;
  $("#lbindMsg").textContent = "套用中…（抓封面要一點時間）";
  try {
    const r = await api("/api/loras/bind", { json: { name: l.name, url, apply: true, fields, replace }, timeout: 120000 });
    applyMeta(l, r.meta || {});
    modalReturn = null;
    closeModal("#loraBind");
    bindLora = null;
    bindInfo = null;
    await app.refreshState();
    fillFilters();
    renderPage(true);
    const warns = r.warnings || [];
    if (warns.length) toast(`已綁定，但有 ${warns.length} 項要注意：\n` + warns.join("\n"), "err");
    else toast(`已綁定「${title(l)}」到站上的模型頁`, "ok");
  } catch (e) {
    $("#lbindMsg").textContent = "套用失敗：" + e.message;
    toast(e.message, "err");
  } finally {
    btn.disabled = false;
  }
}
async function doBindClear() {
  const l = bindLora;
  if (!l?.source) return;
  if (!confirm(`解除「${title(l)}」的網址綁定？\n\n已經抓下來的標題、標籤、觸發詞、預覽圖、我的備註都會留著，只是不再連到那個模型頁。`)) return;
  try {
    applyMeta(l, await api("/api/loras/bind/clear", { json: { name: l.name } }));
    delete l.source;
    for (const x of [list.find((y) => y.name === l.name), app.state?.models?.loras?.find((y) => y.name === l.name)]) if (x) delete x.source;
    paintBind(null);
    await app.refreshState();
    fillFilters();
    renderPage(true);
    toast("已解除綁定", "ok");
  } catch (e) { toast(e.message, "err"); }
}


// ---------------------------------------------------------------- 換預覽圖（2026-11-17）
// 後端縮成長邊 640 的 JPEG 存進 previews\custom_<雜湊>.jpg；原本的預覽圖（C 站抓的）記著，按「還原」換回去
let prevLora = null;
function updateRetry(l) {
  const b = $("#lpvRetry");
  b.hidden = !!l.preview_custom || !canRepair(l) || (!!l.preview && l.preview!==l.brokenPreview);
  b.disabled = !!coverAsked.get(l.name);
  b.textContent = b.disabled ? "正在補抓…" : "補抓預覽";
}
function retryCover(l) {
  if (!l || l.preview_custom || coverAsked.get(l.name)) return;
  delete l.coverFailed;
  requestCovers([l.name], {retry:true, broken:l.brokenPreview});
  for (const box of document.querySelectorAll(".ph[data-lora]")) if (box.dataset.lora===l.name) fillPh(box,l);
  if (prevLora?.name===l.name) updateRetry(l);
}
function initPreviewDialog() {
  $("#lpvRetry").onclick = () => retryCover(prevLora);
  makeDrop($("#lpvDrop"), (f) => prevLora && setPreview(prevLora, f, $("#lpvNsfw").checked));
  $("#lpvPick").onclick = async () => { const f = await pickFile("image/png,image/jpeg,image/webp"); if (f && prevLora) setPreview(prevLora, f, $("#lpvNsfw").checked); };
  $("#lpvReset").onclick = async () => {
    if (!prevLora) return;
    const name = prevLora.name;
    try {
      applyMeta(prevLora, await api("/api/loras/preview/set", { json: { name, reset: true } }));
      // 本來沒有預覽圖的：重抓清單，才拿得到內建縮圖（cover_file）或抓封面的標記
      await app.refreshState();
      prevLora = list.find((x) => x.name === name) || prevLora;
      fillPreviewDialog();
      toast("已還原原本的預覽圖", "ok");
    } catch (e) { toast(e.message, "err"); }
  };
  document.addEventListener("paste", (e) => {
    if ($("#loraPrev").hidden || !prevLora) return;
    const f = [...(e.clipboardData?.files || [])].find((x) => x.type.startsWith("image/"));
    if (!f) return;
    e.preventDefault();
    setPreview(prevLora, f, $("#lpvNsfw").checked);
  });
}
function openPreview(l) {
  prevLora = l;
  $("#lpvTitle").textContent = `換預覽圖：${title(l)}`;
  $("#lpvNsfw").checked = isAdult(l);
  fillPreviewDialog();
  openModal("#loraPrev");
  setTimeout(() => $("#lpvDrop").focus(), 50);
}
function fillPreviewDialog() {
  const l = prevLora;
  if (!l) return;
  const box = $("#lpvPh");
  box.dataset.lora = l.name;
  fillPh(box, l);
  $("#lpvReset").hidden = !l.preview_custom;
  updateRetry(l);
}
// 後端回的 LoRA 資訊蓋回清單（還原後沒有 preview 的欄位也要拿掉），重畫畫面上這個 LoRA 的所有預覽圖
function applyMeta(l, meta) {
  for (const x of [l, list.find((y) => y.name === l.name), app.state?.models?.loras?.find((y) => y.name === l.name)]) {
    if (!x) continue;
    for (const k of ["brokenPreview", "coverFailed", "preview", "preview_nsfw", "preview_custom", "preview_t", "preview_orig", "preview_orig_nsfw"]) delete x[k];
    Object.assign(x, meta, { name: l.name });
  }
  for (const box of document.querySelectorAll(".ph[data-lora]")) if (box.dataset.lora === l.name) fillPh(box, l);
  if (prevLora?.name === l.name) fillPreviewDialog();
}
async function setPreview(l, file, nsfw) {
  const fd = new FormData();
  fd.append("image", file, file.name || "preview.png");
  try {
    applyMeta(l, await api(`/api/loras/preview?name=${encodeURIComponent(l.name)}&nsfw=${nsfw ? 1 : 0}`, { method: "POST", body: fd }));
    toast(`已換上「${title(l)}」的預覽圖`, "ok");
  } catch (e) { toast(e.message, "err"); }
}

/** 圖庫／生成結果的「設為 LoRA 預覽圖」：這張圖用了哪些 LoRA 就從那幾個挑（只用一個就直接問要不要換） */
export async function previewFromImage(rec) {
  let used = rec.params?.loras;
  if (!used) used = (await api(`/api/image/${rec.id}`)).params?.loras;
  const names = new Set((used || []).map((x) => x.name).filter(Boolean));
  const apply = async (l) => {
    try {
      applyMeta(l, await api("/api/loras/preview/set", { json: { name: l.name, id: rec.id, nsfw: isAdult(l) } }));
      toast(`已把這張圖設成「${title(l)}」的預覽圖`, "ok");
    } catch (e) { toast(e.message, "err"); }
  };
  const mine = list.filter((l) => names.has(l.name));
  if (mine.length === 1) {
    if (confirm(`把這張圖設成「${title(mine[0])}」的預覽圖？`)) await apply(mine[0]);
    return;
  }
  // 用了好幾個（或一個都沒用）：開挑選視窗，先只列這張圖用到的
  openPicker(apply, mine.length ? (x) => names.has(x.name) : null, { title: "這張圖要當哪個 LoRA 的預覽圖？", noTrig: true });
}

// ---------------------------------------------------------------- 挑選視窗
// fam：只列出這個家族的 LoRA（Anima 的 LoRA 套在 Qwen 2.1 上沒有用，反之亦然）。
// 也可以給判斷函式 (l) => 能不能用（匯入的工作流組：同家族或家族不明的都能接）；用函式時列表下面有「顯示全部」可以看被藏起來的
// opts：{title, noTrig}（圖庫「設為 LoRA 預覽圖」借用這個視窗時換標題、藏「自動加入觸發詞」）
export function openPicker(cb, fam, opts = {}) {
  pickCb = cb;
  pickFam = fam || null;
  pickOpts = opts;
  pickAll = false;
  pickShown = 0;
  pickSel.clear();
  $("#lpFoot").hidden = !opts.multi;
  paintPickFoot();
  $("#lpQ").value = "";
  $("#lpTitle").textContent = opts.title || "選擇 LoRA 卡匣";
  $("#lpTrig").closest("label").hidden = !!opts.noTrig;
  renderPicker();
  openModal("#loraPicker");
  setTimeout(() => $("#lpQ").focus(), 50);
}

// 搜「turbo／加速／speed」：Anima 的加速 LoRA 不在 LoRA 清單裡（後端 api_gen 分到 turbo_loras），告訴玩家去哪裡開
// （2026-11-24 玩家：「LoRA 選擇器找不到加速 LoRA」）。fam 是別的家族（字串）就不提，那些家族沒有加速 LoRA
export function turboHint(fam, q) {
  if (typeof fam === "string" && fam !== "anima") return "";
  return /turbo|加速|speed/i.test(q || "") ? "加速 LoRA 不在這裡：生成頁在「加速」選單，生圖助手在底下的「⚡ 加速」開關。" : "";
}

function paintPickFoot() {
  $("#lpCount").textContent = pickSel.size ? `勾了 ${pickSel.size} 個` : "點卡片勾選，可以一次勾好幾個";
  $("#lpAdd").textContent = pickAddLabel(pickSel.size);
  $("#lpAdd").disabled = !pickSel.size;
}

const activeLoraList = () => {
  if (app.remoteModels?.loras && app.page === "gen") {
    return sortLoras(app.remoteModels.loras);
  }
  return list;
};

function renderPicker() {
  const q = $("#lpQ").value.trim();
  const g = $("#lpGrid");
  g.innerHTML = "";
  syncViewBtn($("#lpView"), view.pick, g);
  const asList = view.pick === "list";
  const hint = turboHint(pickFam, q);
  if (hint) g.append(el("div", { class: "empty-span muted pad" }, hint));
  const pool = activeLoraList();
  const fits = (x) => !pickFam || (typeof pickFam === "function" ? pickFam(x) : (x.family || "anima") === pickFam || (!!app.remoteModels && app.page === "gen" && x.family === "other"));
  const usable = pickAll ? pool : pool.filter(fits);
  if (!usable.length) {
    const issue = !pool.length && !(app.remoteModels && app.page === "gen") && loraListIssue();
    g.append(el("div", { class: "empty-span muted pad" },
      issue || (app.remoteModels && app.page === "gen"
        ? "這台遠端 ComfyUI 上沒有符合這個模型家族的 LoRA。"
        : "還沒有這個模型能用的 LoRA。到「Civitai」分頁搜尋下載（記得選對基底模型）。"),
      issue && app.state ? el("button", { class: "akey sm", type: "button", onclick: () => app.refreshState() }, "重新整理清單") : null));
  }
  const matches = usable.filter((x) => match(x, q));
  askCovers(matches.slice(0, pickShown + 80));
  for (const l of matches.slice(0, pickShown + 80)) {
    const had = !!pickOpts.multi && !!pickOpts.have?.has(l.name);
    // 多選：點卡片是勾／取消勾，視窗不關（已經在清單裡的灰掉、不能勾）；單選：點了就選、就關
    const pick = pickOpts.multi
      ? (e) => {
        if (had) return;
        pickSel.has(l.name) ? pickSel.delete(l.name) : pickSel.add(l.name);
        const card = e.currentTarget;
        card.classList.toggle("picked", pickSel.has(l.name));
        card.querySelector(".lp-ck").checked = pickSel.has(l.name);
        paintPickFoot();
      }
      : () => { closeModal("#loraPicker"); pickCb(l, !pickOpts.noTrig && $("#lpTrig").checked); };
    const ck = pickOpts.multi ? el("input", { type: "checkbox", class: "lp-ck", tabindex: "-1", "aria-hidden": "true", checked: had || pickSel.has(l.name), disabled: had }) : null;
    const hadTag = had ? el("span", { class: "badge lp-had" }, "已加入") : null;
    const cls = (base) => base + (had ? " had" : "") + (pickSel.has(l.name) ? " picked" : "");
    if (asList) {
      // 列表：一行一個，小縮圖＋名稱＋家族＋觸發詞，按整行就選
      g.append(el("div", { class: cls("card pick lrow"), onclick: pick },
        ck, ph(l),
        el("div", { class: "bd" },
          el("div", { class: "t" }, tipLine(el("span", { class: "clamp-title" }, (l.fav ? "★ " : "") + title(l)), title(l)),
            modelLabel(l) ? el("span", { class: "badge fam" }, modelLabel(l)) : null, hadTag),
          l.triggers?.length ? tipLine(el("div", { class: "trig" }, "觸發詞：" + l.triggers.slice(0, 6).join(", ")), l.triggers.join(", ")) : null,
          l.note ? clampLine(l.note, "st clamp-desc pre") : null)));
      continue;
    }
    g.append(el("div", { class: cls("card pick"), onclick: pick },
      ck, ph(l, { style: "aspect-ratio:1" }),
      el("div", { class: "bd" }, el("div", { class: "t" }, tipLine(el("span", { class: "clamp-title" }, title(l)), title(l)), hadTag),
        l.triggers?.length ? clampLine("觸發詞：" + l.triggers.slice(0, 4).join(", "), "trig clamp-desc pre") : null,
        l.note ? clampLine(l.note, "st clamp-desc pre") : null)));
  }
  pickShown = Math.min(matches.length, pickShown + 80);
  if (pickShown < matches.length) g.append(el("button", { class: "akey sm", type: "button", onclick: () => renderPicker() }, `載入更多（${matches.length - pickShown} 個）`));
  // 匯入的工作流組：不同家族的 LoRA 先藏起來，需要時按「顯示全部」（選了也會在生成時被略過）
  const hidden = typeof pickFam === "function" && !pickAll ? list.filter((x) => !fits(x)).length : 0;
  if (hidden) g.append(el("div", { class: "muted sm pick-more" }, `已藏起 ${hidden} 個其他模型家族的 LoRA（用了也會被略過）。`,
    el("button", { class: "link", type: "button", onclick: () => { pickAll = true; pickShown = 0; renderPicker(); } }, "顯示全部")));
}
