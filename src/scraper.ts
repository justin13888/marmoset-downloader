/**
 * Marmoset page scraper.
 *
 * Selectors are based on Marmoset's JSP/table-based HTML structure, verified
 * against saved fixture pages. If selectors break after a Marmoset update,
 * they are centralized below in the SEL constant for easy adjustment.
 *
 * Page hierarchy:
 *   Root (/) → lists term instances as <a> links with "marmoset-" in href
 *   Term login (/marmoset-w23-f23/) → PerformLogin form per user
 *   Course list (/marmoset-w23-f23/view/index.jsp) → <ul><li> of courses
 *   Course page (/marmoset-w23-f23/view/course.jsp?coursePK=N) → project table
 */
import type { BrowserContext, Page } from 'playwright';
import type { Course, InstanceAccount, Project, Submission, TestResult, TermInstance } from './types.js';
import { throttledDelay, withRetry } from './throttle.js';
import { MARMOSET_BASE, createSessionContext } from './auth.js';
import { progress } from './progress.js';

// ── Selector constants ───────────────────────────────────────────────────────
const SEL = {
  // Root page: each term instance has a link with "marmoset-" in the href
  termInstanceLink: 'a[href*="marmoset-"]',
  termInstanceName: 'b',

  // Term login page: each row with a PerformLogin form = one account
  loginForm: 'form[name="PerformLogin"]',
  loginSubmit: 'input[type="submit"]',
  loginRow: 'table tr.r0, table tr.r1',

  // Course list (view/index.jsp): <ul><li><a href="...course.jsp?coursePK=N">
  courseListItem: 'ul li a[href*="course.jsp"]',

  // Course page: project rows use alternating r0/r1 classes (skips header)
  projectRow: 'table tr.r0, table tr.r1',
  projectViewLink: 'a[href*="project.jsp?projectPK"]',

  // Project page: submission table rows — case-insensitive to match "DownloadSubmission"
  downloadLink: 'a[href*="DownloadSubmission"], a[href*="download" i]',
} as const;

// ── Term instance discovery ───────────────────────────────────────────────────

export async function discoverTermInstances(context: BrowserContext): Promise<TermInstance[]> {
  const page = await context.newPage();
  try {
    return await withRetry(async () => {
      await throttledDelay(1500, 500);
      await page.goto(MARMOSET_BASE, { waitUntil: 'networkidle', timeout: 20_000 });
      const instances = await parseTermInstances(page);

      if (instances.length === 0) {
        const currentUrl = page.url();
        const bodySnippet = await page.locator('body').first().innerHTML()
          .then(html => html.substring(0, 500))
          .catch(() => '(could not read body)');
        progress.warn(`Page URL: ${currentUrl}`);
        progress.info(`Body preview: ${bodySnippet}`);
      }

      return instances;
    });
  } finally {
    await page.close();
  }
}

async function parseTermInstances(page: Page): Promise<TermInstance[]> {
  // Find all links whose href contains "marmoset-" (the term instance URL pattern).
  // We search for <a> directly rather than via p:has(a[...]) because the malformed
  // HTML on the root page (<p><table>...</table>) causes browser DOM error recovery
  // to reparent elements outside their <p> wrappers, breaking the :has() selector.
  const links = page.locator(SEL.termInstanceLink);
  const count = await links.count();
  const instances: TermInstance[] = [];
  const seenUrls = new Set<string>();

  for (let i = 0; i < count; i++) {
    const linkEl = links.nth(i);
    const rawHref = (await linkEl.getAttribute('href')) ?? '';
    if (!rawHref) continue;

    const url = resolveUrl(rawHref);
    const normalizedUrl = url.endsWith('/') ? url : url + '/';
    if (seenUrls.has(normalizedUrl)) continue;
    seenUrls.add(normalizedUrl);

    // Try to find a <b> sibling in the parent container for the display name
    let name = '';
    try {
      const parent = linkEl.locator('..');
      const boldEl = parent.locator(SEL.termInstanceName).first();
      if ((await boldEl.count()) > 0) {
        name = ((await boldEl.textContent()) ?? '').trim();
      }
    } catch { /* parent walk failed — fall through to URL-based name */ }

    if (!name) {
      const match = rawHref.match(/marmoset-([\w-]+)/i);
      name = match ? match[1].toUpperCase() : rawHref;
    }

    instances.push({ name, url: normalizedUrl });
  }

  return instances;
}

// ── Per-instance account discovery & authentication ───────────────────────────

