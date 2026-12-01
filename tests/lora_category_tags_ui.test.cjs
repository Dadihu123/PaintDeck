// LoRA 分類與標籤的歸一（2026-11-30 使用者：「分类目前还有一个bug，没法变更到默认分类中，
// 如果输入默认分类名，他会创建一个自定义分类，然后在分类栏里面会出现重名的分类」）：
//   1. 內建分類（含簡繁、英文寫法）一律落回內建 id，不會多一個同名的自訂分類
//   2. 「未分類／未分类／默認／默认／全部分類」＝自動分類（空字串）
//   3. 自訂分類保存前 trim／收空白；過濾欄的同名分類只出現一次
//   4. 標籤清單去重、忽略大小寫、上限 60 個
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function harness(seed = {}) {
  const controls = new Map();
  for (const id of ['loraQ', 'loraFamily', 'loraCategory', 'loraTag', 'loraFav', 'loraTotal', 'loraMore', 'loraGrid', 'loraView']) {
    const classes = new Set();
    controls.set('#' + id, {
      value: '', checked: false, options: [], children: [], hidden: false, textContent: '', classes,
      classList: { toggle(c, on) { if (on) classes.add(c); else classes.delete(c); }, contains: (c) => classes.has(c) },
      replaceChildren(...children) { this.children = children; this.options = children; },
      append(child) { this.children.push(child); if (child?.tag === 'option') this.options.push(child); },
    });
  }
  const el = (tag, attrs = {}, ...kids) => ({
    tag, attrs, kids, classes: new Set(String(attrs.class || '').split(' ').filter(Boolean)),
    get value() { return attrs.value || ''; },
    get dataset() { return { lora: attrs['data-lora'] }; },
    classList: { toggle() {}, contains: () => false },
    replaceChildren(...c) { this.kids = c; },
    addEventListener() {}, focus() {}, querySelector: () => null,
  });
  const document = { querySelectorAll: () => [] };
  const app = { page: 'loras', state: { models: { family_names: {} } } };
  const source = fs.readFileSync(path.join(__dirname, '../ui/js/loras.js'), 'utf8')
    .replace(/^import .*;\r?\n/gm, '').replace(/^export /gm, '');
  const saved = { ...seed };
  const store = { get: (k, d) => (k in saved ? saved[k] : d), set: (k, v) => { saved[k] = v; } };
  const context = vm.createContext({
    $: (id) => controls.get(id), el, app, document, store, setTimeout: () => 0, clearTimeout() {}, confirm: () => true,
    api: async () => ({}), toast() {}, openModal() {}, closeModal() {}, debounce: (f) => f, makeDrop() {}, pickFile: async () => null,
    setIc: (n) => n, tipFor: (n) => n, peekFor: (n) => n, console,
  });
  vm.runInContext(source + '\nglobalThis.subject = { onState, normalizeCategory, categoryOf, cleanTags, fillFilters };', context, { filename: 'loras.js' });
  return { ...context.subject, app, get: (id) => controls.get('#' + id) };
}

test('內建分類：繁體、簡體、英文寫法都落回同一個 id', () => {
  const h = harness();
  for (const s of ['畫風', '画风', '風格', '风格', 'style', 'Style', ' 畫風 ']) assert.equal(h.normalizeCategory(s), 'style', s);
  for (const s of ['角色', '人物', 'character']) assert.equal(h.normalizeCategory(s), 'character', s);
  for (const s of ['服裝', '服装', '服飾', '服饰', 'clothing']) assert.equal(h.normalizeCategory(s), 'clothing', s);
  for (const s of ['概念', 'concept']) assert.equal(h.normalizeCategory(s), 'concept', s);
  for (const s of ['姿勢', '姿势', 'pose']) assert.equal(h.normalizeCategory(s), 'pose', s);
  for (const s of ['細節', '细节', 'detail']) assert.equal(h.normalizeCategory(s), 'detail', s);
  for (const s of ['光影', '燈光', '灯光', 'lighting']) assert.equal(h.normalizeCategory(s), 'lighting', s);
  for (const s of ['其他', '其它', 'other']) assert.equal(h.normalizeCategory(s), 'other', s);
});

