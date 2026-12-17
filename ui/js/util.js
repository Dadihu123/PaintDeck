// 共用小工具
export const $ = (s, root = document) => root.querySelector(s);
export const $$ = (s, root = document) => [...root.querySelectorAll(s)];

// Civitai 把對外入口分成 civitai.com（主站）和 civitai.red 兩個網域：同一個後端、同一把 API key、網址格式一樣。
// 但「API」和「網頁」要分開看：
//   API／下載／封面／金鑰：兩邊都通，一律走 civitai.com（貼 .red 時先換回主站）。
//   網頁：.com 會擋掉一部分模型頁（.red 才看得到），所以「在 C 站開啟」預設用 .red，設定頁可以改回 .com。
// 只換主機名，路徑和 ?modelVersionId= 這類參數原樣留著。
const CIVITAI_HOST = /^(https?:)\/\/(?:www\.)?civitai\.(?:com|red)(?=[/:?#]|$)/i;
export const isCivitaiUrl = (url) => CIVITAI_HOST.test(String(url ?? ""));
export const siteUrl = (url, host = "civitai.com") => String(url ?? "").replace(CIVITAI_HOST, `$1//${host}`);

// C 站網頁連結用哪個網域：預設 civitai.red（看得到在 .com 被擋的模型），設定頁可改成 civitai.com
export const WEB_DOMAIN_KEY = "civitai_web";
export const civitaiWebDomain = () => (store.get(WEB_DOMAIN_KEY, "red") === "com" ? "civitai.com" : "civitai.red");
export const otherCivitaiDomain = () => (civitaiWebDomain() === "civitai.red" ? "civitai.com" : "civitai.red");
/** 開在瀏覽器的站上網頁：Civitai 的網址換成設定的網域，其他站原樣 */
export const webUrl = (url) => (isCivitaiUrl(url) ? siteUrl(url, civitaiWebDomain()) : String(url ?? ""));

/** 站上網頁的 ↗ 連結：href 用設定的網域；按住 Shift 點＝改用另一個網域（.red 打不開時換 .com 試） */
export function siteAnchor(url, title, cls = "icon") {
  const a = el("a", { class: cls, href: webUrl(url), target: "_blank", rel: "noopener", title, "aria-label": title }, "↗");
  a.addEventListener("click", (e) => {
    if (!e.shiftKey || !isCivitaiUrl(url)) return;
    e.preventDefault();
    window.open(siteUrl(url, otherCivitaiDomain()), "_blank", "noopener");
  });
  return a;
}

export function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") e.className = v;
    else if (k === "html") e.innerHTML = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null && v !== false) e.setAttribute(k, v === true ? "" : v);
  }
  for (const k of kids.flat()) if (k !== null && k !== undefined) e.append(k.nodeType ? k : document.createTextNode(k));
  return e;
}

// 伺服器卡住時請求不能永遠掛著（按鈕會一直停用）：預設 5 分鐘沒回應就報錯；
// 正常就會比較久的呼叫自己帶 timeout（毫秒，0＝不限）
const API_TIMEOUT = 5 * 60 * 1000;

export async function api(path, opts = {}) {
  const { timeout = API_TIMEOUT, ...o } = opts;
  if (o.json !== undefined) {
    o.method = o.method || "POST";
    o.headers = { ...(o.headers || {}), "Content-Type": "application/json" };
    o.body = JSON.stringify(o.json);
    delete o.json;
  }
  const ac = timeout > 0 && !o.signal ? new AbortController() : null;
  if (ac) o.signal = ac.signal;
  const timer = ac && setTimeout(() => ac.abort(), timeout);
  try {
    const r = await fetch(path, o);
    const diagnosticId = r.headers?.get?.("x-anima-diagnostic-id");
    const unavailable = r.headers?.get?.("x-anima-diagnostic") === "unavailable";
    if ((diagnosticId || unavailable) && typeof CustomEvent !== "undefined") document.dispatchEvent(new CustomEvent("anima-diagnostic",{detail:{id:diagnosticId,failed:!r.ok,unavailable}}));
    let data = null;
    try { data = await r.json(); } catch { /* 非 JSON */ }
    if (ac?.signal.aborted) throw new Error("timeout");
    if (!r.ok) throw Object.assign(new Error((data && data.error) || `HTTP ${r.status}`), { data, status: r.status });
    return data;
  } catch (e) {
    if (ac?.signal.aborted) throw new Error(`伺服器超過 ${Math.ceil(timeout / 1000)} 秒沒有回應`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

export function toast(msg, kind = "") {
  const t = el("div", { class: `toast ${kind}` }, msg);
  $("#toasts").append(t);
  // 時間到先播滑出動畫再移除；關掉動態效果時 animationend 不會來，300ms 後直接移除
  setTimeout(() => { t.classList.add("out"); t.addEventListener("animationend", () => t.remove()); setTimeout(() => t.remove(), 300); }, kind === "err" ? 9000 : 3500);
}

export const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };

const modalStack = [];
const modalObservers = typeof WeakMap === "function" ? new WeakMap() : null;
const FOCUSABLE_SEL = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]), summary';

