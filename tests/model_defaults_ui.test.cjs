// 模型自己的預設參數（2026-12-05）：切到這個模型時先套它，沒有的才照家族預設。
// 新下載的 checkpoint 不用每次手動調步數、CFG、取樣器、尺寸、高解析修復。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (rel) => fs.readFileSync(path.join(__dirname, '../' + rel), 'utf8').replace(/\r\n/g, '\n');
const gen = read('ui/js/gen.js');
const html = read('ui/index.html');

test('模型預設：切模型時先套自己的預設，沒有才走家族預設', () => {
  assert.match(gen, /const modelDefaultsMap = \(\) => app\.state\?\.settings\?\.model_defaults \|\| \{\};/);
  const i = gen.indexOf('function modelDefaults(');
  assert.ok(i > 0, 'gen.js 找不到 modelDefaults');
  const head = gen.slice(i, gen.indexOf('samplerSpecified = {};', i));
  assert.match(head, /const saved = useSaved \? modelDefaultsMap\(\)\[F\("model"\)\.value\] : null;/);
  assert.match(head, /if \(saved\) \{ applyModelDefaults\(saved\); modelHint\(\); return; \}/);
});

test('模型預設：可存可清，走 /api/models/defaults', () => {
  assert.match(gen, /api\("\/api\/models\/defaults", \{ json: \{ model, params \} \}\)/);
  assert.match(gen, /api\("\/api\/models\/defaults", \{ json: \{ model, params: null \} \}\)/);
  assert.match(gen, /\(app\.state\.settings \|\|= \{\}\)\.model_defaults = r\.model_defaults;/);
});

test('模型預設：彈窗欄位與後端白名單一致', () => {
  for (const id of [
    'modelDefaultsBtn', 'modelDefaultsDlg', 'mdDefSteps', 'mdDefCfg', 'mdDefSampler', 'mdDefScheduler',
    'mdDefW', 'mdDefH', 'mdDefDenoise', 'mdDefHiresOn', 'mdDefHiresScale', 'mdDefHiresDenoise',
    'mdDefFill', 'mdDefSave', 'mdDefClear',
  ]) {
    assert.match(html, new RegExp(`id="${id}"`), `index.html 缺 ${id}`);
  }
  const i = gen.indexOf('async function mdSave()');
  assert.ok(i > 0, 'gen.js 找不到 mdSave');
  const body = gen.slice(i, gen.indexOf('async function mdClear()', i));
  for (const k of ['steps', 'cfg', 'sampler', 'scheduler', 'width', 'height', 'denoise', 'turbo_lora', 'hires']) {
    assert.ok(body.includes(k + ':'), `mdSave 沒有存 ${k}`);
  }
});

test('模型預設：工作流組（wf:）不給存', () => {
  assert.match(gen, /if \(!model \|\| fam\(\) === "custom"\) return toast\("工作流組沒有模型預設：先選一個模型", "err"\);/);
});
