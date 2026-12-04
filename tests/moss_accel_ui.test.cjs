// MOSS 加速分檔（2026-12-03）：四檔加速 LoRA 的比對規則要能認出真實檔名，而且不能互相誤判。
// 這裡直接從 gen.js 原始碼抽出 MOSS_ACCEL 的 id／re，拿真實檔名比對（不執行整個 gen.js，不需要 DOM）。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const src = fs.readFileSync(path.join(__dirname, '../ui/js/gen.js'), 'utf8');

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
  const refs = fs.readFileSync(path.join(__dirname, '../ui/js/refs.js'), 'utf8');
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
  assert.match(editFn, /S\.loras = S\.loras\.filter\(\(x\) => !MOSS_A2R\.some\(\(a\) => a\.is\(x\.name\)\) && !MOSS_CHARREF\.is\(x\.name\)\);/);
  assert.match(editFn, /if \(F\("mossTask"\)\) F\("mossTask"\)\.value = ""/);
  assert.match(src, /addPromptWord\(pick\.trigger\)/);
  const html = fs.readFileSync(path.join(__dirname, '../ui/index.html'), 'utf8');
  assert.match(html, /id="mossA2RRow"/);
  assert.match(html, /id="mossA2R"/);
});

test('MOSS 姿勢控制放開到圖生圖（前端入口＋後端校驗＋圖結構）', () => {
  assert.match(src, /const mossCtl = fam\(\) === "moss" && \(S\.mode === "txt2img" \|\| S\.mode === "img2img"\)/);
  const api = fs.readFileSync(path.join(__dirname, '../src-tauri/src/server/api_gen.rs'), 'utf8');
  assert.match(api, /families::MOSS => mode == "txt2img" \|\| \(mode == "img2img" && moss_adapter\)/);
  assert.match(api, /let moss_adapter = p/);
  const g = fs.readFileSync(path.join(__dirname, '../src-tauri/src/graphs.rs'), 'utf8');
  assert.match(g, /if g\.moss\(\) && moss_control_adapter\(p\)\.is_some\(\) \{/);
});

test('換人／換衣：範本指向第1／第2張，角色參考 LoRA 有對照，編輯版面可選', () => {
  // 範本文字（會塞進提示詞，用「第N張」指參考圖）
  assert.match(src, /prompt: "把第1張的人物換成第2張的人物/);
  assert.match(src, /prompt: "把第2張的衣服穿到第1張的人身上/);
  // 角色參考 LoRA：只認 moss_image_charref
  const m = src.match(/MOSS_CHARREF = listed\(\{ re: \/(.+?)\/i/);
  assert.ok(m, 'MOSS_CHARREF 要有比對規則');
  const re = new RegExp(m[1], 'i');
  assert.ok(re.test('moss\\Excellent-Loras\\EDIT\\moss_image_charref_v2.safetensors'));
  assert.ok(!re.test('moss\\moss_edit_chinoll.safetensors'));
  // 編輯版面：不再是寫死 auto
  assert.match(src, /p\.moss_edit = F\("mossEditFmt"\)\.value \|\| "auto"/);
  assert.match(src, /"longEdge", "mossTask", "mossEditFmt"\]/);
  // 取消「照指令改圖」時把換人／換衣選單也歸零
  const html = fs.readFileSync(path.join(__dirname, '../ui/index.html'), 'utf8');
  for (const id of ['mossTaskRow', 'mossTask', 'mossEditFmtRow', 'mossEditFmt', 'mossTaskInfo']) {
    assert.ok(html.includes(`id="${id}"`), id);
  }
  assert.match(html, /<option value="ai-toolkit \(kv_cache off\)">/);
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
  assert.match(src, /typeof l\.strength === "number" \? l\.strength : pick\.strength/);
  assert.match(src, /typeof l\.strength === "number" \? l\.strength : MOSS_CHARREF\.strength/);
});

test('MOSS 子導航：只在 MOSS 圖生圖出現，選了子模式只顯示對應參數', () => {
  const html = fs.readFileSync(path.join(__dirname, '../ui/index.html'), 'utf8');
  assert.ok(html.includes('id="mossSubSeg"'), '子導航容器');
  for (const k of ['plain', 'a2r', 'character', 'outfit', 'pose']) {
    assert.ok(html.includes(`data-moss="${k}"`), `子模式 ${k}`);
  }
  // 只在 MOSS＋圖生圖出現；三列依子模式切換
  assert.match(src, /F\("mossSubSeg"\)\.hidden = !mossImg;/);
  assert.match(src, /F\("mossEditRow"\)\.hidden = !mossImg \|\| sub === "pose";/);
  assert.match(src, /F\("mossA2RRow"\)\.hidden = !mossImg \|\| sub !== "a2r";/);
  assert.match(src, /F\("mossTaskRow"\)\.hidden = !mossImg \|\| !\(sub === "character" \|\| sub === "outfit"\);/);
  // 姿勢：開構圖控制、收掉編輯編碼；一般改圖：全關
  assert.match(src, /if \(F\("ctrlOn"\)\) F\("ctrlOn"\)\.checked = true;/);
  assert.match(src, /else if \(id === "plain"\) \{/);
  assert.match(src, /\$\$\("#mossSubSeg button"\)\.forEach\(\(b\) => \{ b\.onclick = \(\) => setMossSub\(b\.dataset\.moss\); \}\);/);
});