async function parseInstanceAccounts(page: Page): Promise<InstanceAccount[]> {
  const rows = page.locator(SEL.loginRow);
  const count = await rows.count();
  const accounts: InstanceAccount[] = [];

  for (let i = 0; i < count; i++) {
    const row = rows.nth(i);
    if ((await row.locator(SEL.loginForm).count()) === 0) continue;

    const cells = row.locator('td.description');
    const displayName = ((await cells.nth(0).textContent()) ?? '').trim();
    const dirName = ((await cells.nth(1).textContent()) ?? '').trim();
    if (!dirName) continue;

    accounts.push({ dirName, displayName: displayName || dirName });
  }

  return accounts;
}

export async function discoverInstanceAccounts(
  _context: BrowserContext,
  instance: TermInstance,
): Promise<InstanceAccount[]> {
  // Use a clean context (instance cookies stripped) so we always see the login
  // page, even if AUTH_FILE had stale instance cookies from a previous session.
  const cleanCtx = await createSessionContext();
  const page = await cleanCtx.newPage();
  try {
    return await withRetry(async () => {
      await throttledDelay(1500, 500);
      await page.goto(instance.url, { waitUntil: 'networkidle', timeout: 20_000 });
      const form = page.locator(SEL.loginForm).first();
      if ((await form.count()) === 0) {
        // No login page shown — single-account instance
        return [{ dirName: 'default', displayName: 'default' }];
      }
      const accounts = await parseInstanceAccounts(page);
      return accounts.length > 0 ? accounts : [{ dirName: 'default', displayName: 'default' }];
    });
  } finally {
    await page.close();
    await cleanCtx.close();
  }
}

export async function authenticateAsAccount(
  context: BrowserContext,
  instance: TermInstance,
  accountIndex: number,
): Promise<string> {
  // Returns the landing URL after PerformLogin so callers can detect
  // where Marmoset sent us (e.g. course.jsp for single-course group accounts).
  const page = await context.newPage();
  try {
    return await withRetry(async () => {
      await throttledDelay(1500, 500);
      await page.goto(instance.url, { waitUntil: 'networkidle', timeout: 20_000 });
      const forms = page.locator(SEL.loginForm);
      if ((await forms.count()) === 0) {
        progress.info(`    Already authenticated, landing at: ${page.url()}`);
        return page.url();
      }
      const form = forms.nth(accountIndex);
      const submitBtn = form.locator(SEL.loginSubmit).first();
      await submitBtn.click();
      await page.waitForLoadState('networkidle', { timeout: 15_000 });
      const landingUrl = page.url();
      progress.info(`    Authenticated → ${landingUrl}`);
      return landingUrl;
    });
  } finally {
    await page.close();
  }
}

// ── Course discovery ──────────────────────────────────────────────────────────

export async function discoverCourses(
  context: BrowserContext,
  instanceUrl: string,
  landingUrl: string,
): Promise<Course[]> {
  const page = await context.newPage();
  try {
    return await withRetry(async () => {
      await throttledDelay(1500, 500);

      // If PerformLogin landed on a course page, we already have the course —
      // navigate there directly. Otherwise fall back to view/index.jsp.
      const targetUrl = landingUrl.includes('course.jsp')
        ? landingUrl
        : `${instanceUrl}view/index.jsp`;

      progress.info(`    Course discovery → ${targetUrl}`);
      await page.goto(targetUrl, { waitUntil: 'networkidle', timeout: 20_000 });
      const finalUrl = page.url();

      if (finalUrl.includes('course.jsp')) {
        const courses = await parseCourseFromCoursePage(page);
        progress.info(`    Found course page: ${courses.map(c => `${c.name} [coursePK=${c.id}]`).join(', ')}`);
        return courses;
      }

      if (!finalUrl.includes('index.jsp')) {
        throw new Error(`Unexpected URL after course discovery navigation: ${finalUrl}`);
      }

      const courses = await parseCourseList(page);
      progress.info(`    Found ${courses.length} course(s): ${courses.map(c => `${c.name} [coursePK=${c.id}]`).join(', ')}`);
      return courses;
    });
  } finally {
    await page.close();
  }
}

async function parseCourseList(page: Page): Promise<Course[]> {
  // Course links are in <ul><li><a href="...course.jsp?coursePK=N"> CS136 (Winter 2023):
  const links = page.locator(SEL.courseListItem);
  const count = await links.count();
  const courses: Course[] = [];

  for (let i = 0; i < count; i++) {
    const link = links.nth(i);
    const href = await link.getAttribute('href');
    const rawText = ((await link.textContent()) ?? '').trim();

    if (!href || !rawText) continue;

    const url = resolveUrl(href);
    const id = extractParam(href, 'coursePK') ?? extractLastPathSegment(href);

    // "CS136 (Winter 2023):" → name="CS136", term="Winter 2023"
    const match = rawText.match(/^(\S+)\s*\(([^)]+)\)/);
    const name = match ? match[1] : rawText.replace(/:$/, '').trim();
    const term = match ? match[2] : '';

    courses.push({ id, name, term, url, accountDir: '' });
  }

  return courses;
}

