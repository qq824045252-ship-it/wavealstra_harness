export function defaultFlyoutViewForArtifact(
  artifact: { kind: string } | undefined,
): "overview" | "workspace" {
  return "overview";
}
