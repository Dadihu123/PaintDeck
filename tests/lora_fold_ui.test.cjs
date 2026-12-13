// LoRA 卡匣：不同底模的 LoRA 不再佔位顯示（2026-12-04 使用者要的）。
// 卡匣只畫目前底模能用的；其餘收在標題旁的摺疊區（點一下才展開、展開時照樣劃掉），
// 而 S.loras 一律保持完整——切回那個底模時 mismatch 變 false，同一筆就自己回到卡匣。
// 這裡直接從原始碼比對（不執行整份 gen.js，也不需要 DOM），跟 moss_accel_ui.test.cjs 同一個寫法。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (rel) => fs.readFileSync(path.join(__dirname, "../" + rel), "utf8").replace(/\r\n/g, "\n");  // CRLF 工作區（autocrlf）也要能比對
const src = read("ui/js/gen.js");
const html = read("ui/index.html");
const css = read("ui/css/app.css");

/** renderLoras() 的函式本體：從宣告到行首那個結尾的 }（裡面的 rowOf 是 `  };`，不會提早結束） */
function renderLorasBody() {
  const at = src.indexOf("function renderLoras()");
  assert.ok(at > 0, "找不到 renderLoras()");
  const end = src.indexOf("\n}\n", at);
  assert.ok(end > at, "renderLoras() 沒有結尾");
  return src.slice(at, end);
}

test('renderLoras：渲染前先把 LoRA 分成能用／要收起兩堆，卡匣只畫能用的', () => {
  const body = renderLorasBody();
  // 渲染前就有 !mismatch 的分流：mismatch 的一律進 folded，不進 canUse
  assert.match(body, /S\.loras\.forEach\(\(l, i\) => \(mismatch\(l\) \? folded : canUse\)\.push\(\{ l, i \}\)\)/);
  // 卡匣只放 canUse
  assert.match(body, /for \(const \{ l, i \} of canUse\) box\.append\(rowOf\(l, i\)\)/);
  // 收起的那堆只有在展開時才畫，而且畫的是同一種 .lora-item 卡
  assert.match(src, /if \(n && loraFoldOpen\) for \(const \{ l, i \} of folded\) stack\.append\(rowOf\(l, i\)\)/);
});

test('S.loras 保持完整：渲染時不 reassign、不過濾、不 splice 掉不適用的', () => {
  const body = renderLorasBody();
  assert.doesNotMatch(body, /S\.loras\s*=(?!=)/, "不能把 S.loras 換成過濾後的陣列（切回底模要靠它復活）");
  assert.doesNotMatch(body, /S\.loras\.(filter|map|slice|flatMap|push|pop|shift|unshift|sort|reverse)\(/, "渲染時不能改動 S.loras");
  // ✕ 移除是使用者自己按的：整個 renderLoras 只有這一個 splice，而且用原本在 S.loras 的索引 i
  assert.equal((body.match(/S\.loras\.splice/g) || []).length, 1, "只有 ✕ 按鈕會 splice");
  const lx = body.split("\n").find((line) => line.includes("S.loras.splice"));
  assert.match(lx, /class: "icon lx"/);
  assert.match(lx, /S\.loras\.splice\(i, 1\)/);
});

test('卡匣標題旁有被收起的數量，點一下才展開摺疊區', () => {
  // 標題那顆按鈕：接 aria-controls／aria-expanded，預設藏著（沒有不適用的就不出現）
  assert.match(html, /<button class="act lora-fold" id="loraFold" type="button" aria-controls="loraFoldWrap" aria-expanded="false"[^>]* hidden>/);
  assert.match(html, /<div id="loraFoldWrap" class="lora-fold-box" hidden>/);
  assert.match(html, /<div id="loraFoldStack" class="lora-stack"><\/div>/);
  // 在標題「LoRA 卡匣」那一列，而且排在「＋插入」前面
  assert.match(html, /data-silk="CART">LoRA 卡匣<button class="act lora-fold"[\s\S]{0,600}?<button class="act" id="addLora"/);
  // 按鈕綁在 init：切換展開狀態再重畫
  assert.match(src, /F\("loraFold"\)\.onclick = \(\) => \{ loraFoldOpen = !loraFoldOpen; renderLoras\(\); \};/);
  // 數量＝folded.length，就寫在標題那顆按鈕上
  assert.match(src, /btn\.textContent = n \? `（\$\{n\} 個不適用）` : "";/);
  assert.match(src, /btn\.setAttribute\("aria-expanded", n && loraFoldOpen \? "true" : "false"\);/);
  assert.match(src, /if \(wrap\) wrap\.hidden = !\(n && loraFoldOpen\);/);
});

test('展開的卡片沿用 .lora-item：照樣劃掉、半透明', () => {
  assert.match(css, /\.lora-item\.mismatch \.nm \{ text-decoration: line-through; \}/);
  assert.match(css, /\.lora-item\.off \{ opacity: \.55; \}/);
  const body = renderLorasBody();
  assert.match(body, /\(l\.enabled && !bad \? "" : " off"\) \+ \(bad \? " mismatch" : ""\)/);
});

test('不再重複提示：切底模的 toast 拿掉，送出過濾與選擇器家族照舊', () => {
  // 「清單裡有 N 個 LoRA 不適用」那句不再跳（數量已經在標題上）
  assert.doesNotMatch(src, /清單裡有 \$\{off\} 個 LoRA 不適用/);
  assert.match(src, /if \(\(S\.family && S\.family !== f\) \|\| wfChanged\) renderLoras\(\);/);
  // 送出時照舊只帶可用的（後端只收這些）
  assert.match(src, /loras: S\.loras\.filter\(\(l\) => l\.enabled && !mismatch\(l\)\)\.map\(loraParams\)/);
  // 選擇器只列能用的：pickerFam 沒被改
  assert.match(src, /const pickerFam = \(\) => \(fam\(\) !== "custom" \? fam\(\) : wfFam\(\) \? \(l\) => !l\.family \|\| l\.family === "other" \|\| l\.family === wfFam\(\) : null\);/);
  // 觸發詞也只收能用的
  assert.match(src, /for \(const l of S\.loras\) if \(l\.enabled && !mismatch\(l\)\)/);
});

test('主模型強度保留完整範圍，SDXL 另外保留單獨設定的 CLIP 權重', () => {
  const source = src.match(/function loraParams\([\s\S]*?\n\}/)[0];
  const params = family => new Function('fam', `${source}\nreturn loraParams;`)(() => family);
  const lora = { name: 'synthetic', strength: -8, strength_clip: 0, enabled: true };
  assert.deepEqual(params('anima')(lora), { name: 'synthetic', strength: -8 });
  assert.deepEqual(params('sdxl')(lora), { name: 'synthetic', strength: -8, strength_clip: 0 });
});
