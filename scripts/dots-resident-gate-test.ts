/**
 * dots-resident-gate-test —— 常驻能力入口只认「用户提到了哪一项」，不认动词白名单。
 *
 * 背景：宿主曾用 /查|看|读|列…/ 这类中文动词正则否决模型已经决定的读取，
 * 「邮件也可以了，你帮我测试下」这种正常口语会被挡成「本轮用户没有要求查询」。
 * 用户原话里没有白名单动词时，是否该查由模型判断；宿主只守住「没提到这项就不许查」，
 * 以及显式禁止、问用法、会派工的复合指令这些仍然要拦的边界。
 *
 * 这是纯离线断言：不需要 Google 凭证、不需要 Core。
 */
import assert from "node:assert/strict";
import { standaloneDotsResidentRead } from "../src/main/dots/DotsResidentExtension";

const read = (text: string) => standaloneDotsResidentRead(text);

// 用户原话没有「查/看/读/列」：曾经被白名单挡住，现在必须识别成邮件。
assert.equal(read("邮件也可以了，你帮我测试下"), "gmail");
// 原有的正常说法继续成立。
assert.equal(read("查看新邮件"), "gmail");
assert.equal(read("今天有什么安排"), "calendar");
assert.equal(read("RSS 更新了吗"), "rss");
assert.equal(read("Dream 呢"), "dream");

// 仍然要拦住的边界。
assert.equal(read("别查邮件了"), undefined);
assert.equal(read("邮件功能怎么用"), undefined);
assert.equal(read("帮我把邮件转发给同事"), undefined);
assert.equal(read("查看邮件的实现代码"), undefined);
// 一件事里夹了派工或第二件事：交给模型拿工具决定，不在入口猜。
assert.equal(read("查邮件，然后列一下日历"), undefined);

console.log("PASS Dots resident reads follow the source the user mentioned instead of a verb whitelist");
