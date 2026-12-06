/**
 * Tela 快車道：在 H3 影片台左欄插一張卡片，用 MiniMax-H3 的原生 C++/CUDA 引擎出片。
 *
 * 引擎由繪匣自己的後端管理（src-tauri/src/tela.rs、server/api_tela.rs）：後端會起停
 * tela.exe、送渲染、收成品，所以這裡一律同源請求 /api/tela/*，不需要另一個服務或 port。
 * 素材與提示詞沿用這頁現有的素材板和提示詞框，不另外做一套。
 *
 * 不支援（會提示）：ControlNet 控制影片、RefMods 鎖臉、高畫質二采、SelfLift、GGUF 模型。
 */
import { toast } from "./util.js";

// 同源：引擎的路由就在繪匣自己的後端（不會跟 llama-server 的 8199 撞）
const BASE = "";
const UI = {};

let inputs = () => ({});
let poll = 0;
let job = null;
let info = null;

const el = (tag, attrs = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "style") n.style.cssText = v;
    else if (k === "class") n.className = v;
    else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v);
  }
  for (const kid of kids) n.append(kid);
  return n;
};

async function jget(path, opt) {
  const r = await fetch(BASE + path, { ...opt, headers: { "content-type": "application/json", ...(opt?.headers || {}) } });
  const t = await r.text();
  let v;
  try {
    v = JSON.parse(t);
  } catch {
    throw new Error(t.slice(0, 200) || `HTTP ${r.status}`);
  }
  if (!r.ok || v.ok === false) throw new Error(v.error || `HTTP ${r.status}`);
  return v;
}

function paintStatus(text, cls = "") {
  if (!UI.status) return;
  UI.status.textContent = text;
  UI.status.className = "muted sm " + cls;
}

function paintResult() {
  if (!job) return;
  if (job.status === "done") {
    UI.video.src = `${BASE}/api/tela/file?job=${encodeURIComponent(job.id)}`;
    UI.video.hidden = false;
    UI.save.disabled = false;
    UI.bar.style.width = "100%";
    paintStatus(`完成：${(job.result?.wall_ms / 1000).toFixed(1)} 秒（DiT ${(job.result?.dit_ms / 1000).toFixed(1)}s・編碼 ${(job.result?.encode_ms / 1000).toFixed(1)}s・解碼 ${(job.result?.decode_ms / 1000).toFixed(1)}s）`, "ok");
  } else if (job.status === "error") {
    UI.bar.style.width = "0%";
    paintStatus(`失敗：${job.error}`, "err");
  } else {
    const pct = job.expected_ms ? Math.min(99, Math.round((job.elapsed_ms / job.expected_ms) * 100)) : 0;
    UI.bar.style.width = pct + "%";
    const secs = Math.round((job.elapsed_ms || 0) / 1000);
    paintStatus(`${job.phase || "執行中"}… ${secs} 秒（估 ${Math.round((job.expected_ms || 0) / 1000)} 秒）`, "busy");
  }
}

async function pollState() {
  if (!job) return;
  clearTimeout(poll);
  try {
    job = await jget(`/api/tela/state?job=${encodeURIComponent(job.id)}`);
    paintResult();
    if (job.status === "queued" || job.status === "running") poll = setTimeout(pollState, 1500);
    else if (job.status === "done") toast("Tela 出片了");
  } catch (e) {
    paintStatus(`讀不到進度：${e.message}`, "err");
    poll = setTimeout(pollState, 3000);
  }
}

function collectRefs() {
  const p = inputs();
  const items = p.items || [];
  const refs = [];
  const unsupported = [];
  for (const x of items) {
    if (x.use === "ref") refs.push({ kind: x.kind, name: x.name });
    else if (x.use === "guide") refs.push({ kind: "video", name: x.name });
    // 「動起來」的首帧在這裡是 anchor(secs=0)：tela 沒有首帧鎖定，只能當參考圖用
    else if (x.use === "anchor" && Number(x.secs) === 0) refs.push({ kind: x.kind, name: x.name, anchor: true });
    else unsupported.push(x.use);
  }
  return { refs: refs.filter((r) => r.kind === "image" || r.kind === "video"), unsupported, p };
}