async function parseCourseFromCoursePage(page: Page): Promise<Course[]> {
  // We're already on the course page — the URL itself is the authoritative source
  // for the course ID and URL. Extract name/term from the <h1> text content.
  // Format: "CS246_PROJECT, Fall 2023: "
  const url = page.url();
  const id = extractParam(url, 'coursePK') ?? extractLastPathSegment(url);

  const h1Text = ((await page.locator('h1').first().textContent()) ?? '').trim().replace(/\s+/g, ' ');
  const commaIdx = h1Text.indexOf(',');
  const name = commaIdx > -1 ? h1Text.slice(0, commaIdx).trim() : h1Text.replace(/:$/, '').trim();
  const termRaw = commaIdx > -1 ? h1Text.slice(commaIdx + 1).trim() : '';
  const term = termRaw.replace(/:?\s*$/, '').trim();

  if (!id || !name) throw new Error(`Could not parse course info from page: ${url} (h1="${h1Text}")`);

  return [{ id, name, term, url, accountDir: '' }];
}

// ── Project discovery ─────────────────────────────────────────────────────────

export async function discoverProjects(
  context: BrowserContext,
  course: Course,
): Promise<Project[]> {
  const page = await context.newPage();
  try {
    return await withRetry(async () => {
      await throttledDelay(1500, 500);
      await page.goto(course.url, { waitUntil: 'networkidle', timeout: 20_000 });
      return parseProjectList(page, course);
    });
  } finally {
    await page.close();
  }
}

async function parseProjectList(page: Page, course: Course): Promise<Project[]> {
  // Project rows use alternating tr.r0 / tr.r1 classes (header row is plain <tr>)
  // Columns: project name | view link | submit link | due date | title (td.description)
  const rows = page.locator(SEL.projectRow);
  const count = await rows.count();
  const projects: Project[] = [];

  for (let i = 0; i < count; i++) {
    const row = rows.nth(i);
    const cells = row.locator('td');
    const cellCount = await cells.count();
    if (cellCount < 2) continue;

    // td[0]: project name (the link goes to the course page, not the project page)
    const name = ((await cells.nth(0).textContent()) ?? '').trim();
    if (!name) continue;

    // td[1]: "view" link → actual project URL (project.jsp?projectPK=N)
    const viewLink = row.locator(SEL.projectViewLink).first();
    if ((await viewLink.count()) === 0) continue;
    const viewHref = await viewLink.getAttribute('href');
    if (!viewHref) continue;

    const url = resolveUrl(viewHref);
    const id = extractParam(viewHref, 'projectPK') ?? extractLastPathSegment(viewHref);

    // td[3]: due date
    const dueDate = cellCount > 3 ? ((await cells.nth(3).textContent()) ?? '').trim() : undefined;

    // td[4] (td.description): title
    const title = cellCount > 4 ? ((await cells.nth(4).textContent()) ?? '').trim() : undefined;

    projects.push({
      id,
      name,
      courseId: course.id,
      courseName: course.name,
      term: course.term,
      dueDate: dueDate || undefined,
      submissionCount: 0, // not shown on the course listing page
      testSummary: title || undefined,
      url,
    });
  }

  return projects;
}

// ── Submission discovery ──────────────────────────────────────────────────────

export async function discoverSubmissions(
  context: BrowserContext,
  project: Project,
): Promise<Submission[]> {
  const page = await context.newPage();
  try {
    return await withRetry(async () => {
      await throttledDelay(1500, 500);
      await page.goto(project.url, { waitUntil: 'networkidle', timeout: 20_000 });
      return parseSubmissionList(page, project);
    });
  } finally {
    await page.close();
  }
}

