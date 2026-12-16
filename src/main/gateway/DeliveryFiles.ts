import { createHash } from "node:crypto";
import { z } from "zod";

export const deliveryFileSchema = z.object({
  name: z.string().min(1), sha256: z.string().regex(/^[a-f0-9]{64}$/),
  bytes: z.number().int().nonnegative(), base64: z.string(),
});
export type FrozenDeliveryFile = z.infer<typeof deliveryFileSchema>;

export function deliveryFileBytes(file: FrozenDeliveryFile): Uint8Array<ArrayBuffer> {
  const bytes = Uint8Array.from(Buffer.from(file.base64, "base64"));
  if (bytes.length !== file.bytes || createHash("sha256").update(bytes).digest("hex") !== file.sha256) {
    throw new Error("冻结附件哈希不一致，未发送");
  }
  return bytes;
}
