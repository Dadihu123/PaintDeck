const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const source = name => readFileSync(join(__dirname, "..", "ui", "js", name + ".js"), "utf8");
const gen = source("gen");
const extract = (text, name) => text.match(new RegExp(`(?:async )?function ${name}\\([\\s\\S]*?\\n\\}`))[0];

function fixture() {
  const controls = { autoDetail: { checked: true }, detailDenoise: { value: "0.55" }, liveBadge: {}, galQ: { value: "" } };
  const state = { results: [], pending: new Map(), running: null };
  const jobs = new Map(), images = new Map(), gallery = [], messages = [], legacy = [], steppe = [], requests = [];
  const ui = vm.createContext({
    S: state, gen: { S: state }, app: { state: { sam3_auto: true } },
    F: key => controls[key], $: selector => controls[selector.slice(1)], queue: { onImage() {}, onFinish() {}, refresh() {} },
    setTimeout() {}, clearTimeout() {}, followStrip: () => false, renderStrip() {}, toast: text => messages.push(text),
    onNewImage: rec => gallery.push(rec.id), run: null, detail: (...args) => legacy.push(args), steppeUpscale: rec => steppe.push(rec.id),
    api: async url => {
      requests.push(url);
      if (url.startsWith("/api/image/")) return images.get(Number(url.split("/").pop()));
      const ids = new URL(url, "http://example.invalid").searchParams.get("ids").split(",");
      return { by_ids: true, jobs: ids.map(id => jobs.get(id)).filter(Boolean) };
    }
  });
  vm.runInContext(`const play = {onImage: ${extract(source("play"), "onImage")}, onFinish() {}};\n` +
    extract(gen, "setAutoDetail") + "\n" + gen.slice(gen.indexOf("let syncTimer,"), gen.indexOf("function enableActions(")).replace(/^export /gm, ""), ui);
  return { ui, state, controls, jobs, images, gallery, messages, legacy, steppe, requests };
}

test("勾選時就固定 SAM3 幅度，取消勾選、XY、工作流與修臉子任務都不沿用", () => {
  const { ui, controls } = fixture();
  const params = { mode: "txt2img", model: "synthetic" };
  ui.setAutoDetail(params);
  controls.detailDenoise.value = "0.2";
  assert.deepEqual({ ...params.sam3_auto }, { enabled: true, denoise: 0.55 });
  for (const change of [{ mode: "detail" }, { mode: "video" }, { model: "wf:test" }, { xy: { run: 1 } }]) {
    const copy = { ...params, ...change };
    ui.setAutoDetail(copy);
    assert.equal(copy.sam3_auto, undefined);
  }
  controls.autoDetail.checked = false;
  ui.setAutoDetail(params);
  assert.equal(params.sam3_auto, undefined);
});

test("原圖與兩次快取都在回應前完成，每次只接一個修臉任務，補收後沒有等待卡或原圖副本", async () => {
  const { ui, state, jobs, images, gallery, legacy, messages } = fixture();
  const original = { id: 1, job: "first", mode: "txt2img" };
  images.set(1, original);
  state.results.push(original);
  for (const id of [2, 3]) {
    const parent = `parent-${id}`, child = `child-${id}`;
    ui.onImage(parent, original, true);
    ui.onFinish({ job: parent, status: "done" });
    jobs.set(parent, { id: parent, status: "running", images: [{ id: 1 }], sam3: { state: "detecting" } });
    ui.trackJobs([{ job: parent, sam3: true }], 7, { enabled: true, denoise: 0.55 });
    await ui.syncPending();
    assert.equal(state.pending.get(parent).detecting, true);
    assert.equal(state.results.length, id - 1);
    ui.onImage(parent, original, true);
    jobs.set(parent, { id: parent, status: "done", images: [{ id: 1 }], sam3: { state: "submitted", jobs: [{ job: child }] } });
    jobs.set(child, { id: child, status: "done", images: [{ id }] });
    images.set(id, { id, job: child, mode: "detail" });
    await ui.syncPending();
    assert.deepEqual([...state.pending.keys()], [child]);
    assert.equal(state.pending.get(child).sourceRevision, 7);
    await ui.syncPending();
    assert.equal(state.pending.size, 0);
  }
  assert.deepEqual(gallery, [2, 3]);
  assert.deepEqual(Array.from(state.results, rec => rec.id).sort(), [1, 2, 3]);
  assert.deepEqual(legacy, []);
  assert.deepEqual(messages, []);
});

