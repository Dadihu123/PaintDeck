// 漫改真人／照指令改圖的參數決策（純函式）：這支就是「參考圖有沒有生效」的守門測試
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

// Windows 上動態 import 一定要 file:// URL（直接用絕對路徑會 ERR_UNSUPPORTED_ESM_URL_SCHEME）
const load = () => import(pathToFileURL(path.join(__dirname, '../ui/js/mossplan.mjs')).href);
const L = (name, enabled = true) => ({ name, enabled });

test('Realism／A2R：不用勾「照指令改圖」也會用編輯編碼，且不加 chinoll', async () => {
  const { editPlan } = await load();
  const p1 = editPlan({ checked: false, format: 'auto', loras: [L('moss\\moss_realism_transform.safetensors')] });
  assert.equal(p1.edit, 'ai-toolkit', 'Realism 走 ai-toolkit 版面');
  assert.equal(p1.addChinoll, false, '不能補 chinoll');

  const p2 = editPlan({ checked: false, format: 'auto', loras: [L('moss\\Excellent-Loras\\真漫转换\\Moss_SFT_Edit_A2R_v1_000006000.safetensors')] });
  assert.equal(p2.edit, 'ai-toolkit');
  assert.equal(p2.addChinoll, false);
});

test('一般圖生圖（沒有任何編輯 LoRA、也沒勾）＝不用編輯編碼', async () => {
  const { editPlan } = await load();
  const p = editPlan({ checked: false, format: 'auto', loras: [L('moss\\vibrant_style.safetensors')] });
  assert.equal(p.edit, null);
});

test('照指令改圖：勾了才補 chinoll，版面用 Moss-Image-Edit', async () => {
  const { editPlan } = await load();
  const p = editPlan({ checked: true, format: 'auto', loras: [] });
  assert.equal(p.edit, 'Moss-Image-Edit');
  assert.equal(p.addChinoll, true);
  // 已經有 chinoll 就不再補
  const p2 = editPlan({ checked: true, format: 'auto', loras: [L('moss/moss_edit_chinoll.safetensors')] });
  assert.equal(p2.addChinoll, false);
  assert.equal(p2.edit, 'Moss-Image-Edit');
});

test('編輯類 LoRA ＋ 加速 LoRA＝要踢掉加速（CFG 1 會讓轉寫實失效）', async () => {
  const { editPlan } = await load();
  const p = editPlan({ checked: false, format: 'auto', loras: [
    L('moss\\moss_realism_transform.safetensors'),
    L('moss\\Excellent-Loras\\加速LoRA\\MOSS-Image-16step-cfg1-BF16.safetensors'),
  ]});
  assert.equal(p.dropSpeed, true);
  // 只有加速、沒有編輯類：不動
  const q = editPlan({ checked: false, format: 'auto', loras: [L('moss\\moss_speed_dmd_lodestones.safetensors')] });
  assert.equal(q.dropSpeed, false);
});

test('使用者自己指定版面時優先', async () => {
  const { editPlan } = await load();
  const p = editPlan({ checked: true, format: 'ai-toolkit (kv_cache off)', loras: [] });
  assert.equal(p.edit, 'ai-toolkit (kv_cache off)');
});

test('分類器：realism 算編輯類、16step 算加速類', async () => {
  const { isEditLora, isSpeedLora } = await load();
  assert.equal(isEditLora('moss\\moss_realism_transform.safetensors'), true);
  assert.equal(isEditLora('moss\\NO1.anime2real.safetensors'), true);
  assert.equal(isEditLora('moss\\moss_image_sft_4step_v2.0.safetensors'), false);
  assert.equal(isSpeedLora('MOSS-Image-16step-cfg1-BF16.safetensors'), true);
  assert.equal(isSpeedLora('moss\\moss_realism_transform.safetensors'), false);
});
