// 局部重繪的遮罩編輯器：在原圖上塗出要重畫的區域，完成後上傳成黑底白色遮罩 PNG
// 2026-12-06 補上參考工作流（Qwen-image21-功能流）那幾項遮罩手感：
//   ・羽化筆刷：邊緣柔化的筆觸（外圈半透明、內圈實心），貼回原圖時不會有一刀切的硬邊
//   ・邊緣預覽：「遮罩擴張」「邊緣柔化」算進去的實際貼回範圍（橙色）先看得到，再決定要不要調
//   ・縮放／平移：Ctrl＋滾輪放大縮到細節、右鍵（或按住空白鍵）拖曳平移
// 座標一律用 canvas 的 getBoundingClientRect 換算，所以縮放、平移之後筆刷位置仍然準
import { $, $$, toast, uploadFile, openModal, closeModal } from "./util.js";

let base, draw, edge, ctx, stage, cursor, img = null, onDone = null;
let tool = "brush", drawing = false, last = null, undo = [], baseScale = 1, zoom = 1, panX = 0, panY = 0, panning = null, spaceDown = false;
const keep = new Map(); // 同一張圖再次編輯時保留先前的筆觸

export function open(init, done) {
  onDone = done;
  stage = $("#maskStage"); base = $("#maskBase"); draw = $("#maskDraw"); edge = $("#maskEdgeCv"); cursor = $("#maskCursor");
  ctx = draw.getContext("2d", { willReadFrequently: true });   // 復原快照每次都用 getImageData，標起來才不會被瀏覽器拖慢
  openModal("#maskModal");
  zoom = 1; panX = 0; panY = 0;
  img = new Image();
  img.onload = () => {
    for (const c of [base, draw, edge]) { c.width = img.naturalWidth; c.height = img.naturalHeight; }
    base.getContext("2d").drawImage(img, 0, 0);
    ctx.clearRect(0, 0, draw.width, draw.height);
    if (keep.has(init.name)) ctx.putImageData(keep.get(init.name), 0, 0);
    undo = [];
    fit();
    paintEdge();
  };
  img.src = `/input/${encodeURIComponent(init.name)}`;
  img.dataset.name = init.name;
}

function fit() {
  const r = stage.getBoundingClientRect();
  baseScale = Math.min((r.width - 20) / img.naturalWidth, (r.height - 20) / img.naturalHeight, 1.5);
  zoom = 1; panX = 0; panY = 0;
  for (const c of [base, draw, edge]) { c.style.width = img.naturalWidth * baseScale + "px"; c.style.height = img.naturalHeight * baseScale + "px"; }
  applyView();
  sizeCursor();
}

/** 縮放／平移：只動 CSS transform。座標換算靠 getBoundingClientRect，所以兩者都吃得到 */
function applyView() {
  for (const c of [base, draw, edge]) c.style.transform = zoom === 1 && !panX && !panY ? "" : `translate(${panX}px, ${panY}px) scale(${zoom})`;
  const info = $("#maskZoomInfo");
  if (info) info.textContent = `${Math.round(baseScale * zoom * 100)}%・Ctrl＋滾輪縮放・右鍵拖曳平移`;
}

const size = () => +$("#maskSize").value;
const softness = () => +($("#maskSoft")?.value || 0);
/** 畫布 1 個影像像素＝幾個螢幕像素（縮放、平移都算在裡面） */
const cssScale = () => (draw ? draw.getBoundingClientRect().width / Math.max(1, draw.width) : 1);
function sizeCursor() { cursor.style.width = cursor.style.height = size() + "px"; }

function pos(e) {
  const r = draw.getBoundingClientRect();
  const k = draw.width / Math.max(1, r.width);
  return { x: (e.clientX - r.left) * k, y: (e.clientY - r.top) * k };
}

