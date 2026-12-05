// MOSS 加速分檔（2026-12-03）：四檔加速 LoRA 的比對規則要能認出真實檔名，而且不能互相誤判。
// 這裡直接從 gen.js 原始碼抽出 MOSS_ACCEL 的 id／re，拿真實檔名比對（不執行整個 gen.js，不需要 DOM）。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (rel) => fs.readFileSync(path.join(__dirname, "../" + rel), "utf8").replace(/\r\n/g, "\n");  // CRLF 工作區（autocrlf）也要能比對
const src = read("ui/js/gen.js");

function table(name = 'MOSS_ACCEL') {
  const start = src.indexOf(`const ${name} = [`);
  const block = src.slice(start, src.indexOf('].map(', start));
  const out = [];
  for (const m of block.matchAll(/\{ id: "([^"]+)",[\s\S]*?re: \/(.+?)\/i \}/g)) {
    out.push({ id: m[1], re: new RegExp(m[2], 'i') });
  }
  return out;
}

test('四檔加速都在，步數對得上', () => {
  const t = table();
  assert.deepEqual(t.map((x) => x.id), ['4', '8', '10', '16']);
  for (const [id, steps] of [['4', '4'], ['8', '8'], ['10', '10'], ['16', '16']]) {
    const seg = src.slice(src.indexOf(`id: "${id}"`), src.indexOf(`id: "${id}"`) + 200);
    assert.match(seg, new RegExp(`steps: ${steps}\\b`), `${id} 步`);
  }
});

test('真實檔名各自命中正確的一檔，不會互相誤判', () => {
  const t = table();
  const hit = (name) => t.filter((x) => x.re.test(name)).map((x) => x.id);
  assert.deepEqual(hit('moss_image_sft_4step_v2.0.safetensors'), ['4']);
  assert.deepEqual(hit('lodestones-8-steps-dmd2-lora.safetensors'), ['8']);
  assert.deepEqual(hit('moss_speed_dmd_lodestones.safetensors'), ['10']);
  assert.deepEqual(hit('MOSS-Image-16step-cfg1-BF16.safetensors'), ['16']);
  // 帶子資料夾的完整名稱也要認得
  assert.deepEqual(hit('moss\\Excellent-Loras\\加速LoRA\\moss_image_sft_4step_v2.0.safetensors'), ['4']);
  assert.deepEqual(hit('moss\\Excellent-Loras\\加速LoRA\\MOSS-Image-16step-cfg1-BF16.safetensors'), ['16']);
  // 不是加速 LoRA 的不要被誤認
  assert.deepEqual(hit('moss\\moss_edit_chinoll.safetensors'), []);
  assert.deepEqual(hit('moss\\Excellent-Loras\\真漫转换\\Moss_SFT_Edit_A2R_v1_000006000.safetensors'), []);
});

test('MOSS 多參考：上限 4、提示詞用「第N張」', () => {
  const refs = read("ui/js/refs.js");
  assert.match(refs, /family === "moss"\) return 4;/);
  assert.match(refs, /if \(f === "moss"\) return `第\$\{i \+ 1\}張`;/);
  assert.match(refs, /第\(\\d\+\)張/g);
});

