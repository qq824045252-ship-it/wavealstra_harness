import { createContext, type ComponentType, type ReactNode } from "react";
import type { LibraryItemDto, LibraryOwnerScope, LibrarySnapshotDto } from "@shared/library-ipc";
import type { LibraryReferenceScope, LibraryUnsavedGuard } from "@/lib/scopedLibrary";

export interface ScopedLibraryManagerProps {
  scope: LibraryOwnerScope;
  name?: string;
  readOnly?: boolean;
  initialSpaceId?: string;
  initialCollectionId?: string | null;
  initialItemId?: string;
  reference?: LibraryReferenceScope;
  onChanged?: () => void;
  searchQuery?: string;
  onSnapshot?: (snapshot: LibrarySnapshotDto) => void;
  renderItemActions?: (item: LibraryItemDto) => ReactNode;
  onRegisterUnsaved?: (guard: LibraryUnsavedGuard | null) => void;
  /** Present only in the top-level desktop Notes module. */
  desktop?: { scopePicker: ReactNode };
  /** An explicit request from a project pin, with a new token for repeated openings. */
  itemRequest?: { itemId: string; token: number };
}

export const ScopedLibraryWorkbench = createContext<ComponentType<ScopedLibraryManagerProps> | null>(null);