/** 一筆：羽化 0 就只有硬邊那層；有羽化時由外往內疊幾圈（外圈淡、內圈實），邊緣就是漸層 */
const RINGS = [[1, 0.15], [0.8, 0.3], [0.6, 0.55], [0.35, 1]];
function stroke(a, b) {
  ctx.globalCompositeOperation = tool === "erase" ? "destination-out" : "source-over";
  ctx.strokeStyle = ctx.fillStyle = "#ff3b3b";
  const w = size() / cssScale();            // 筆刷大小是「螢幕上的像素」，放大之後可以塗得更細
  const soft = softness() / 100;
  const rings = soft > 0 ? RINGS : [[1, 1]];
  for (const [f, al] of rings) {
    // 核心那一圈永遠實心（遮罩要真的蓋住），其餘幾圈照羽化程度變淡
    ctx.globalAlpha = Math.min(1, al === 1 ? 1 : al * soft * 2);
    ctx.lineWidth = w * f;
    ctx.lineCap = ctx.lineJoin = "round";
    ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
    ctx.beginPath(); ctx.arc(b.x, b.y, (w * f) / 2, 0, Math.PI * 2); ctx.fill();
  }
  ctx.globalAlpha = 1;
}

function snapshot() {
  undo.push(ctx.getImageData(0, 0, draw.width, draw.height));
  if (undo.length > 12) undo.shift();
}

/** 邊緣預覽：把「遮罩擴張」（GrowMask）與「邊緣柔化」（貼回時的模糊）先用橙色畫出來 */
let edgeOn = false;
function paintEdge() {
  if (!edge || !draw?.width) return;
  edge.hidden = !edgeOn;
  const c = edge.getContext("2d");
  c.setTransform(1, 0, 0, 1, 0, 0);
  c.clearRect(0, 0, edge.width, edge.height);
  if (!edgeOn) return;
  const g = +($("#ipGrow")?.value || 0);
  const b = +($("#ipBlur")?.value || 0);
  c.globalCompositeOperation = "source-over";
  c.filter = b > 0 ? `blur(${b}px)` : "none";
  for (let i = 0; i < 8; i++) {              // 8 方向位移＝近似 GrowMask 的擴張
    c.drawImage(draw, Math.cos((i * Math.PI) / 4) * g, Math.sin((i * Math.PI) / 4) * g);
  }
  c.filter = "none";
  c.globalCompositeOperation = "source-in";   // 只留遮罩的形狀，換成橙色
  c.fillStyle = "rgba(255,150,40,.6)";
  c.fillRect(0, 0, edge.width, edge.height);
  c.globalCompositeOperation = "source-over";
}

