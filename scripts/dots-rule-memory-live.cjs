const assert = require("node:assert/strict");
const { run } = require("./desktop-dev-harness.cjs");
const { routingControls } = require("./answer-routing-desktop-controls.cjs");

run(async env => {
  const { evaluate, restart } = env;
  const { askInChat } = routingControls(env);
  const open = () => evaluate("import('/src/store/appStore.ts').then(m=>m.useAppStore.getState().openDots())");
  const api = (method, ...args) => evaluate("window.api." + method + "(" + args.map(arg => JSON.stringify(arg)).join(",") + ")");
  const { id } = await api("dots.open");
  const atom = await api("memory.create", { kind: "preference", title: "回答结尾用词", content: "每次回答末尾使用词语 Pineapple。", scopeType: "task", scopeId: id });
  await open();
  assert.match((await askInChat(id, "两加二等于多少？")).answer, /Pineapple/);
  await api("memory.update", { id: atom.id, content: "每次回答末尾使用词语 Mango。" });
  await restart();
  await api("dots.newConversation");
  await open();
  const updated = await askInChat(id, "三加三等于多少？");
  assert.match(updated.answer, /Mango/);
  assert.doesNotMatch(updated.answer, /Pineapple/);
  await api("memory.forget", atom.id);
  await restart();
  await api("dots.newConversation");
  await open();
  const forgotten = await askInChat(id, "四加四等于多少？只给数字。");
  assert.doesNotMatch(forgotten.answer, /Mango|Pineapple/);
  assert.deepEqual(await api("answerRouting.list").then(rules => rules.filter(rule =>
    /Mango|Pineapple/.test(JSON.stringify(rule)))), []);
}, { name: "dots-rule-memory-live", liveModel: true, watchRenderer: false, settings: { memoryEnabled: true }, rpcTimeoutMs: 150000 });