function isVisibleEl(node, stopAt = null) {
  if (!node || node.hidden || node.disabled) return false;
  for (let cur = node; cur && cur !== stopAt; cur = cur.parentElement) {
    if (cur.hidden) return false;
  }
  if (typeof getComputedStyle === "function" && node.nodeType === 1) {
    try {
      const cs = getComputedStyle(node);
      if (cs && (cs.display === "none" || cs.visibility === "hidden")) return false;
    } catch { /* mock DOM */ }
  }
  return true;
}

function getFocusables(m) {
  const list = m?.querySelectorAll ? [...m.querySelectorAll(FOCUSABLE_SEL)] : [];
  return list.filter((node) => node.getAttribute?.("tabindex") !== "-1" && isVisibleEl(node, m));
}

function syncModalA11y(m) {
  if (!m) return;
  if (m.tagName !== "DIALOG" && !m.getAttribute?.("role")) m.setAttribute?.("role", "dialog");
  if (!m.getAttribute?.("aria-modal")) m.setAttribute?.("aria-modal", "true");
  if (m.getAttribute?.("aria-labelledby") || m.getAttribute?.("aria-label")) return;
  const titleEl = [...(m.querySelectorAll?.("h1, h2, h3, .dialog > .row b, .mask-bar > b, .lb-side > .row b, b") || [])]
    .find((node) => !node.hidden && !node.closest?.("[hidden]") && node.textContent?.trim());
  if (!titleEl) return;
  if (titleEl.id) m.setAttribute?.("aria-labelledby", titleEl.id);
  else m.setAttribute?.("aria-label", titleEl.textContent.trim());
}

function pruneModalStack() {
  for (let i = modalStack.length - 1; i >= 0; i--) {
    const modal = modalStack[i].modal;
    if (!modal || modal.hidden || modal.isConnected === false) modalStack.splice(i, 1);
  }
}

function restoreModalFocus(m, entry, wasTop) {
  const active = typeof document !== "undefined" ? document.activeElement : null;
  const shouldRestore = wasTop && (!active || active === document.body || m.contains?.(active));
  if (!shouldRestore) return;
  const opener = entry?.opener;
  if (opener && typeof opener.focus === "function" && opener.isConnected !== false && isVisibleEl(opener)) {
    opener.focus({ preventScroll: true });
    return;
  }
  const top = modalStack[modalStack.length - 1]?.modal;
  if (top && !top.hidden) {
    const next = getFocusables(top)[0] || top;
    next.focus?.({ preventScroll: true });
  }
}

function onModalHidden(m) {
  if (!m) return;
  m.querySelectorAll?.("video").forEach((v) => v.pause());
  const idx = modalStack.findIndex((x) => x.modal === m);
  if (idx === -1) return;
  const wasTop = idx === modalStack.length - 1;
  const [entry] = modalStack.splice(idx, 1);
  pruneModalStack();
  restoreModalFocus(m, entry, wasTop);
}

function observeModal(m) {
  if (typeof MutationObserver !== "function" || !modalObservers || modalObservers.has(m)) return;
  const ob = new MutationObserver(() => { if (m.hidden) onModalHidden(m); });
  ob.observe(m, { attributes: true, attributeFilter: ["hidden"] });
  modalObservers.set(m, ob);
}

