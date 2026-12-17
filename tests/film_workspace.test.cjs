const test = require("node:test");
const assert = require("node:assert/strict");
test("快速單鏡可選 2× 成品，長片和接續仍檢查最低秒數", async () => {
  const { create, draft, validate } = await import("../ui/js/film/project.js");
  const { localRequest } = await import("../ui/js/film/local.js");
  const { snapshotRecipe } = await import("../ui/js/film/recipe.js");
  const p = create("test"), s = p.shots[0];
  s.prompt = "test";
  s.length = p.clips[0].out = 72;
  s.setup = { quality:"standard", steps:4, speedup:true, upscale:true };
  const chain = draft(validate(p), 0, true);
  const q = localRequest(chain, {split_encode:true}, "a", true, s).params;
  assert.deepEqual([q.seconds,q.quality,q.steps,q.speedup,q.upscale], [3,"standard",4,true,true]);
  const recipe = snapshotRecipe(s,q);
  s.setup.upscale = false;
  assert.equal(recipe.shot.setup.upscale,true);
  assert.equal(localRequest(chain, {}, "b", false, s).params.upscale, undefined);
  assert.throws(()=>draft(p,0), /5～15/);
  s.motion = true;
  assert.throws(()=>draft(p,0,true), /5～15/);
});
test("快車道保留參考圖順序與種子，避免靜默丟棄尾幀和動作", async () => {
  const { servePlan } = await import("../ui/js/film/recipe.js");
  const { create } = await import("../ui/js/film/project.js");
  const { reviewShots } = await import("../ui/js/film/directing.js");
  const p = create("test"), s = p.shots[0];
  Object.assign(s,{prompt:"<Picture 1>",character:"h3_aa.png",first:"h3_bb.png",seed:0,setup:{engine:"serve",serveAudio:"none",serveSampler:"euler"}});
  const q = servePlan(s,s.first);
  assert.deepEqual(q.refs.map(r=>r.name),[s.character,s.first]);
  assert.deepEqual([q.seconds,q.seed,q.audio,q.sampler],[5,0,"none","euler"]);
  const caps={exe_exists:true,checkpoint:"synthetic"};
  assert.ok(reviewShots(p,null,null,caps)[0].ready);
  assert.ok(reviewShots(p,null,null,{...caps,busy:true})[0].error);
  assert.throws(()=>servePlan({...s,last:"h3_cc.png"},s.first),/尾幀/);
  assert.throws(()=>servePlan({...s,motion:true},null),/接續/);
});
const source = () => ({
  character: "h3_01.png",
  scene: "h3_02.png",
  prop: "h3_03.png",
  aliases: { character: "小白", scene: "海邊車站", prop: "紅色行李箱" },
  prompt: "@小白 在 @海邊車站 拿著 @紅色行李箱，@人物 回眸。",
});
test("Comfy 依素材板排序，首尾幀不佔錯參考號碼", async () => {
  const { localRequest } = await import("../ui/js/film/local.js");
  const s = source();
  const body = localRequest(
    { first: "h3_aa.png", segments: [{ last: "h3_bb.png", text: s.prompt, secs: 5 }] },
    {},
    "abc",
    true,
    s,
  );
  assert.match(body.params.prompt, /<Picture 3> 在 <Picture 4> 拿著 <Picture 5>，<Picture 3> 回眸。$/);
  assert.equal(body.params.items[4].name, s.prop);
});
test("同圖只用一個編號，停用時保留設定並拒絕錯誤參考", async () => {
  const { enabledRefs, resolveMentions, checkRefs, inheritRefs } = await import("../ui/js/film/continuity.js");
  const s = source();
  s.prop = s.scene;
  assert.equal(resolveMentions("@場景 @紅色行李箱", s, enabledRefs(s)), "<Picture 2> <Picture 2>");
  assert.deepEqual(s.aliases, inheritRefs(s).aliases);
  s.propOff = true;
  assert.throws(() => resolveMentions(s.prompt, s, enabledRefs(s)), /紅色行李箱/);
  for (const bad of ["人物", "小白", "a.*", "甲 乙"])
    assert.throws(() => checkRefs({ ...s, aliases: { ...s.aliases, scene: bad } }));
});
test("Tela 依 refs 排序，場記與提示詞原稿保留，名稱長短重疊優先最長", async () => {
  const { telaPlan, snapshotRecipe } = await import("../ui/js/film/recipe.js");
  const s = { ...source(), length: 124, setup: { engine: "tela" }, propOff: true, prompt: "@小白站 @小白" };
  s.aliases.scene = "小白站";
  const plan = telaPlan(s, "x", 1, "h3_ab.png", []);
  assert.equal(plan.prompt, "<Picture 2> <Picture 1>");
  assert.deepEqual(snapshotRecipe(s, plan, null).shot.aliases, s.aliases);
  assert.equal(s.prompt, "@小白站 @小白");
});
