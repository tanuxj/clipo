'use client';

import { useState } from 'react';
import { VIDEO_STATUSES, type VideoStatus } from '@clipo/shared-types';
import { Input } from '@/components/ui/input';
import { useDebouncedValue } from '@/hooks/use-debounced-value';
import { useProjects } from '@/features/projects/use-projects';
import { useVideos } from './use-videos';
import { VideoList } from './video-list';

const selectClass = 'h-11 rounded-md border border-line bg-surface px-3 text-sm';

export function VideosView() {
  const [page, setPage] = useState(1);
  const [q, setQ] = useState('');
  const [projectId, setProjectId] = useState('');
  const [status, setStatus] = useState<VideoStatus | ''>('');
  const search = useDebouncedValue(q.trim(), 300);
  const projects = useProjects({ page: 1, pageSize: 100 });
  const videos = useVideos({ page, q: search || undefined, projectId: projectId || undefined, status: status || undefined });
  const filtered = Boolean(search || projectId || status);

  const reset = <T,>(set: (v: T) => void) => (v: T) => {
    set(v);
    setPage(1);
  };

  return (
    <div className="space-y-6">
      <h1 className="display text-4xl">Videos</h1>

      <div className="flex flex-wrap gap-3">
        <Input
          aria-label="Search videos"
          placeholder="Search by file name"
          value={q}
          onChange={(e) => reset(setQ)(e.target.value)}
          className="max-w-xs"
        />
        <select aria-label="Project" className={selectClass} value={projectId} onChange={(e) => reset(setProjectId)(e.target.value)}>
          <option value="">All projects</option>
          {projects.data?.items.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
        <select
          aria-label="Status"
          className={selectClass}
          value={status}
          onChange={(e) => reset(setStatus)(e.target.value as VideoStatus | '')}
        >
          <option value="">Any status</option>
          {VIDEO_STATUSES.map((s) => (
            <option key={s} value={s}>
              {s.charAt(0) + s.slice(1).toLowerCase()}
            </option>
          ))}
        </select>
      </div>

      <VideoList
        data={videos.data}
        isPending={videos.isPending}
        isError={videos.isError}
        onPage={setPage}
        showProject
        emptyTitle={filtered ? 'No videos match' : 'No videos yet'}
        emptyHint={
          filtered
            ? 'Try a different search or clear the filters.'
            : 'Open a project and upload a video. It will appear here with its real status.'
        }
      />
    </div>
  );
}