function init() {
  const st = $("#maskStage");
  st.addEventListener("contextmenu", (e) => e.preventDefault());
  st.addEventListener("pointerdown", (e) => {
    if (!img) return;
    if (e.button === 2 || (e.button === 0 && spaceDown)) {   // 平移
      panning = { x: e.clientX, y: e.clientY, p0: panX, p1: panY };
      st.setPointerCapture(e.pointerId);
      return;
    }
    if (e.button !== 0) return;
    st.setPointerCapture(e.pointerId);
    snapshot();
    drawing = true; last = pos(e); stroke(last, last);
  });
  st.addEventListener("pointermove", (e) => {
    const r = st.getBoundingClientRect();
    cursor.style.left = e.clientX - r.left + "px"; cursor.style.top = e.clientY - r.top + "px";
    if (panning) { panX = panning.p0 + (e.clientX - panning.x); panY = panning.p1 + (e.clientY - panning.y); applyView(); return; }
    if (!drawing) return;
    const p = pos(e); stroke(last, p); last = p;
  });
  const end = () => { drawing = false; panning = null; paintEdge(); };
  st.addEventListener("pointerup", end);
  st.addEventListener("pointercancel", end);
  st.addEventListener("wheel", (e) => {
    if (e.ctrlKey || e.metaKey) {            // 縮放
      e.preventDefault();
      zoom = Math.max(0.5, Math.min(8, zoom * (e.deltaY < 0 ? 1.15 : 0.87)));
      applyView();
      return;
    }
    e.preventDefault();
    const s = $("#maskSize");
    s.value = Math.max(4, Math.min(300, +s.value * (e.deltaY < 0 ? 1.15 : 0.87)));
    sizeCursor();
  }, { passive: false });
  $("#maskSize").oninput = sizeCursor;
  $("#maskTool").onclick = (e) => {
    const b = e.target.closest("button"); if (!b) return;
    tool = b.dataset.t;
    $$("#maskTool button").forEach((x) => x.classList.toggle("on", x === b));
  };
  $("#maskUndo").onclick = () => { if (undo.length) { ctx.putImageData(undo.pop(), 0, 0); paintEdge(); } };
  $("#maskClear").onclick = () => { snapshot(); ctx.clearRect(0, 0, draw.width, draw.height); paintEdge(); };
  $("#maskInvert").onclick = () => {
    snapshot();
    const t = document.createElement("canvas"); t.width = draw.width; t.height = draw.height;
    const c = t.getContext("2d");
    c.fillStyle = "#ff3b3b"; c.fillRect(0, 0, t.width, t.height);
    c.globalCompositeOperation = "destination-out"; c.drawImage(draw, 0, 0);
    ctx.globalCompositeOperation = "copy"; ctx.drawImage(t, 0, 0); ctx.globalCompositeOperation = "source-over";
    paintEdge();
  };
  $("#maskEdge").onclick = (e) => {
    edgeOn = !edgeOn;
    e.currentTarget.setAttribute("aria-pressed", String(edgeOn));
    e.currentTarget.classList.toggle("on", edgeOn);
    paintEdge();
  };
  document.addEventListener("keydown", (e) => {
    if ($("#maskModal").hidden) return;
    if (e.key === "z" && e.ctrlKey) { e.preventDefault(); $("#maskUndo").click(); }
    if (e.key === "[") { $("#maskSize").value = Math.max(4, +$("#maskSize").value - 10); sizeCursor(); }
    if (e.key === "]") { $("#maskSize").value = Math.min(300, +$("#maskSize").value + 10); sizeCursor(); }
    if (e.code === "Space") { spaceDown = true; e.preventDefault(); }
  });
  document.addEventListener("keyup", (e) => { if (e.code === "Space") spaceDown = false; });
  window.addEventListener("resize", () => { if (!$("#maskModal").hidden && img) { fit(); paintEdge(); } });
  $("#maskDone").onclick = finish;
}

async function finish() {
  const data = ctx.getImageData(0, 0, draw.width, draw.height);
  // 每個像素都看：小筆刷點一下也算；順便把遮罩佔整張圖的比例算出來（生成頁據此決定要不要自動掛一致性 LoRA）
  let filled = 0;
  for (let i = 3; i < data.data.length; i += 4) if (data.data[i] > 0) filled++;
  if (!filled) return toast("還沒有塗任何區域", "err");
  const coverage = filled / Math.max(1, data.data.length / 4);
  keep.set(img.dataset.name, data);
  const out = document.createElement("canvas"); out.width = draw.width; out.height = draw.height;
  const c = out.getContext("2d");
  c.fillStyle = "#fff"; c.fillRect(0, 0, out.width, out.height);
  c.globalCompositeOperation = "destination-in"; c.drawImage(draw, 0, 0);
  c.globalCompositeOperation = "destination-over"; c.fillStyle = "#000"; c.fillRect(0, 0, out.width, out.height);
  const blob = await new Promise((r) => out.toBlob(r, "image/png"));
  try {
    const m = await uploadFile(new File([blob], "mask.png", { type: "image/png" }), "mask");
    m.coverage = coverage;   // 0～1：遮罩佔整張圖的比例（給生成頁判斷要不要自動掛一致性 LoRA）
    closeModal("#maskModal");
    onDone && onDone(m);
  } catch (e) {
    toast("遮罩上傳失敗：" + e.message, "err");
  }
}

init();
