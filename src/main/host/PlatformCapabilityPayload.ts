/**
 * Platform capability results cross Core as JSON frames on their way from Electron Main
 * to `PiNodeHost`. Screenshots are `Uint8Array`, and JSON.stringify turns one into
 * `{"0":137,"1":80,...}` — a 3–4x larger object that no consumer can hand to
 * `Buffer.from`, so the materializer could never write and show a screenshot taken by a
 * host-side tool. The wire form carries base64 instead; the receiving side restores bytes
 * before the result reaches artifact materialization or vision routing.
 */
export interface PlatformPayloadEncoded {
  screenshotBase64?: string;
}

export function encodePlatformPayload<T>(value: T): T {
  if (!value || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  const screenshot = record.screenshot;
  if (!(screenshot instanceof Uint8Array)) return value;
  const { screenshot: _screenshot, ...rest } = record;
  return {
    ...rest,
    screenshotBase64: Buffer.from(screenshot.buffer, screenshot.byteOffset, screenshot.byteLength).toString("base64"),
  } as T;
}

export function decodePlatformPayload<T>(value: T): T {
  if (!value || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  const base64 = record.screenshotBase64;
  if (typeof base64 !== "string") return value;
  const { screenshotBase64: _base64, ...rest } = record;
  return { ...rest, screenshot: new Uint8Array(Buffer.from(base64, "base64")) } as T;
}