test('未分類／默認／全部分類＝自動分類（空字串），不會變成自訂分類', () => {
  const h = harness();
  for (const s of ['', '   ', '未分類', '未分类', '尚未分類', '默認', '默认', '預設', '预设', '全部分類', '全部分类', '全部', 'auto', 'none']) {
    assert.equal(h.normalizeCategory(s), '', s);
  }
});

test('自訂分類：trim、收多餘空白，原樣保留', () => {
  const h = harness();
  assert.equal(h.normalizeCategory('  我的   分類  '), '我的 分類');
  assert.equal(h.normalizeCategory('MyStyle'), 'MyStyle');
});

test('舊資料的分類會歸一：畫風 → 內建 style，未分類 → 走自動分類', () => {
  const h = harness();
  assert.equal(h.categoryOf({ name: 'a.safetensors', category: '畫風' }), 'style');
  assert.equal(h.categoryOf({ name: 'b.safetensors', category: '服装' }), 'clothing');
  assert.equal(h.categoryOf({ name: 'c.safetensors', category: '未分類' }), '');
  // 自動分類照助手認識結果
  assert.equal(h.categoryOf({ name: 'd.safetensors', category: '未分类', agent: { kind: 'pose' } }), 'pose');
});

test('過濾欄：內建分類不會和同名自訂分類一起出現兩次', () => {
  const h = harness();
  h.onState({
    models: {
      loras: [
        { name: 'a.safetensors', category: '畫風' },
        { name: 'b.safetensors', category: 'style' },
        { name: 'c.safetensors', category: '我的分類' },
        { name: 'd.safetensors', category: ' 我的分類 ' },
        { name: 'e.safetensors', category: 'My Cat' },
        { name: 'f.safetensors', category: 'my cat' },
      ],
    },
  });
  const labels = h.get('loraCategory').options.map((o) => o.attrs.value);
  assert.equal(labels.filter((v) => v === 'style').length, 1, '內建 style 只出現一次');
  assert.equal(labels.filter((v) => v === '畫風').length, 0, '不該有自訂的「畫風」');
  assert.equal(labels.filter((v) => v === '我的分類').length, 1, '同名自訂分類去重');
  assert.equal(labels.filter((v) => (v || '').toLowerCase() === 'my cat').length, 1, '大小寫不同的同名標籤去重');
});

test('標籤：trim、去重（忽略大小寫）、空白丟掉、最多 60 個', () => {
  const h = harness();
  // vm 裡跑出來的陣列是另一個 realm：轉成純值再比
  assert.deepEqual([...h.cleanTags(['Anime', ' anime ', '', '  ', 'dark', 'DARK'])], ['Anime', 'dark']);
  const many = Array.from({ length: 80 }, (_, i) => `t${i}`);
  assert.equal(h.cleanTags(many).length, 60);
});

test('列表模式也畫得出來：我的備註、標籤、分類都在，不會因為 clamp／浮層而爆掉', () => {
  const h = harness({ lora_view: 'list' });
  h.onState({
    models: {
      loras: [{ name: 'a.safetensors', title: '長長長長長長長長長長長長長長長長長長標題', category: '服裝', tags: ['anime', 'night'], user_note: '0.7 以上會糊', triggers: ['softlight'] }],
    },
  });
  const cards = h.get('loraGrid').children.filter((c) => c?.tag === 'div');
  assert.equal(cards.length, 1);
  assert.ok(cards[0].attrs.class.includes('lrow'), '列表模式用的是 lrow');
  // 我的備註要出現在卡片上（只給自己看的那一段）
  const flat = JSON.stringify(cards[0].kids ?? cards[0]);
  assert.match(flat, /0\.7 以上會糊/);
});