async function parseSubmissionList(page: Page, project: Project): Promise<Submission[]> {
  const rows = page.locator('table tbody tr, table tr:not(:first-child)');
  const count = await rows.count();
  const submissions: Submission[] = [];

  for (let i = 0; i < count; i++) {
    const row = rows.nth(i);
    const cells = row.locator('td');
    const cellCount = await cells.count();

    if (cellCount < 2) continue;

    // Columns: [#, submitted, public_score, test_results, download]
    const submissionNumber = ((await cells.nth(0).textContent()) ?? '').trim();
    const timestampText = ((await cells.nth(1).textContent()) ?? '').trim();

    // Skip header rows and non-data rows (header uses <th>, but guard against edge cases)
    if (!submissionNumber || submissionNumber === '#' || !/^\d+$/.test(submissionNumber)) continue;

    const scoreText = cellCount > 2 ? ((await cells.nth(2).textContent()) ?? '').trim() : undefined;

    // No dedicated status column in Marmoset — derive from score presence
    const status = scoreText ? 'graded' : 'submitted';

    const dlLink = row.locator(SEL.downloadLink).first();
    const dlHref = (await dlLink.count()) > 0 ? await dlLink.getAttribute('href') : null;

    // Prefer the view link (submission.jsp?submissionPK=N) for ID extraction
    const rowLink = row.locator('a').first();
    const rowHref = (await rowLink.count()) > 0 ? await rowLink.getAttribute('href') : null;
    const id =
      (rowHref ? extractParam(rowHref, 'submissionPK') ?? extractParam(rowHref, 'submissionId') : null) ??
      (dlHref ? extractParam(dlHref, 'submissionPK') : null) ??
      `sub-${i}`;

    submissions.push({
      id,
      projectId: project.id,
      projectName: project.name,
      courseName: project.courseName,
      term: project.term,
      timestamp: timestampText,
      status,
      score: scoreText || undefined,
      downloadUrl: dlHref ? resolveUrl(dlHref) : undefined,
      viewUrl: rowHref ? resolveUrl(rowHref) : undefined,
      testResults: [],
    });
  }

  return submissions;
}

// ── Test result scraping ──────────────────────────────────────────────────────

export async function fetchTestResults(
  context: BrowserContext,
  submission: Submission,
  submissionPageUrl: string,
): Promise<TestResult[]> {
  const page = await context.newPage();
  try {
    return await withRetry(async () => {
      await throttledDelay(1500, 500);
      await page.goto(submissionPageUrl, { waitUntil: 'networkidle', timeout: 20_000 });
      return parseTestResults(page);
    });
  } finally {
    await page.close();
  }
}

async function parseTestResults(page: Page): Promise<TestResult[]> {
  const results: TestResult[] = [];
  // Use table.testResults to avoid matching unrelated tables
  const rows = page.locator('table.testResults tr');
  const count = await rows.count();

  for (let i = 1; i < count; i++) {
    const row = rows.nth(i);
    const cells = row.locator('td');
    const cellCount = await cells.count();
    if (cellCount < 2) continue;

    // Verified column layout: [type, test#, outcome, points, name, short_result, long_result]
    const typeText = ((await cells.nth(0).textContent()) ?? '').trim().toLowerCase();
    const testNumberText = ((await cells.nth(1).textContent()) ?? '').trim();
    const outcomeText = ((await cells.nth(2).textContent()) ?? '').trim().toLowerCase();
    const pointsText = cellCount > 3 ? ((await cells.nth(3).textContent()) ?? '').trim() : '';
    const name = cellCount > 4 ? ((await cells.nth(4).textContent()) ?? '').trim() : '';
    const shortResult = cellCount > 5 ? ((await cells.nth(5).textContent()) ?? '').trim() : undefined;
    const longResult = cellCount > 6 ? ((await cells.nth(6).textContent()) ?? '').trim() : undefined;

    if (!name) continue;

    const type = classifyTestType(typeText);
    const passed = outcomeText === 'passed';
    const testNumber = testNumberText ? parseInt(testNumberText, 10) : undefined;
    const points = pointsText ? parseFloat(pointsText) : undefined;

    results.push({
      name,
      type,
      passed,
      testNumber: Number.isNaN(testNumber) ? undefined : testNumber,
      points: Number.isNaN(points) ? undefined : points,
      outcome: outcomeText || undefined,
      shortResult: shortResult || undefined,
      output: longResult || undefined,
    });
  }

  return results;
}

function classifyTestType(text: string): TestResult['type'] {
  if (text.includes('secret')) return 'secret';
  if (text.includes('release')) return 'release';
  return 'public';
}

// ── URL utilities ─────────────────────────────────────────────────────────────

function resolveUrl(href: string): string {
  if (href.startsWith('http')) return href;
  return `${MARMOSET_BASE}${href.startsWith('/') ? '' : '/'}${href}`;
}

function extractParam(url: string, param: string): string | null {
  try {
    const u = new URL(url, MARMOSET_BASE);
    return u.searchParams.get(param);
  } catch {
    const match = url.match(new RegExp(`[?&]${param}=([^&]+)`));
    return match ? match[1] : null;
  }
}

function extractLastPathSegment(url: string): string {
  return url.split('/').filter(Boolean).pop() ?? url;
}
