import { create } from 'zustand';

export type UploadItemStatus = 'queued' | 'starting' | 'uploading' | 'finalizing' | 'done' | 'error' | 'cancelled';

export interface UploadItem {
  id: string;
  workspaceId: string;
  projectId: string;
  projectName: string;
  file: File;
  status: UploadItemStatus;
  /** Real bytes the browser has finished or is in the middle of sending. */
  uploadedBytes: number;
  totalBytes: number;
  error: string | null;
  uploadId: string | null;
  videoId: string | null;
}

interface UploadState {
  items: UploadItem[];
  add: (item: UploadItem) => void;
  patch: (id: string, patch: Partial<UploadItem>) => void;
  remove: (id: string) => void;
}

/** In-memory only: File handles cannot be persisted. Interrupted uploads are rediscovered from the server. */
export const useUploadStore = create<UploadState>((set) => ({
  items: [],
  add: (item) => set((s) => ({ items: [...s.items, item] })),
  patch: (id, patch) => set((s) => ({ items: s.items.map((i) => (i.id === id ? { ...i, ...patch } : i)) })),
  remove: (id) => set((s) => ({ items: s.items.filter((i) => i.id !== id) })),
}));

export const isActiveStatus = (s: UploadItemStatus) => s === 'starting' || s === 'uploading' || s === 'finalizing';
