/**
 * Canonicalize a workspace-relative POSIX path for cache, checkpoint, read-lock, and replay keys.
 * Preserves leading or escaping `..` segments so traversal paths never alias workspace files.
 * Author: Tanner
 */
export function normalizeWorkspacePath(rawPath: string): string {
  const trimmed = rawPath.replace(/\\/g, '/').trim();
  if (!trimmed) return '';
  const segments: string[] = [];
  for (const segment of trimmed.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (segments.length > 0 && segments[segments.length - 1] !== '..') {
        segments.pop();
      } else {
        segments.push('..');
      }
      continue;
    }
    segments.push(segment);
  }
  return segments.join('/');
}
