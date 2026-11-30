'use client';

import { useId, useRef, useState } from 'react';
import { videoExtensionOf, VIDEO_FORMATS } from '@clipo/shared-types';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { startUpload } from './upload-manager';

const ACCEPT = Object.keys(VIDEO_FORMATS)
  .map((e) => `.${e}`)
  .join(',');

interface DropzoneProps {
  workspaceId: string;
  projectId: string;
  projectName: string;
}

/** Drag and drop or pick files. Type is checked here for fast feedback; the server re-validates everything. */
export function Dropzone({ workspaceId, projectId, projectName }: DropzoneProps) {
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [rejected, setRejected] = useState<string[]>([]);

  function accept(files: FileList | File[]) {
    const bad: string[] = [];
    for (const file of Array.from(files)) {
      if (!videoExtensionOf(file.name)) {
        bad.push(`${file.name}: unsupported type`);
      } else if (file.size === 0) {
        bad.push(`${file.name}: file is empty`);
      } else {
        startUpload({ file, workspaceId, projectId, projectName });
      }
    }
    setRejected(bad);
  }

  return (
    <div className="space-y-2">
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          accept(e.dataTransfer.files);
        }}
        className={cn(
          'flex flex-col items-start gap-4 rounded-lg border border-dashed p-8 transition-colors sm:flex-row sm:items-center sm:justify-between',
          dragging ? 'border-primary bg-primary/10' : 'border-line bg-surface',
        )}
      >
        <div className="space-y-1">
          <p className="label">Upload videos</p>
          <p className="text-sm text-muted-foreground">
            Drag files here, or choose them. MP4, MOV, M4V, MKV or WebM. Your original is never modified.
          </p>
        </div>
        <Button onClick={() => inputRef.current?.click()}>Choose files</Button>
        <input
          id={inputId}
          ref={inputRef}
          type="file"
          multiple
          accept={ACCEPT}
          className="sr-only"
          data-testid="upload-input"
          onChange={(e) => {
            if (e.target.files) accept(e.target.files);
            e.target.value = ''; // allow re-selecting the same file
          }}
        />
      </div>
      {rejected.length > 0 && (
        <ul role="alert" className="space-y-1 text-sm text-destructive">
          {rejected.map((r) => (
            <li key={r}>{r}</li>
          ))}
        </ul>
      )}
    </div>
  );
}
