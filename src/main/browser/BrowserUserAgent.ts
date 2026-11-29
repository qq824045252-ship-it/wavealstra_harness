/**
 * Electron appends `<app name>/<version>` and `Electron/<version>` to the Chromium UA it
 * reports, and sites fingerprint both: a desktop browser should never advertise the shell
 * that embeds it. The rewritten string keeps the platform, engine and Chrome tokens so
 * feature detection still sees an ordinary Chrome, and drops only the product markers.
 */
export function desktopChromeUserAgent(source: string, appName?: string): string {
  const products = new Set<string>();
  if (appName) products.add(appName.toLowerCase());
  products.add("electron");
  const tokens = source
    .split(/\s+/)
    .map(token => token.trim())
    .filter(Boolean)
    .filter(token => {
      const product = token.split("/")[0]?.toLowerCase();
      return !product || !products.has(product);
    });
  // Chromium always reports `Chrome/<version>`; keep a usable UA if a caller hands us
  // something unexpected rather than emitting an empty header.
  if (!tokens.some(token => token.startsWith("Chrome/"))) tokens.push("Chrome/124.0.0.0");
  return tokens.join(" ");
}
