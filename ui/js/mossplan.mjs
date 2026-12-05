// MOSS 編輯／漫改真人的參數決策（純函式，給 gen.js 用，也給 node 測試用）
//
// 背景（照使用者提供的兩個原始工作流）：
//   A2R V3、Realism transform.png 都只掛「自己那條」LoRA，都用 TextEncodeMOSSImageEdit（ai-toolkit 版面），
//   兩者都沒有 chinoll（通用照指令改圖的 LoRA）。
// 所以：
//   - 「要不要用編輯編碼」＝看有沒有掛編輯類 LoRA（A2R／Realism／NO1／chinoll），不是看勾選
//   - 「要不要掛 chinoll」＝只有使用者明確要「照指令改圖」、而且沒有其他編輯類 LoRA 時才掛
//   - 編輯類任務要 25／40 步、CFG 3（CFG 1 時後端不接 SLG，編輯效果會被削掉）

/** 編輯類 LoRA（A2R／Realism／NO1／chinoll 都在內） */
export const EDIT_RE = /(moss_edit|chinoll|a2r|2real|2anime|anime2real|realism)/i;
/** 加速／步數 LoRA */
export const SPEED_RE = /(4step|8step|12step|16step|8-steps|speed_dmd|dmd|lightning|spectrum)/i;

const lower = (s) => String(s || "").toLowerCase();

/** 這顆是不是編輯類 */
export const isEditLora = (name) => EDIT_RE.test(lower(name));
/** 這顆是不是加速類 */
export const isSpeedLora = (name) => SPEED_RE.test(lower(name));

/**
 * 決定這次生成要送什麼 MOSS 編輯參數。
 * @param {object} o
 * @param {boolean} o.checked   「照指令改圖」勾選狀態
 * @param {string}  o.format    編輯版面下拉（auto 或三種版面）
 * @param {Array}   o.loras     [{name, enabled}]
 * @returns {{edit: string|null, addChinoll: boolean, dropSpeed: boolean}}
 *   edit：要送給後端 p.moss_edit 的值（null＝不用編輯編碼）
 *   addChinoll：要不要補掛通用編輯 LoRA
 *   dropSpeed：掛了編輯類 LoRA 時要把加速 LoRA 拿掉（CFG 1 會讓編輯失效，參考工作流也沒有這種組合）
 */
export function editPlan({ checked = false, format = "auto", loras = [] } = {}) {
  const on = loras.filter((l) => l && l.enabled !== false).map((l) => lower(l.name));
  const hasChinoll = on.some((n) => /(moss_edit|chinoll)/.test(n));
  const hasEdit = on.some(isEditLora);
  const hasSpeed = on.some(isSpeedLora);

  if (!checked && !hasEdit) return { edit: null, addChinoll: false, dropSpeed: false };

  // 只有「明確要照指令改圖」且沒有其他編輯類 LoRA 時才補 chinoll（A2R／Realism 絕對不加）
  const addChinoll = checked && !hasChinoll && !on.some((n) => /(a2r|2real|2anime|anime2real|realism)/.test(n));
  // 版面：使用者自己指定過就照他；否則 chinoll（含即將補上的）用 Moss-Image-Edit，其他用 ai-toolkit
  const fmt = format && format !== "auto" ? format : hasChinoll || addChinoll ? "Moss-Image-Edit" : "ai-toolkit";
  return { edit: fmt, addChinoll, dropSpeed: hasEdit && hasSpeed };
}
