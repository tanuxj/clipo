import { randomUUID } from 'node:crypto';
import { originalVideoKey, projectPrefix, sanitizeFileName } from '../storage.keys';

describe('storage keys', () => {
  const ws = randomUUID();
  const project = randomUUID();
  const video = randomUUID();

  it('follows the documented layout', () => {
    expect(originalVideoKey(ws, project, video, 'mp4')).toBe(
      `workspaces/${ws}/projects/${project}/originals/${video}.mp4`,
    );
    expect(projectPrefix(ws, project)).toBe(`workspaces/${ws}/projects/${project}/`);
  });

  it('refuses anything that is not a UUID, so keys cannot be traversed or injected', () => {
    for (const bad of ['../../etc/passwd', `${ws}/../x`, '', 'abc', `${ws}\n`, `${ws}/`]) {
      expect(() => projectPrefix(bad, project)).toThrow();
      expect(() => projectPrefix(ws, bad)).toThrow();
      expect(() => originalVideoKey(ws, project, bad, 'mp4')).toThrow();
    }
  });

  it('sanitizes display file names: no paths, no control characters, bounded length', () => {
    expect(sanitizeFileName('C:\\Users\\me\\clip.mp4')).toBe('clip.mp4');
    expect(sanitizeFileName('../../etc/passwd.mp4')).toBe('passwd.mp4');
    expect(sanitizeFileName('a\u0000b\nc.mp4')).toBe('abc.mp4');
    const long = sanitizeFileName(`${'x'.repeat(400)}.mp4`);
    expect(long.length).toBe(255);
    expect(long.endsWith('.mp4')).toBe(true);
  });
});