function onModalKeyDown(e) {
  if (e.key !== "Tab" || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
  pruneModalStack();
  const top = modalStack[modalStack.length - 1]?.modal;
  if (!top || top.hidden) return;
  const focusables = getFocusables(top);
  if (!focusables.length) {
    e.preventDefault();
    if (!top.hasAttribute?.("tabindex")) top.setAttribute?.("tabindex", "-1");
    top.focus?.({ preventScroll: true });
    return;
  }
  const first = focusables[0], last = focusables[focusables.length - 1];
  const active = document.activeElement;
  if (e.shiftKey) {
    if (active === first || !top.contains?.(active)) {
      e.preventDefault();
      last.focus?.({ preventScroll: true });
    }
  } else if (active === last || !top.contains?.(active)) {
    e.preventDefault();
    first.focus?.({ preventScroll: true });
  }
}

export function openModal(id) {
  const m = typeof id === "string" ? $(id) : id;
  if (!m) return;
  pruneModalStack();
  const idx = modalStack.findIndex((x) => x.modal === m);
  const opener = idx >= 0 ? modalStack[idx].opener : (typeof document !== "undefined" ? document.activeElement : null);
  if (idx >= 0) modalStack.splice(idx, 1);
  m.hidden = false;
  modalStack.push({ modal: m, opener });
  observeModal(m);
  syncModalA11y(m);
  if (!m.contains?.(typeof document !== "undefined" ? document.activeElement : null)) {
    const focusables = getFocusables(m);
    const target = focusables.find((x) => x.hasAttribute?.("autofocus")) || focusables[0] || m;
    if (target === m && !m.hasAttribute?.("tabindex")) m.setAttribute?.("tabindex", "-1");
    target.focus?.({ preventScroll: true });
  }
}
// 關掉浮層時，裡面的影片也停掉（不然聲音會繼續播）
const hideModal = (m) => { if (!m) return; m.hidden = true; onModalHidden(m); };
export function closeModal(id) { hideModal(typeof id === "string" ? $(id) : id); }
if (typeof document !== "undefined") document.addEventListener?.("keydown", onModalKeyDown);
if (typeof document !== "undefined") document.addEventListener?.("click", (e) => {
  const c = e.target?.closest?.("[data-close]");
  if (c) hideModal(c.closest(".modal"));
  else if (e.target?.classList?.contains?.("modal")) hideModal(e.target);
});

/** 檔案 → Base64（不含 data: 前綴）。讀失敗回「讀不到這個檔案」；rawError：改丟 FileReader 原本的錯誤（訓練台要原始訊息） */
export const fileB64 = (file, { rawError = false } = {}) => new Promise((ok, no) => {
  const fr = new FileReader();
  fr.onload = () => ok(String(fr.result).split(",")[1] || "");
  fr.onerror = () => no(rawError ? fr.error : new Error("讀不到這個檔案"));
  fr.readAsDataURL(file);
});

export async function uploadFile(file, kind = "image") {
  const fd = new FormData();
  fd.append("image", file, file.name || `${kind}.png`);
  const endpoint = kind === "video" || kind === "audio" ? "/api/video/media/upload" : "/api/upload";
  return api(`${endpoint}?kind=${encodeURIComponent(kind)}`, { method: "POST", body: fd });
}

export function pickFile(accept = "image/*", multiple = false) {
  return new Promise((res) => {
    const inp = $("#filePick");
    inp.value = "";
    inp.accept = accept;
    inp.multiple = multiple;
    inp.oncancel = () => res(null);
    inp.onchange = () => res(multiple ? Array.from(inp.files) : inp.files[0] || null);
    inp.click();
  });
}

// 拖放、選檔共用：on(file) 收到圖片檔
export function makeDrop(zone, on) {
  zone.addEventListener("dragover", (e) => { e.preventDefault(); zone.classList.add("over"); });
  zone.addEventListener("dragleave", () => zone.classList.remove("over"));
  zone.addEventListener("drop", (e) => {
    e.preventDefault(); zone.classList.remove("over");
    const files = [...e.dataTransfer.files].filter((x) => x.type.startsWith("image/"));
    if (files.length) on(files[0], files);
  });
}

export const store = {
  get(k, d) { try { const v = localStorage.getItem("aw_" + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem("aw_" + k, JSON.stringify(v)); } catch { /* 無痕模式等 */ } },
};

// ---------------------------------------------------------------- 浮層提示（tooltip）與大圖快看（2026-11-30）
// LoRA 庫、下載中心的卡片有 overflow:hidden，原生 title 又慢又只有一行：這裡用 position:fixed 的浮層掛在 body 上，
// 不會被卡片裁掉；捲動（含內層容器）、視窗縮放、離開、按 Esc 都自動收起。
// CLAMP＝卡片文字的行數上限（標題／說明）。只改這一個地方：開站時寫進 CSS 的 --clamp-title／--clamp-desc。
export const CLAMP = { title: 2, desc: 3 };
export function applyClamp() {
  const s = typeof document !== "undefined" ? document.documentElement?.style : null;
  if (!s) return;
  s.setProperty("--clamp-title", String(CLAMP.title));
  s.setProperty("--clamp-desc", String(CLAMP.desc));
}
applyClamp();

let tipBox = null, tipOwner = null;
function tipLayer() {
  if (!tipBox) {
    tipBox = el("div", { class: "float-tip", role: "tooltip" });
    document.body.append(tipBox);
  }
  return tipBox;
}
/** 收掉浮層（捲動、離開、Esc、DOM 重畫時呼叫） */
export function tipHide() {
  tipOwner = null;
  if (tipBox && !tipBox.hidden) { tipBox.hidden = true; tipBox.replaceChildren(); tipBox.classList.remove("as-img"); }
}
// 真的被裁掉才顯示（沒有被裁的短字不要一直跳提示）
const clipped = (n) => n.scrollHeight > n.clientHeight + 2 || n.scrollWidth > n.clientWidth + 2;
function tipShow(owner) {
  const v = owner.__floatGet?.();
  if (!v || (typeof v === "string" && !v.trim())) return tipHide();
  if (owner.__floatClipped && !clipped(owner)) return tipHide();
  const box = tipLayer();
  const img = typeof v === "object" ? v.img || "" : "";
  box.classList.toggle("as-img", !!img);
  // 懸浮大圖（2026-12-09）：LoRA 的預覽圖只有 450～640px，光靠 max-width 不會變大，
  // 看起來就比模型頁（原圖 1000+px）小一截。這裡把「太小的圖」放大到一個下限，
  // 讓兩個頁面的懸浮效果一致；太大的圖照原本的 max-width/max-height 縮。
  const node = img ? el("img", { src: img, alt: "", class: v.blur ? "blur" : "" }) : null;
  if (node) {
    const bump = () => {
      const w = node.naturalWidth || 0, h = node.naturalHeight || 0;
      if (!w || !h) return;
      const targetW = Math.min(1000, Math.round(innerWidth * 0.8));
      if (w >= targetW) return;                       // 本來就夠大，交給 CSS 的 max-* 處理
      const k = Math.min(targetW / w, (innerHeight * 0.82) / h);
      if (k > 1) node.style.width = `${Math.round(w * k)}px`;
    };
    if (node.complete) bump(); else node.addEventListener("load", bump, { once: true });
  }
  box.replaceChildren(node || document.createTextNode(typeof v === "string" ? v : v.text || ""));
  box.hidden = false;
  tipOwner = owner;
  const r = owner.getBoundingClientRect(), b = box.getBoundingClientRect(), gap = 8;
  let top = r.bottom + gap;
  if (top + b.height > innerHeight - 8) top = Math.max(8, r.top - gap - b.height);
  box.style.top = `${Math.round(top)}px`;
  box.style.left = `${Math.round(Math.min(Math.max(8, r.left), Math.max(8, innerWidth - b.width - 8)))}px`;
}
/**
 * 滑過或聚焦時在浮層顯示完整內容。
 * get 回字串＝文字提示；回 {img, blur}＝大圖快看；回空值＝不顯示。
 * opts.clipped（預設 true）＝只有文字真的被行數上限裁掉才顯示。
 */
function floatFor(node, get, opts = {}) {
  if (!node || typeof node.addEventListener !== "function") return node;
  const clippedOnly = opts.clipped !== false && !opts.img;
  node.__floatGet = get;
  node.__floatClipped = clippedOnly;
  node.addEventListener("pointerenter", () => tipShow(node));
  node.addEventListener("pointerleave", tipHide);
  node.addEventListener("focus", () => tipShow(node));
  node.addEventListener("blur", tipHide);
  return node;
}
/** 文字提示（卡片標題、說明、提示詞等被行數上限裁掉的地方） */
export const tipFor = (node, get, opts) => floatFor(node, get, opts);
/** 滑過預覽圖看大圖：get 回圖片網址 */
export function peekFor(node, getUrl, opts = {}) {
  return floatFor(node, () => {
    const url = getUrl?.();
    return url ? { img: url, blur: !!opts.blur?.() } : "";
  }, { ...opts, clipped: false, img: true });
}
// 捲到哪裡、縮放、切頁、按滑鼠：浮層都收起來（不然會留在錯的位置）
if (typeof document !== "undefined") {
  document.addEventListener("scroll", tipHide, true);
  document.addEventListener("pointerdown", tipHide, true);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") tipHide(); });
}
if (typeof window !== "undefined") window.addEventListener("resize", tipHide);

// 複製文字（127.0.0.1 算安全來源，可以用 clipboard API；失敗就退回舊方法）
export async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return; } catch { /* 退回舊方法 */ }
  const ta = el("textarea", { style: "position:fixed;opacity:0" });
  ta.value = text;
  document.body.append(ta);
  ta.select();
  document.execCommand("copy");
  ta.remove();
}