test('漫改真人：四條 A2R／寫實 LoRA 的比對規則與觸發詞', () => {
  const t = table('MOSS_A2R');
  assert.deepEqual(t.map((x) => x.id), ['a2r6000', 'no1', 'realism'], '3000 步那條效果太差已移除');
  const hit = (name) => t.filter((x) => x.re.test(name)).map((x) => x.id);
  // 3000 步那條已移除：同一個檔名不該再命中任何一條
  assert.deepEqual(hit('moss\\Excellent-Loras\\真漫转换\\漫转真Moss_SFT_Edit_A2R_v1_000003000.safetensors'), []);
  assert.deepEqual(hit('moss\\Excellent-Loras\\真漫转换\\Moss_SFT_Edit_A2R_v1_000006000.safetensors'), ['a2r6000']);
  assert.deepEqual(hit('moss\\Excellent-Loras\\真漫转换\\NO1.anime2real.safetensors'), ['no1']);
  assert.deepEqual(hit('moss\\moss_realism_transform.safetensors'), ['realism']);
  // 不要誤認：加速 LoRA、通用編輯 LoRA、Qwen 的 Anime2Real
  assert.deepEqual(hit('moss\\moss_edit_chinoll.safetensors'), []);
  assert.deepEqual(hit('moss\\moss_speed_dmd_lodestones.safetensors'), []);
  assert.deepEqual(hit('qwen21\\Anime2Real _Alpha.safetensors'), []);
  // 觸發詞與強度
  const seg = (id) => src.slice(src.indexOf(`id: "${id}"`), src.indexOf(`id: "${id}"`) + 320);
  assert.match(seg('a2r6000'), /trigger: "A2R"/);
  assert.match(seg('no1'), /trigger: ""/);
  assert.match(seg('realism'), /trigger: "transform to realism"/);
  // 工作流實測值：A2R／Realism 都用 1.0（MOSS-Image-动漫转真实流、Realism transform.png 內嵌流程）
  for (const id of ['a2r6000', 'no1', 'realism']) assert.match(seg(id), /strength: 1\.0/);
});

test('漫改真人接線：下拉、自動開「照指令改圖」、取消時一併收掉', () => {
  assert.match(src, /F\("mossA2R"\)\.onchange = \(e\) => setMossA2R\(e\.target\.value\);/);
  assert.match(src, /if \(!F\("mossEdit"\)\.checked\) setMossEdit\(true\);/);
  // 取消「照指令改圖」時：A2R 與 charref 一起收掉、換人／換衣下拉歸零（只看函式片段，失敗時不要把整個檔印出來）
  const editFn = src.slice(src.indexOf('function setMossEdit'), src.indexOf('// MOSS 去色帶'));
  assert.match(editFn, /if \(!on\) S\.loras = S\.loras\.filter\(\(x\) => !MOSS_A2R\.some\(\(a\) => a\.is\(x\.name\)\)\);/);
  assert.match(src, /addPromptWord\(item\.trigger\)/);
  const html = read("ui/index.html");
  assert.match(html, /id="mossA2RRow"/);
  assert.match(html, /id="mossA2R"/);
});