async function go() {
  const { refs, unsupported, p } = collectRefs();
  // 提示詞：卡片自己的框優先，留空就取頁面上的（新版版面可編輯的是「點子」#h3Idea）
  const own = (UI.prompt?.value || "").trim();
  const page = (p.prompt || "").trim() || (document.getElementById("h3Idea")?.value || "").trim();
  const prompt = own || page;
  if (!prompt) return toast("寫一句提示詞：卡片上的框，或頁面上的點子／提示詞", "err");
  if (unsupported.length) toast(`Tela 不支援：${[...new Set(unsupported)].join("、")}（已忽略）`, "");
  if (refs.some((r) => r.anchor)) toast("Tela 沒有首帧鎖定：這張首帧只當參考圖用；要真首帧請用上面的「生成」", "");
  UI.go.disabled = true;
  UI.save.disabled = true;
  UI.video.hidden = true;
  try {
    const body = {
      prompt,
      seconds: p.seconds || 5,
      aspect: p.aspect || "16:9",
      quality: p.quality || "std",
      steps: +UI.steps.value,
      sampler: UI.sampler.value,
      seed: p.seed == null || p.seed === "" ? -1 : p.seed,
      audio: UI.audio.value,
      refs,
    };
    const r = await jget("/api/tela/render", { method: "POST", body: JSON.stringify(body) });
    job = { id: r.job, status: "queued", phase: "排隊", elapsed_ms: 0, expected_ms: 0 };
    paintStatus("已送出…", "busy");
    poll = setTimeout(pollState, 1200);
  } catch (e) {
    paintStatus(`送不出去：${e.message}`, "err");
  } finally {
    UI.go.disabled = false;
  }
}

async function stopRun() {
  try {
    await jget("/api/tela/stop", { method: "POST", body: "{}" });
    paintStatus("已停止（tela 進程一起關了，下次會重新載入）", "");
    if (job) {
      job.status = "error";
      job.error = "使用者停止";
      paintResult();
    }
  } catch (e) {
    toast(`停不下來：${e.message}`, "err");
  }
}

async function saveToGallery() {
  if (!job?.id) return;
  try {
    const r = await jget("/api/tela/save", { method: "POST", body: JSON.stringify({ job: job.id }) });
    toast(`已存進圖庫（#${r.id}）`);
    UI.save.disabled = true;
  } catch (e) {
    toast(`存不進圖庫：${e.message}`, "err");
  }
}

async function idle() {
  try {
    const r = await jget("/api/tela/idle", { method: "POST", body: "{}" });
    toast(`已請 tela 釋放顯存${r.tela?.vram_free_mb ? `（現在空 ${Math.round(r.tela.vram_free_mb / 1024)} GB）` : ""}`);
  } catch (e) {
    toast(e.message, "err");
  }
}

async function refresh() {
  try {
    info = await jget("/api/tela/info");
    const ck = info.checkpoint || "（沒有可用的 INT4 權重）";
    const gpu = info.serve?.health?.gpu || "—";
    paintStatus(`引擎就緒：${ck}｜${gpu}${info.lora ? `｜${info.lora.split(":")[0]}` : ""}`, "ok");
    UI.go.disabled = !info.checkpoint;
    UI.hint.textContent = info.serve?.ready ? "tela serve 已在跑（顯存被佔著）" : "tela serve 閒置中，按「產生」時會自動載入";
  } catch (e) {
    paintStatus(`Tela 引擎沒回應：先確認 data\tools\tela\bin\tela.exe 在，且 H3 INT4 權重放在 models\diffusion_models（設定：${e.message}）`, "err");
    UI.go.disabled = true;
  }
}