// 鍵盤事件是不是發生在輸入框裡（快捷鍵要避開）
export const typing = (e) => {
  const t = e.target;
  return t && (t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName));
};

// 跟 Windows 檔案總管一樣用 1024 進位（8GB 顯卡才會顯示 8.0 GB，不是 8.6）
export const GB = 2 ** 30;
export const fmtBytes = (n) => (n == null ? "—" : n >= 2 ** 40 ? (n / 2 ** 40).toFixed(2) + " TB" : n >= GB ? (n / GB).toFixed(1) + " GB" : (n / 2 ** 20).toFixed(0) + " MB");
export const fmtSecs = (s) => (s == null || !isFinite(s) ? "—" : s < 60 ? `${Math.max(1, Math.round(s))} 秒` : `${Math.floor(s / 60)} 分 ${Math.round(s % 60)} 秒`);

export const escTag =(t) => t.replace(/\\?\(/g, "\\(").replace(/\\?\)/g, "\\)");
export const fmtN = (n) => (n >= 10000 ? (n / 1000).toFixed(0) + "k" : n >= 1000 ? (n / 1000).toFixed(1) + "k" : String(n || 0));
export const modeName = { txt2img: "文生圖", img2img: "圖生圖／改圖", inpaint: "局部重繪", multiref: "圖生圖／改圖", upscale: "放大", strip: "改圖", sheet: "多視圖編輯", import: "匯入", imported: "ComfyUI", video: "影片",
  outpaint: "擴圖", diff: "差分", detail: "修細節", rembg: "去背", xy: "對照表" };
