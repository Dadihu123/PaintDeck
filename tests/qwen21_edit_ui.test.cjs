// Qwen 2.1 編輯品質（2026-12-06）：照參考工作流「Qwen-image21-功能流」「Viggle Turbo 6 步」補的三件事
//   1) 尺寸一律 32 的倍數（他們用 SimpleMath+ round(a/32)*32 就是這個原因）
//   2) 蒸餾 LoRA（4/5/6/8 步）要配自己的步數與 CFG 1
//   3) 一致性 LoRA（零位移）與遮罩手感：羽化筆刷、邊緣預覽、縮放平移
// 這裡直接讀原始碼比對（不執行整份 gen.js／mask.js，也不需要 DOM），跟 moss_accel_ui.test.cjs 同一種寫法。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (rel) => fs.readFileSync(path.join(__dirname, "../" + rel), "utf8").replace(/\r\n/g, "\n");
const gen = read("ui/js/gen.js");
const mask = read("ui/js/mask.js");
const html = read("ui/index.html");
const css = read("ui/css/app.css");

test('尺寸一律對齊 32：Qwen 2.1／MiniMax 是 32 步進，手打的寬高也會被拉正', () => {
  assert.match(gen, /const geoStep = \(\) => \(fam\(\) === "qwen21" \|\| fam\(\) === "mmimage" \? 32 : 16\);/);
  // 寬高：change 時對齊（畫面上寫的＝實際送出的）
  assert.match(gen, /\["width", "height"\]\.forEach\(\(id\) => F\(id\)\.addEventListener\("change", \(\) => \{ snapSizes\(\); save\(\); \}\)\);/);
  assert.match(gen, /const v = Math\.min\(2048, Math\.max\(st \* 8, Math\.round\(\(\+e\.value \|\| st \* 32\) \/ st\) \* st\)\);/);
  // 擴圖四邊、擴圖快速鍵也照家族步進（以前固定 8）
  assert.match(gen, /const rnd = \(v\) => Math\.ceil\(Math\.max\(0, v\) \/ st\) \* st;/);
  assert.match(gen, /function snapOutpaint\(\) \{[\s\S]{0,400}?Math\.round\(Math\.max\(0, \+e\.value \|\| 0\) \/ st\) \* st/);
  assert.doesNotMatch(gen, /const r8 = \(v\) => Math\.ceil\(Math\.max\(0, v\) \/ 8\) \* 8;/, "擴圖不該再固定對到 8");
  // 換家族時一起對齊
  assert.match(gen, /snapSizes\(\);   \/\/ Qwen 2\.1 是 32 步進/);
});

test('蒸餾 LoRA 有自己的步數與 CFG（官方 8、p_qwen 8／5、Viggle 4／6）', () => {
  const block = gen.slice(gen.indexOf("const QWEN21_DISTILL = ["), gen.indexOf("];", gen.indexOf("const QWEN21_DISTILL = [")) + 2);
  const rows = [...block.matchAll(/\{ id: "([^"]+)", label: "[^"]*", steps: (\d+), cfg: ([\d.]+)/g)].map((m) => [+m[2], +m[3], m[1]]);
  assert.deepEqual(rows.map((r) => r[2]), ["official8", "p8", "p5", "viggle4", "viggle6"]);
  assert.deepEqual(rows.map((r) => r[0]), [8, 8, 5, 4, 6], "步數要跟 LoRA 對得上");
  assert.ok(rows.every((r) => r[1] === 1), "蒸餾 LoRA 一律 CFG 1");
  // 選一檔：先清掉其他蒸餾 LoRA，再掛這一檔、改步數／CFG
  assert.match(gen, /S\.loras = S\.loras\.filter\(\(x\) => !distillOf\(x\.name\)\);/);
  assert.match(gen, /F\("steps"\)\.value = item\.steps;/);
  assert.match(gen, /F\("cfg"\)\.value = item\.cfg;/);
  // 關掉＝回模型預設；模型預設也要看蒸餾 LoRA
  assert.match(gen, /const d = distillCur\(\);/);
  assert.match(gen, /F\("steps"\)\.value = isOfficialTurbo\(\) \? 8 : isTurboModel\(\) \? 6 : d \? d\.steps : 25;/);
});

test('一致性 LoRA（零位移）可以一鍵開關，沒裝時說清楚要放哪裡', () => {
  assert.match(gen, /const CONSIST_RE = \/consisten\|一致\|无位移\|無位移\/i;/);
  assert.match(gen, /function setQwen21Consist\(on\) \{/);
  assert.match(gen, /S\.loras = S\.loras\.filter\(\(x\) => !consistOf\(x\.name\)\);/);
  assert.match(gen, /把檔名含 consistency 的 LoRA 放進 models\\\\loras\\\\qwen21 再試/);
  assert.match(gen, /F\("qwen21Consist"\)\.disabled = !cl;/);
  assert.match(html, /<input type="checkbox" id="qwen21Consist">/);
});

test('Qwen 2.1 那幾列只在他家的模型出現，並說明 32 對齊與 CFG 1', () => {
  assert.match(html, /id="qwen21DistillRow" hidden/);
  assert.match(html, /<select id="qwen21Distill"/);
  assert.match(html, /id="qwen21Note" hidden/);
  assert.match(gen, /rowD\.hidden = !q;/);
  assert.match(gen, /if \(\+F\("cfg"\)\.value <= 1\) bits\.push/);
  assert.match(gen, /CFG 1：負面提示詞不會生效/);
  assert.match(gen, /paintQwen21\(\);\n/);           // modelHint 會叫它
  assert.match(gen, /F\("qwen21Distill"\)\.onchange = \(e\) => setQwen21Distill\(e\.target\.value\);/);
});

test('遮罩編輯器：羽化筆刷＋邊緣預覽＋縮放平移（座標照 rect 換算，縮放後仍然準）', () => {
  assert.match(html, /<input type="range" id="maskSoft" min="0" max="100" step="10" value="0"/);
  assert.match(html, /<button class="akey sm" id="maskEdge" type="button" aria-pressed="false"/);
  assert.match(html, /<canvas id="maskEdgeCv"><\/canvas>/);
  // 羽化＝由外往內疊幾圈，核心那圈永遠實心
  assert.match(mask, /const RINGS = \[\[1, 0\.15\], \[0\.8, 0\.3\], \[0\.6, 0\.55\], \[0\.35, 1\]\];/);
  assert.match(mask, /ctx\.globalAlpha = Math\.min\(1, al === 1 \? 1 : al \* soft \* 2\);/);
  // 邊緣預覽：讀「遮罩擴張」「邊緣柔化」兩個值，8 方向位移近似 GrowMask ＋ canvas blur
  assert.match(mask, /const g = \+\(\$\("#ipGrow"\)\?\.value \|\| 0\);/);
  assert.match(mask, /const b = \+\(\$\("#ipBlur"\)\?\.value \|\| 0\);/);
  assert.match(mask, /c\.filter = b > 0 \? `blur\(\$\{b\}px\)` : "none";/);
  // 縮放／平移
  assert.match(mask, /if \(e\.ctrlKey \|\| e\.metaKey\) \{/);
  assert.match(mask, /e\.button === 2 \|\| \(e\.button === 0 && spaceDown\)/);
  assert.match(mask, /const k = draw\.width \/ Math\.max\(1, r\.width\);/);
  assert.match(mask, /function applyView\(\) \{/);
  assert.match(css, /#maskEdgeCv \{ pointer-events: none; opacity: \.85; \}/);
});

test('遮罩編輯器的 id 不能重複（自己踩過：按鈕和畫布都叫 maskEdge，$ 拿到按鈕、畫布永遠不顯示）', () => {
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]).filter((id) => id.startsWith("mask"));
  const seen = new Set(), dup = new Set();
  for (const id of ids) (seen.has(id) ? dup : seen).add(id);
  assert.deepEqual([...dup], []);
});

test('蒸餾 LoRA 帶排程種類（後端 params.sigmas → ManualSigmas），4/5/6/8 步各自對得上', () => {
  const block = gen.slice(gen.indexOf("const QWEN21_DISTILL = ["), gen.indexOf("];", gen.indexOf("const QWEN21_DISTILL = [")) + 2);
  const rows = [...block.matchAll(/\{ id: "([^"]+)", label: "[^"]*", steps: (\d+), cfg: ([\d.]+), sigmas: "([a-z0-9]+)"/g)];
  assert.deepEqual(rows.map((m) => [m[1], +m[2], +m[3], m[4]]), [
    ["official8", 8, 1, "official8"],
    ["p8", 8, 1, "official8"],
    ["p5", 5, 1, "viggle5"],
    ["viggle4", 4, 1, "viggle4"],
    ["viggle6", 6, 1, "viggle6"],
  ]);
  // 送出參數：Qwen 2.1／MiniMax 對齊 32、蒸餾排程、KV 快取
  assert.match(gen, /if \(fam\(\) === "qwen21" \|\| fam\(\) === "mmimage"\) p\.align = 32;/);
  assert.match(gen, /if \(d\) p\.sigmas = d\.sigmas;/);
  assert.match(gen, /p\.qwen_cache = \{ device, dtype \};/);
  assert.match(gen, /const \[device, dtype\] = cv\.split\("\|"\);/);
});

test('指令範本：換頭／換身／擴圖的觸發詞照參考工作流一字不動，掛得上就同時掛 LoRA', () => {
  assert.match(gen, /const QWEN21_ACTS = \[/);
  for (const word of ["head_swap:", "body_swap:", "Outpaint the image:", "Remove the watermarks", "2anime"]) {
    assert.ok(gen.includes(word), `缺觸發詞：${word}`);
  }
  assert.match(gen, /function setQwen21Act\(id\) \{/);
  assert.match(gen, /F\("prompt"\)\.value = act\.prompt;/);          // 套用＝把作者的觸發詞寫進提示詞
  assert.match(gen, /S\.loras\.push\(\{ name: l\.name, strength: 1, enabled: true/);
  assert.match(html, /<select id="qwen21Act"/);
  assert.match(html, /id="qwen21ActGo"/);
  assert.match(gen, /F\("qwen21ActGo"\)\.onclick = \(\) => setQwen21Act\(F\("qwen21Act"\)\.value\);/);
});

test('高分局部編輯的四個新旋鈕：重繪邊長、上下文、色彩對齊、遮罩畫給模型看', () => {
  assert.match(html, /<select id="ipSide"/);
  assert.match(html, /<input type="range" id="ipCtx"/);
  assert.match(html, /<input type="checkbox" id="ipColor" checked>/);
  assert.match(html, /<input type="checkbox" id="ipShowMask">/);
  // 有接到 collectParams（不然旋鈕只是好看的）
  assert.match(gen, /side: \+F\("ipSide"\)\.value, context: \+F\("ipCtx"\)\.value,/);
  assert.match(gen, /color_match: F\("ipColor"\)\.checked, show_mask: F\("ipShowMask"\)\.checked \};/);
  // 滑桿數值顯示與存檔清單
  assert.match(gen, /\["ipCtx", "ipCtxOut"\]/);
  assert.match(gen, /"ipSide", "ipCtx", "ipColor", "ipShowMask", "qwen21Cache", "qwen21Act",/);
});

test('換人向導：兩個圖槽、從圖庫挑、套用會排好兩張參考圖並掛 LoRA', () => {
  assert.match(html, /<div class="modal" id="swapModal" hidden>/);
  for (const id of ["swapPickBase", "swapPickSrc", "swapKind", "swapGo", "qwen21Swap"]) {
    assert.ok(html.includes(`id="${id}"`), `缺少 #${id}`);
  }
  assert.match(gen, /function openSwap\(\) \{/);
  assert.match(gen, /function takeSwap\(slot\) \{/);
  assert.match(gen, /pickFromGallery\(async \(rec\) => \{/);
  // 套用：image1 當主參考、image2 排第二，切到多圖參考的圖生圖，掛 LoRA＋寫指令
  assert.match(gen, /refs\.setPrimary\(swapPick\.base\);/);
  assert.match(gen, /refs\.add\(swapPick\.src, true, "person"\);/);
  assert.match(gen, /setMode\("img2img"\);/);
  assert.match(gen, /F\("prompt"\)\.value = act\.prompt;/);
  assert.match(gen, /F\("qwen21Swap"\)\.onclick = openSwap;/);
  assert.match(gen, /F\("swapGo"\)\.onclick = applySwap;/);
  // 底圖順便當輸入圖（預覽、重用參數才對得上）
  assert.match(gen, /S\.init = \{ \.\.\.swapPick\.base \};/);
});

test('擴圖：Qwen 2.1 先壓到 1MP 再補邊（params.outpaint.prep）', () => {
  assert.match(gen, /prep: fam\(\) === "qwen21" \? 1024 \* 1024 : 0 \};/);
  const rust = read("src-tauri/src/graphs.rs");
  assert.match(rust, /if prep >= 256\.0 \* 256\.0 \{/);
  assert.match(rust, /let \(pw, ph\) = fit_pixels\(ow, oh, prep, grid\);/);
  // 指令範本選「擴圖」要順便切到擴圖模式（不然補邊畫布不存在）
  assert.match(gen, /if \(act\.id === "outpaint" && S\.mode !== "outpaint"\) setMode\("outpaint"\);/);
});

test('側支 LoRA：Qwen 2.1 預設開、只給蒸餾 LoRA，後端走 AnimaLoraSide', () => {
  assert.match(html, /<input type="checkbox" id="qwen21Side" checked>/);
  assert.match(gen, /p\.side_lora = F\("qwen21Side"\)\.checked;/);
  // 三列（指令範本／KV 快取／側支）在切離 Qwen 2.1 時要一起藏起來
  assert.match(gen, /for \(const id of \["qwen21ActRow", "qwen21CacheRow", "qwen21SideRow"\]\) F\(id\)\.hidden = !q;/);
  const rust = read("src-tauri/src/graphs.rs");
  assert.match(rust, /fn is_distill_lora\(name: &str\) -> bool \{/);
  assert.match(rust, /m = if side && is_distill_lora\(lname\) \{/);
  assert.match(rust, /"AnimaLoraSide"/);
  const comfy = read("src-tauri/src/comfy.rs");
  assert.match(comfy, /async fn downgrade_missing_side_lora/);
  assert.match(comfy, /json!\("LoraLoaderModelOnly"\)/);
  // extras 節點：diffusers 格式走側支、其他格式與任何異常都退回合併
  const py = read("resources/extras/anima_comic_nodes/loraside.py");
  assert.match(py, /class AnimaLoraSide:/);
  assert.match(py, /def merge_lora\(model, lora_name, strength\):/);
  assert.ok(py.includes("不是 diffusers 格式，退回合併載入"));
});

test('遮罩覆蓋率：塗完回傳 coverage，小面積自動掛一致性 LoRA', () => {
  assert.match(mask, /const coverage = filled \/ Math\.max\(1, data\.data\.length \/ 4\);/);
  assert.match(mask, /m\.coverage = coverage;/);
  assert.match(gen, /function afterMask\(m\) \{/);
  assert.match(gen, /if \(cov == null \|\| cov >= 0\.3 \|\| fam\(\) !== "qwen21" \|\| F\("ipArea"\)\.value !== "masked"\) return;/);
  assert.match(gen, /mask\.open\(S\.init, afterMask\);/);
});

test('換人向導：圖庫／檔案／資產三條來源', () => {
  for (const id of ["swapFileBase", "swapFileSrc", "swapAssetBase", "swapAssetSrc", "swapAssets"]) {
    assert.ok(html.includes(`id="${id}"`), `缺少 #${id}`);
  }
  assert.match(gen, /async function takeSwapFile\(slot\) \{/);
  assert.match(gen, /async function browseSwapAssets\(slot\) \{/);
  assert.ok(gen.includes("/api/assets/${it.id}/to_input"), "要走資產庫的 to_input");
  assert.match(gen, /F\("swapAssetBase"\)\.onclick = \(\) => browseSwapAssets\("base"\);/);
});
