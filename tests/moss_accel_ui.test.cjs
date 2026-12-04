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
  assert.deepEqual(t.map((x) => x.id), ['a2r3000', 'a2r6000', 'no1', 'realism']);
  const hit = (name) => t.filter((x) => x.re.test(name)).map((x) => x.id);
  assert.deepEqual(hit('moss\\Excellent-Loras\\真漫转换\\漫转真Moss_SFT_Edit_A2R_v1_000003000.safetensors'), ['a2r3000']);
  assert.deepEqual(hit('moss\\Excellent-Loras\\真漫转换\\Moss_SFT_Edit_A2R_v1_000006000.safetensors'), ['a2r6000']);
  assert.deepEqual(hit('moss\\Excellent-Loras\\真漫转换\\NO1.anime2real.safetensors'), ['no1']);
  assert.deepEqual(hit('moss\\moss_realism_transform.safetensors'), ['realism']);
  // 不要誤認：加速 LoRA、通用編輯 LoRA、Qwen 的 Anime2Real
  assert.deepEqual(hit('moss\\moss_edit_chinoll.safetensors'), []);
  assert.deepEqual(hit('moss\\moss_speed_dmd_lodestones.safetensors'), []);
  assert.deepEqual(hit('qwen21\\Anime2Real _Alpha.safetensors'), []);
  // 觸發詞與強度
  const seg = (id) => src.slice(src.indexOf(`id: "${id}"`), src.indexOf(`id: "${id}"`) + 320);
  assert.match(seg('a2r3000'), /trigger: "A2R"/);
  assert.match(seg('a2r6000'), /trigger: "A2R"/);
  assert.match(seg('no1'), /trigger: ""/);
  assert.match(seg('realism'), /trigger: "transform to realism"/);
  for (const id of ['a2r3000', 'a2r6000', 'no1', 'realism']) assert.match(seg(id), /strength: 0\.8/);
});

test('漫改真人接線：下拉、自動開「照指令改圖」、取消時一併收掉', () => {
  assert.match(src, /F\("mossA2R"\)\.onchange = \(e\) => setMossA2R\(e\.target\.value\);/);
  assert.match(src, /if \(!F\("mossEdit"\)\.checked\) setMossEdit\(true\);/);
  assert.match(src, /if \(!on\) S\.loras = S\.loras\.filter\(\(x\) => !MOSS_A2R\.some\(\(a\) => a\.is\(x\.name\)\)\);/);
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