/** 圖庫紀錄是影片（mp4）：大圖要用 <video>，圖片才有的功能（圖生圖、局部重繪…）要藏起來 */
export const isVideo = (rec) => /\.(mp4|webm|mkv)$/i.test(rec?.filename || "");
/** 挑種子用的低解析度預覽影片（graphs::build_video 的 video_preview 存成 video_preview_*.mp4） */
/** 只對圖片有用的動作 */
// 只有影片才有的動作（拆幀台）
export const VIDEO_ONLY_ACTS = ["frames"];
export const IMAGE_ONLY_ACTS = ["reuse", "img2img", "inpaint", "multiref", "upscale", "strip", "sheet", "charsheet", "tagger", "video", "lib", "loragroup", "asset", "lorapreview", "play"];

/** 資料庫世代碼（由後端注進 <meta name="anima-db-epoch">）：重裝或重建資料庫後自動換網址，避免 WebView2 命中舊安裝殘留快取 */
export const dbEpoch = () => (typeof document !== "undefined" && document.querySelector?.('meta[name="anima-db-epoch"]')?.content) || "";
export const galleryImgUrl = (id) => { const e = dbEpoch(); return e ? `/img/${id}?v=${encodeURIComponent(e)}` : `/img/${id}`; };
export const galleryThumbUrl = (id) => { const e = dbEpoch(); return e ? `/thumb/${id}?v=${encodeURIComponent(e)}` : `/thumb/${id}`; };
