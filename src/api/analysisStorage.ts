/**
 * Purpose: keep saved analysis snapshots on this device when no workspace API is deployed (e.g. Vercel).
 * Owns: list/read/save under analyses/ paths in localStorage.
 */
const STORAGE_KEY = 'stress-analyst:saved-analyses:v1';

export interface StoredAnalysisFile {
  path: string;
  size: number;
  name: string;
  savedAt?: string;
  analysisType?: string;
  slug?: string;
}

interface StoredAnalysis {
  path: string;
  content: string;
  size: number;
}

function loadAll(): StoredAnalysis[] {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is StoredAnalysis =>
        Boolean(item)
        && typeof item === 'object'
        && typeof (item as StoredAnalysis).path === 'string'
        && typeof (item as StoredAnalysis).content === 'string'
        && typeof (item as StoredAnalysis).size === 'number',
    );
  } catch {
    return [];
  }
}

function persistAll(items: StoredAnalysis[]): void {
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
}

export function listStoredAnalyses(
  parseFilename: (path: string) => Pick<StoredAnalysisFile, 'name' | 'savedAt' | 'analysisType' | 'slug'>,
): StoredAnalysisFile[] {
  return loadAll()
    .map((item) => ({
      path: item.path,
      size: item.size,
      ...parseFilename(item.path),
    }))
    .sort((a, b) => {
      const aKey = a.savedAt ?? a.name;
      const bKey = b.savedAt ?? b.name;
      return bKey.localeCompare(aKey);
    });
}

export function readStoredAnalysis(path: string): string {
  const match = loadAll().find((item) => item.path === path);
  if (!match) throw new Error(`Saved analysis not found: ${path}`);
  return match.content;
}

export function saveStoredAnalysis(path: string, content: string): StoredAnalysisFile {
  const size = new Blob([content]).size;
  const items = loadAll().filter((item) => item.path !== path);
  items.push({ path, content, size });
  persistAll(items);
  return { path, size, name: path.replace(/^analyses\//, '') };
}

/** True when a fetch response looks like the SPA shell, not JSON from an API. */
export function responseLooksLikeHtml(res: Response, text: string): boolean {
  const ctype = res.headers.get('content-type') ?? '';
  if (ctype.includes('text/html')) return true;
  const trimmed = text.trimStart();
  return trimmed.startsWith('<!') || trimmed.startsWith('<html');
}