test("偵測失敗和取消都會結束等待，失敗時顯示原因", async () => {
  const { ui, state, jobs, messages } = fixture();
  for (const status of ["error", "cancelled"]) {
    ui.trackJobs([{ job: status, sam3: true }]);
    ui.onFinish({ job: status, status: "done" });
    assert.equal(state.pending.has(status), true);
    jobs.set(status, { id: status, status: "done", sam3: { state: status, error: "沒有臉" } });
    await ui.syncPending();
    assert.equal(state.pending.size, 0);
  }
  assert.deepEqual(messages, ["自動修臉：沒有臉"]);
});

test("舊版服務只觸發一次前端修臉和 Steppe，使用送出時的設定", async () => {
  const { ui, controls, legacy, steppe, state, jobs } = fixture();
  ui.app.state = {};
  controls.steppeOn = { checked: true };
  const original = { id: 4, job: "base", mode: "txt2img" };
  ui.trackJobs([{ job: "base" }], null, { enabled: true, denoise: 0.55 });
  controls.steppeOn.checked = false;
  controls.autoDetail.checked = false;
  controls.detailDenoise.value = "0.2";
  ui.onImage("base", original);
  ui.onImage("base", original);
  jobs.set("base", { id: "base", status: "done", images: [{ id: 4 }] });
  await ui.syncPending();
  assert.equal(state.pending.size, 0);
  assert.deepEqual(legacy, [[original, "face", true, 0.55]]);
  assert.deepEqual(steppe, [4]);
});

test("後端已在生成圖內執行 Steppe 時，不另外送放大或前端修臉", () => {
  const { ui, controls, steppe, legacy } = fixture();
  ui.app.state.steppe_inline = true;
  controls.steppeOn = { checked: true };
  ui.trackJobs([{ job: "inline", sam3: true }], 7, { enabled: true, denoise: 0.55 });
  ui.onImage("inline", { id: 15, job: "inline", mode: "txt2img" });
  assert.deepEqual(steppe, []);
  assert.deepEqual(legacy, []);
});

test("全停回應晚到不會移除之後送出的任務", () => {
  const { ui, state, controls } = fixture();
  ui.trackJobs([{ job: "before" }]);
  const before = new Set(state.pending.keys());
  ui.trackJobs([{ job: "after" }]);
  state.running = "after";
  controls.liveBadge.hidden = false;
  ui.clearPending(before);
  assert.deepEqual([...state.pending.keys()], ["after"]);
  assert.equal(state.running, "after");
  assert.equal(controls.liveBadge.hidden, false);
});

test("查詢以任務編號分批，面板只列出最近的任務時不會清掉較早的等待卡", async () => {
  const { ui, jobs, state, requests } = fixture();
  const batch = Array.from({ length: 302 }, (_, index) => ({ job: `id-${index}` }));
  for (const { job } of batch) jobs.set(job, { id: job, status: "queued" });
  ui.trackJobs(batch);
  await ui.syncPending();
  assert.equal(requests.length, 7);
  assert.equal(state.pending.size, 302);
  ui.api = async () => ({ jobs: [...jobs.values()].slice(-300) });
  await ui.syncPending();
  assert.equal(state.pending.size, 302);
  ui.clearPending();
  assert.equal(state.pending.size, 0);
});

test("圖庫忽略已顯示的圖片編號", () => {
  const context = vm.createContext({ loaded: true, view: "all", F: () => ({ value: "" }), activeFilters: () => false,
    items: [{ id: 10 }], total: 1, page: 1 });
  vm.runInContext(extract(source("gallery"), "onNewImage") + ";onNewImage({id:10})", context);
  assert.equal(context.total, 1);
});
