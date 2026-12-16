export interface SavedFile {
  ref: string;
  name: string;
  openPath?: string;
  previewManifestPath?: string | null;
  artifact?: {
    digest: string;
    registeredAt: number;
    sizeBytes: number;
    previewManifestPath?: string;
  };
}

export const previewManifestFor = (file: SavedFile): string | undefined =>
  file.previewManifestPath === null ? undefined : file.previewManifestPath;
