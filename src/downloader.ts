import { mkdirSync, existsSync, writeFileSync, readFileSync } from 'fs';
import path from 'path';
import type { BrowserContext } from 'playwright';
import type { Course, Project, Submission, DownloadOptions, ProjectManifest } from './types.js';
import { discoverSubmissions, fetchTestResults } from './scraper.js';
import { throttledDelay, withRetry } from './throttle.js';
import { progress } from './progress.js';

export const DEFAULT_OUTPUT_DIR = path.join(process.cwd(), 'output');

// ── Submission filtering ─────────────────────────────────────────────────────

export function filterSubmissions(
  submissions: Submission[],
  filter: DownloadOptions['submissionFilter'],
): Submission[] {
  if (submissions.length === 0) return [];

  switch (filter) {
    case 'latest':
      return [submissions[0]]; // Marmoset lists newest first

    case 'best': {
      // Pick submission with the highest score; fall back to latest
      const scored = submissions.filter(s => s.score != null);
      if (scored.length === 0) return [submissions[0]];
      return [scored.sort((a, b) => parseScore(b.score) - parseScore(a.score))[0]];
    }

    case 'all':
    default:
      return submissions;
  }
}

// ── Directory helpers ────────────────────────────────────────────────────────

export function projectOutputDir(
  outputDir: string,
  course: Course,
  project: Project,
): string {
  return path.join(
    outputDir,
    sanitizePath(course.accountDir || 'default'),
    sanitizePath(course.term || 'unknown-term'),
    sanitizePath(course.name),
    sanitizePath(project.name),
  );
}

export function submissionOutputDir(
  outputDir: string,
  course: Course,
  project: Project,
  submission: Submission,
): string {
  const base = projectOutputDir(outputDir, course, project);
  return path.join(base, sanitizePath(submission.id));
}

// ── Manifest ─────────────────────────────────────────────────────────────────

const MANIFEST_FILE = 'manifest.json';

export function loadManifest(dir: string): ProjectManifest | null {
  const file = path.join(dir, MANIFEST_FILE);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as ProjectManifest;
  } catch {
    return null;
  }
}

export function saveManifest(dir: string, manifest: ProjectManifest): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, MANIFEST_FILE), JSON.stringify(manifest, null, 2));
}

// ── Scrape-only (no file downloads) ──────────────────────────────────────────

export async function scrapeProjectSubmissions(
  context: BrowserContext,
  course: Course,
  project: Project,
  filter: DownloadOptions['submissionFilter'],
): Promise<Submission[]> {
  progress.step(`Fetching submissions for ${project.name}...`);
  const allSubmissions = await discoverSubmissions(context, project);
  if (allSubmissions.length === 0) {
    progress.warn(`No submissions found for ${project.name}`);
    return [];
  }
  return filterSubmissions(allSubmissions, filter);
}

// ── Core download logic ───────────────────────────────────────────────────────

export async function downloadProject(
  context: BrowserContext,
  course: Course,
  project: Project,
  opts: DownloadOptions,
): Promise<Submission[]> {
  const projDir = projectOutputDir(opts.outputDir, course, project);

  // Incremental: check if already fully downloaded
  if (!opts.overwrite) {
    const existing = loadManifest(projDir);
    if (existing) {
      progress.info(`Skipping ${project.name} (already downloaded, use --overwrite to re-download)`);
      return existing.submissions;
    }
  }

  progress.step(`Fetching submissions for ${project.name}...`);
  const allSubmissions = await discoverSubmissions(context, project);

  if (allSubmissions.length === 0) {
    progress.warn(`No submissions found for ${project.name}`);
    return [];
  }

  const toDownload = filterSubmissions(allSubmissions, opts.submissionFilter);
  progress.info(`${toDownload.length} submission(s) to download`);

  const downloaded: Submission[] = [];

  for (let i = 0; i < toDownload.length; i++) {
    const sub = toDownload[i];
    progress.counter(i + 1, toDownload.length, `submissions`);

    const subDir = submissionOutputDir(opts.outputDir, course, project, sub);
    mkdirSync(subDir, { recursive: true });

    // Download the zip file if available
    if (sub.downloadUrl) {
      await downloadFile(context, sub.downloadUrl, subDir, sub);
    }

    // Fetch test results if view URL is available
    if (sub.viewUrl) {
      try {
        sub.testResults = await fetchTestResults(context, sub, sub.viewUrl);
      } catch (err) {
        progress.warn(`Could not fetch test results for ${sub.id}: ${(err as Error).message}`);
      }
    }

    // Save per-submission metadata
    writeFileSync(
      path.join(subDir, 'submission.json'),
      JSON.stringify(sub, null, 2),
    );

    downloaded.push(sub);
    await throttledDelay(800, 400);
  }

  // Save project manifest
  const manifest: ProjectManifest = {
    exportedAt: new Date().toISOString(),
    course,
    project,
    submissions: downloaded,
  };
  saveManifest(projDir, manifest);

  return downloaded;
}

async function downloadFile(
  context: BrowserContext,
  url: string,
  destDir: string,
  submission: Submission,
): Promise<void> {
  await withRetry(async () => {
    const page = await context.newPage();
    try {
      // Use Playwright's download handling.
      // page.goto throws 'Download is starting' when the server returns a binary file
      // (the load event never fires). Ignore that error — the download event is what matters.
      const [download] = await Promise.all([
        page.waitForEvent('download', { timeout: 30_000 }),
        page.goto(url).catch(() => {}),
      ]);

      const suggestedName = download.suggestedFilename() || `submission-${submission.id}.zip`;
      await download.saveAs(path.join(destDir, suggestedName));
    } finally {
      await page.close();
    }
  });
}

// ── Utilities ────────────────────────────────────────────────────────────────

function sanitizePath(name: string): string {
  const result = name
    .replace(/[<>:"/\\|?*]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 100);
  return result || 'unnamed';
}

function parseScore(score: string | undefined): number {
  if (!score) return 0;
  const match = score.match(/(\d+(?:\.\d+)?)/);
  return match ? parseFloat(match[1]) : 0;
}