export function init(inputFn) {
  inputs = inputFn;
  if (document.getElementById("telaCard")) return;
  // 掛載點：這套 UI 的 dock 系統會在執行時把區塊搬來搬去，依序找還看得見的錨點
  // 1) 右側「成品」區塊下面（一進 H3 短片頁就看得到）2) 提示詞卡底部 3) 起手式左欄
  const mountAfterSection = () => {
    const n = document.getElementById("h3Out");
    const sec = n?.closest("section.box");
    return sec && sec.parentNode ? sec : null;
  };
  const anchors = [
    mountAfterSection,
    () => document.getElementById("h3SizeNote"),
    () => document.getElementById("h3RunRow"),
    () => document.getElementById("h3ColA"),
    () => document.getElementById("h3Work"),
  ];
  let anchor = null;
  for (const get of anchors) {
    const n = get();
    if (n && n.parentNode) {
      anchor = n;
      break;
    }
  }
  if (!anchor) return;

  UI.steps = el(
    "select",
    { class: "sm", "aria-label": "Tela 步數" },
    ...[4, 6, 8, 12].map((n) => el("option", { value: n }, `${n} 步`)),
  );
  UI.steps.value = "6";
  UI.sampler = el("select", { class: "sm", "aria-label": "Tela 取樣器" }, el("option", { value: "lcm" }, "lcm（6 步配方）"), el("option", { value: "euler" }, "euler（基礎模型）"));
  UI.audio = el("select", { class: "sm", "aria-label": "Tela 聲音" }, el("option", { value: "generate" }, "生成聲音"), el("option", { value: "forced" }, "沿用引導影片聲音"), el("option", { value: "none" }, "無聲"));
  UI.go = el("button", { class: "akey", type: "button", onclick: go }, "產生");
  UI.stop = el("button", { class: "akey sm", type: "button", onclick: stopRun }, "停止");
  UI.save = el("button", { class: "akey sm", type: "button", onclick: saveToGallery, disabled: "" }, "存進圖庫");
  UI.idle = el("button", { class: "akey sm", type: "button", onclick: idle }, "釋放顯存");
  UI.status = el("div", { class: "muted sm" }, "檢查引擎…");
  UI.hint = el("div", { class: "muted sm" }, "");
  UI.bar = el("div", { style: "height:4px;width:0;background:var(--accent,#7bd);transition:width .4s" });
  UI.video = el("video", { controls: "", playsinline: "", style: "width:100%;border-radius:6px;margin-top:6px", hidden: "" });
  UI.prompt = el("textarea", {
    rows: "3",
    placeholder: "留空＝用頁面上的提示詞／點子。要參考圖就把圖放進上面的素材板（用途選「參考」）。",
    style: "width:100%;box-sizing:border-box;font:inherit;font-size:12px;resize:vertical",
  });

  const card = el(
    "div",
    { id: "telaCard", style: "border:1px solid #3338;border-radius:8px;padding:8px;margin:8px 0;display:flex;flex-direction:column;gap:6px" },
    el("div", { style: "display:flex;align-items:center;gap:6px" }, el("b", {}, "Tela 快車道"), el("span", { class: "muted sm" }, "MiniMax-H3 原生引擎（實驗）")),
    el("div", { style: "display:flex;gap:6px;flex-wrap:wrap;align-items:center" }, UI.steps, UI.sampler, UI.audio),
    UI.prompt,
    el("div", { style: "display:flex;gap:6px;flex-wrap:wrap" }, UI.go, UI.stop, UI.save, UI.idle),
    UI.status,
    UI.hint,
    el("div", { style: "height:4px;background:#3333;border-radius:2px;overflow:hidden" }, UI.bar),
    UI.video,
    el(
      "div",
      { class: "muted sm" },
      "用上面的提示詞與素材板：圖片＝參考圖（<Picture N>），影片＝動作引導（<Video 1>）。不支援 ControlNet／RefMod／二采／SelfLift／GGUF。",
    ),
  );
  anchor.parentNode.insertBefore(card, anchor.nextSibling);
  refresh();
  setInterval(() => { if (!job || job.status === "done" || job.status === "error") refresh(); }, 20000);
}