test('修正：加速關閉回 25 步／CFG 3、照指令改圖把重繪設 1、MOSS 圖生圖送 refs、拖曳改委派', () => {
  // 1) 關加速 → 回到官方預設，不再記住上一次的值
  assert.match(src, /F\("steps"\)\.value = MOSS_STEPS_NORMAL;\n    F\("cfg"\)\.value = 3;/);
  assert.doesNotMatch(src, /fastPrevSteps/);
  // 2) 開「照指令改圖」→ denoise 1；關掉且還是 1 → 回 0.6
  assert.match(src, /if \(on\) \{\n    F\("denoise"\)\.value = 1;/);
  assert.match(src, /else if \(\+F\("denoise"\)\.value >= 0\.999\) \{\n    F\("denoise"\)\.value = 0\.6;/);
  // 8) MOSS 圖生圖要把 refs 送出去（不然第 2 張永遠到不了後端）
  assert.match(src, /if \(fam\(\) === "moss" && refs\.get\(\)\.length > 1\) \{/);
  // 7) 拖曳改成 document 委派，且不重複走 makeDrop
  assert.match(src, /e\.target\.closest\?\.\("#initDrop"\)/);
  assert.doesNotMatch(src, /makeDrop\(F\("initDrop"\)/);
  // 強度以 LoRA 頁的預設值優先
  assert.match(src, /typeof l\.strength === "number" \? l\.strength : item\.strength/);
});

test('MOSS 子導航：兩顆、排在任務鈕後面、只在 MOSS 圖生圖出現', () => {
  const html = read("ui/index.html");
  assert.ok(html.includes('id="mossSubSeg"'));
  assert.deepEqual(html.match(/data-moss="(\w+)"/g), ['data-moss="plain"', 'data-moss="edit"', 'data-moss="a2r"'], '一般／照指令／漫改真人（換人／換衣／姿勢已移除）');
  const order = ['id="modeSeg"', 'id="stageTasksBtn"', 'id="mossSubSeg"'].map((k) => html.indexOf(k));
  assert.ok(order[0] < order[1] && order[1] < order[2], '任務鈕要在子導航前面（不獨占一列）');
  assert.match(src, /F\("mossSubSeg"\)\.hidden = !mossImg;/);
  assert.match(src, /F\("mossA2RRow"\)\.hidden = !mossImg \|\| sub !== "a2r";/);
  assert.doesNotMatch(src, /mossTaskRow|function setMossTask|syncMossTask|MOSS_CHARREF/);
  // 照指令改圖要能被記住（這次的實測就是重啟後它被重置，參考圖根本沒進條件）
  assert.match(src, /"longEdge", "mossEditFmt", "mossEdit"\]/);
  assert.match(src, /if \(F\("mossEdit"\)\.checked && fam\(\) === "moss"\) ensureEditLora\(\);/);
  assert.match(src, /function ensureEditLora\(\)/);
  // Tauri：拖放要交給網頁（否則 HTML5 drop 永遠收不到）
  const mainRs = read("src-tauri/src/main.rs");
  assert.match(mainRs, /\.disable_drag_drop_handler\(\)/);
});

test('原圖／結果對照滑桿：接線與顯示條件', () => {
  const html = read("ui/index.html");
  for (const id of ['cmpBtn', 'cmp', 'cmpImg', 'cmpBar']) assert.ok(html.includes(`id="${id}"`), id);
  assert.match(src, /F\("cmpBtn"\)\.onclick = \(\) => cmpSet\(F\("cmp"\)\.hidden\);/);
  assert.match(src, /F\("cmp"\)\.hidden = !ok;/);
  assert.match(src, /F\("cmpBtn"\)\.hidden = S\.mode !== "img2img";/);
  // 拖曳與鍵盤
  assert.match(src, /F\("cmpBar"\)\.addEventListener\("pointerdown"/);
  assert.match(src, /e\.key === "ArrowLeft"/);
  const css = read("ui/css/app.css");
  assert.match(css, /\.cmp img \{[^}]*clip-path: inset\(0 calc\(100% - var\(--cmp, 50%\)\) 0 0\)/);
  // 迴歸：這張圖也是 .win img 的子孫，被 display:none 吃過一次（只剩滑桿、沒有疊圖）
  assert.match(css, /\.cmp img \{[^}]*display: block;/);
  // 開對照要切到結果視圖（輸入圖視圖下 #viewImg 是 visibility:hidden，會變成原圖比原圖）
  assert.match(src, /if \(!F\("initDrop"\)\.hidden\) F\("viewSrc"\)\.querySelector\('\[data-v="result"\]'\)\?\.click\(\);/);
});

test('漫改真人：只掛自己那條 LoRA（拿掉 chinoll）＋照工作流套取樣參數', () => {
  const fn = src.slice(src.indexOf('function setMossA2R('), src.indexOf('function syncA2R('));
  // 掛 A2R 時把通用編輯 LoRA 一起濾掉（參考工作流只有一條 LoRA，兩條會打架、版面還會被猜錯）
  assert.match(fn, /S\.loras = S\.loras\.filter\(\(x\) => !MOSS_A2R\.some\(\(a\) => a\.is\(x\.name\)\) && !MOSS_EDIT\.is\(x\.name\)\);/);
  // 取樣參數照工作流，並把加速 LoRA 拿掉（CFG 1 會讓轉寫實失效）
  assert.match(fn, /if \(accelCur\(\)\) \{/);
  assert.match(fn, /S\.loras = S\.loras\.filter\(\(x\) => !accelOf\(x\.name\)\);/);
  assert.match(fn, /if \(item\.steps\) F\("steps"\)\.value = item\.steps;/);
  // 版面：ai-toolkit（auto 時才改）
  assert.match(fn, /F\("mossEditFmt"\)\.value === "auto"\) F\("mossEditFmt"\)\.value = "ai-toolkit"/);
  // 互斥整理：有 Realism／A2R 就不留 chinoll、不吃加速 LoRA、重繪拉回 1
  const san = src.slice(src.indexOf('function sanitizeMossLoras('), src.indexOf('function syncMossSub('));
  assert.match(san, /S\.loras = S\.loras\.filter\(\(x\) => !MOSS_EDIT\.is\(x\.name\)\);/);
  assert.match(san, /if \(accelCur\(\)\) \{/);
  assert.match(san, /F\("denoise"\)\.value = 1;/);
  // 三個工作流的實測參數
  const seg = (id) => src.slice(src.indexOf(`id: "${id}"`), src.indexOf(`id: "${id}"`) + 320);
  assert.match(seg('a2r6000'), /steps: 25, cfg: 3, sampler: "euler", scheduler: "simple"/);
  assert.match(seg('realism'), /steps: 40, cfg: 3, sampler: "euler", scheduler: "simple"/);
});

test('關加速時：掛了漫改真人就回它的工作流步數（Realism 40），沒有才回模型預設 25', () => {
  const fn = src.slice(src.indexOf('function setMossAccel('), src.indexOf('// 下拉與狀態同步'));
  assert.match(fn, /const task = a2rCur\(\);/);
  assert.match(fn, /F\("steps"\)\.value = task\.steps;/);
  assert.match(fn, /pick\("scheduler", task\.scheduler\);/);
  assert.match(fn, /F\("steps"\)\.value = MOSS_STEPS_NORMAL;/);
  // 後端：加速 LoRA 一律排最後
  const g = fs.readFileSync(path.join(__dirname, '../src-tauri/src/graphs.rs'), 'utf8');
  assert.match(g, /fn is_speed_lora\(l: &Value\) -> bool/);
  assert.match(g, /let \(slow, speed\): \(Vec<&Value>, Vec<&Value>\) = ls\.iter\(\)\.partition\(\|l\| !is_speed_lora\(l\)\);/);
  assert.match(g, /for l in slow\.into_iter\(\)\.chain\(speed\)/);
  assert.match(g, /fn speed_lora_always_last\(\)/);
});

test('切換漫改真人時：觸發詞與下拉同步不會被渲染錯誤吃掉', () => {
  const fn = src.slice(src.indexOf('function setMossA2R('), src.indexOf('function syncA2R('));
  const iRender = fn.indexOf('safeRenderLoras()');
  const iWord = fn.indexOf('addPromptWord(item.trigger)');
  const iSync = fn.lastIndexOf('syncA2R(); save();');   // 函式裡前面「取消」分支也有一處，取最後一個
  assert.ok(iRender > 0 && iWord > iRender && iSync > iWord, '順序要是 渲染 → 觸發詞 → 同步/存檔');
  assert.match(src, /function safeRenderLoras\(\)/);
  assert.match(src, /window\.addEventListener\("error", \(e\) => surfaceError\(e\.message\)\)/);
});

test('區域變數不准遮住全域函式（pick／el／api／toast…）', () => {
  // 這類遮蔽不會被 node --check 抓到，只有執行到那一行才炸（pick is not a function）
  // 只檢查「模組層級是 function 宣告」的名字；save／num／fam 是模組層級的 const（本身就是全域）
  const globals = ["pick", "renderLoras", "syncA2R", "syncAccel", "setMode"];
  for (const g of globals) {
    assert.doesNotMatch(src, new RegExp(`const ${g} = `), `區域變數 ${g} 會遮住全域函式`);
    assert.doesNotMatch(src, new RegExp(`let ${g} = `), `區域變數 ${g} 會遮住全域函式`);
  }
  assert.match(src, /pick\("scheduler", item\.scheduler\)/);
  assert.match(src, /if \(!item\) \{/);
});

test('下載完成後要把「選中的檔案」標成已安裝（卡片才會變已安裝）', () => {
  const hub = fs.readFileSync(path.join(__dirname, '../ui/js/hub.js'), 'utf8');
  assert.match(hub, /c\.pendingFile = f;/);
  assert.match(hub, /if \(c\.pendingFile\) c\.pendingFile\.installed = true;/);
  assert.match(hub, /c\.ver\.installed_partial = got > 0 && got < fs\.length;/);
});
