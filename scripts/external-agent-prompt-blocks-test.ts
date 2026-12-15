/**
 * external-agent-prompt-blocks-test.ts — ACP prompt 内容块的行为断言（用户看到的后果：
 * 图片到底有没有送进外部 Agent）。
 *
 * 1) Agent 握手声明 promptCapabilities.image → 图片必须以 image 内容块（base64 + mimeType）送达，
 *    文本块仍带附件路径清单，便于 Agent 用工具读原文件；
 * 2) 没声明（SourceHarness 2.9 就是 image:false）→ 不得发 image 块，必须把“图片未送达”列出来；
 * 3) 读不到 / 超过上限 → 不内联，但要列出被跳过的图片；
 * 4) 非图片附件（pdf 等）永远不内联。
 */
import assert from "node:assert/strict";
import {
  buildExternalAgentPromptBlocks,
  imageMimeType,
  MAX_INLINE_IMAGE_BYTES,
} from "../src/main/external-agent/ExternalAgentPromptBlocks";

let passed = 0;
const ok = (label: string): void => {
  passed += 1;
  console.log(`  ✓ ${label}`);
};

const pngBytes = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const readPng = (): { bytes: Buffer; size: number } => ({ bytes: pngBytes, size: pngBytes.byteLength });

console.log("== 1. 声明图片能力的 Agent：图片以 image 块送达 ==");
{
  const plan = buildExternalAgentPromptBlocks(
    {
      text: "这张图是什么颜色？",
      attachments: [
        { name: "red.png", path: "/tmp/red.png" },
        { name: "spec.pdf", path: "/tmp/spec.pdf" },
      ],
      imagesAllowed: true,
    },
    readPng,
  );
  assert.equal(plan.images, 1, `只应识别出 1 张图片，实际 ${plan.images}`);
  assert.deepEqual(plan.unsupportedImages, [], "声明了能力就不该有未送达图片");
  assert.deepEqual(plan.skippedImages, [], "正常图片不该被跳过");
  const image = plan.blocks.find((block) => block.type === "image");
  assert(image, `必须包含 image 内容块，实际 ${JSON.stringify(plan.blocks.map((b) => b.type))}`);
  assert.equal(image!.type === "image" ? image!.mimeType : "", "image/png", "mimeType 必须是 image/png");
  assert.equal(
    image!.type === "image" ? image!.data : "",
    pngBytes.toString("base64"),
    "图片字节必须原样 base64 内联",
  );
  const text = plan.blocks[0];
  assert(text.type === "text", "第一个块必须是文本");
  const body = text.type === "text" ? text.text : "";
  assert(body.includes("这张图是什么颜色？"), "文本块必须保留用户正文");
  assert(body.includes("/tmp/red.png") && body.includes("/tmp/spec.pdf"), "文本块必须保留附件路径清单");
  assert.equal(plan.blocks.filter((b) => b.type === "image").length, 1, "pdf 不得被当成图片内联");
  ok("图片按 image 块送达，路径清单与正文都在");
}

console.log("== 2. 未声明图片能力（SourceHarness）：不发图片块，必须报告未送达 ==");
{
  const plan = buildExternalAgentPromptBlocks(
    { text: "看图", attachments: [{ name: "red.png", path: "/tmp/red.png" }], imagesAllowed: false },
    readPng,
  );
  assert.equal(plan.blocks.some((block) => block.type === "image"), false, "未声明能力的 Agent 不得收到 image 块");
  assert.deepEqual(plan.unsupportedImages, ["red.png"], `必须报告未送达的图片：${JSON.stringify(plan.unsupportedImages)}`);
  const body = plan.blocks[0].type === "text" ? plan.blocks[0].text : "";
  assert(body.includes("/tmp/red.png"), "未送达时仍要把路径给 Agent，让它能用工具读");
  ok("image:false 的 Agent 只收到路径，并被标记为未送达");
}

console.log("== 3. 读不到或超限的图片：跳过并列出 ==");
{
  const unreadable = buildExternalAgentPromptBlocks(
    { text: "看图", attachments: [{ name: "gone.png", path: "/tmp/gone.png" }], imagesAllowed: true },
    () => {
      throw new Error("ENOENT");
    },
  );
  assert.deepEqual(unreadable.skippedImages, ["gone.png"], "读不到必须进 skippedImages");
  assert.equal(unreadable.blocks.some((b) => b.type === "image"), false, "读不到不得产出空图片块");

  const big = buildExternalAgentPromptBlocks(
    { text: "大作", attachments: [{ name: "big.webp", path: "/tmp/big.webp" }], imagesAllowed: true },
    () => ({ bytes: Buffer.alloc(8), size: MAX_INLINE_IMAGE_BYTES + 1 }),
  );
  assert.deepEqual(big.skippedImages, ["big.webp"], "超过上限必须进 skippedImages");
  assert.equal(big.blocks.some((b) => b.type === "image"), false, "超限不得内联");
  ok("读不到 / 超限的图片被明确跳过");
}

console.log("== 4. 无附件：只有文本块，不产生空清单 ==");
{
  const plan = buildExternalAgentPromptBlocks({ text: "只问一句", imagesAllowed: false });
  assert.equal(plan.blocks.length, 1, `只应有 1 个文本块，实际 ${plan.blocks.length}`);
  assert.equal(plan.blocks[0].type === "text" ? plan.blocks[0].text : "", "只问一句", "文本块必须逐字保留");
  assert.equal(plan.images, 0, "无图片");
  ok("无附件时 prompt 与旧行为一致");
}

console.log("== 5. 图片扩展名判定 ==");
{
  assert.equal(imageMimeType("a.PNG"), "image/png", "扩展名大小写不敏感");
  assert.equal(imageMimeType("b.jpeg"), "image/jpeg", "jpeg");
  assert.equal(imageMimeType("c.jpg"), "image/jpeg", "jpg");
  assert.equal(imageMimeType("d.gif"), "image/gif", "gif");
  assert.equal(imageMimeType("e.webp"), "image/webp", "webp");
  assert.equal(imageMimeType("f.pdf"), undefined, "pdf 不是图片");
  assert.equal(imageMimeType("noext"), undefined, "无扩展名不是图片");
  ok("只有常见图片扩展名才算图片");
}

console.log(`\nPASS external agent prompt blocks: ${passed} 项`);
