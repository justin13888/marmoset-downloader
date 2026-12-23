#!/usr/bin/env bun
/**
 * Archives every Marmoset submission and test result you can access.
 *
 *   bun archive.ts           log in, scrape, verify and pack (needs a clean, pushed commit)
 *   bun archive.ts --draft   log in, scrape and verify only (works on a dirty tree)
 *
 * Any surprise (unknown column, failed download, wrong count) stops the run.
 * Running the same command again continues where it stopped.
 */
import { execFileSync } from 'node:child_process';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  renameSync, rmSync, utimesSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';
import { constants, crc32, zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import * as cheerio from 'cheerio';
import { chromium, type APIResponse, type Browser, type BrowserContext } from 'playwright';
import * as yauzl from 'yauzl';
import pkg from './package.json';

// Zip entries carry local times; Marmoset runs in Waterloo.
process.env.TZ = 'America/Toronto';

const BASE_URL = 'https://marmoset.student.cs.uwaterloo.ca/';
const ROOT = import.meta.dir;
const STATE_DIR = path.join(ROOT, '.marmoset');
const SESSION_FILE = path.join(STATE_DIR, 'session.json');
const DIST_DIR = path.join(ROOT, 'dist');

// ── Types ────────────────────────────────────────────────────────────────────

export interface InstanceLink { id: string; title: string; url: string }
export interface AccountForm {
  user: string;
  displayName: string;
  isGroup: boolean;
  action: string;
  fields: Record<string, string>;
}
export interface CourseLink { pk: number; name: string; term: string; url: string }
export interface ProjectLink { pk: number; name: string; title: string; url: string }
export interface SubmissionLink {
  pk: number;
  attempt: number;
  submittedAt: string;
  scores: Record<string, string>;
  releaseTestedAt: string | null;
  pageUrl: string;
  downloadUrl: string;
}
export interface ProjectPage { deadline: string; lateDeadline: string | null; submissions: SubmissionLink[] }
export interface TestResult {
  type: string;
  number: number;
  outcome: string;
  points: number;
  name: string;
  shortResult: string;
  longResult: string;
}
export interface SubmissionPage {
  attempt: number;
  tests: TestResult[];
  /** Compiler or build errors, when the submission never got as far as the tests. */
  buildError: string | null;
  testRun: string;
}

export interface SubmissionRecord {
  instance: string;
  account: string;
  term: string;
  course: string;
  project: string;
  submissionPk: number;
  attempt: number;
  submittedAt: string;
  scores: Record<string, string>;
  releaseTestedAt: string | null;
  /** False when the upload could not be unpacked safely and was kept as one file. */
  unpacked: boolean;
  /** Hash of the original upload, which is stored unpacked. */
  zipSha256: string;
  testRun: string;
  buildError: string | null;
  tests: TestResult[];
}

interface ProjectEntry {
  pk: number;
  name: string;
  title: string;
  path: string;
  deadline: string;
  lateDeadline: string | null;
  submissions: number;
}
interface CourseEntry { pk: number; name: string; term: string; projects: ProjectEntry[] }
interface InstanceEntry {
  id: string;
  title: string;
  url: string;
  accounts: { user: string; displayName: string; courses: CourseEntry[] }[];
}

// ── Parsing ──────────────────────────────────────────────────────────────────
// Pure functions over page HTML. They throw on anything they do not recognise,
// so a changed page can never silently produce an incomplete archive.

type Page = cheerio.CheerioAPI;

const squash = (text: string): string => text.replace(/\s+/g, ' ').trim();

function fail(message: string): never {
  throw new Error(message);
}

function toInt(text: string, what: string): number {
  return /^\d+$/.test(text) ? Number(text) : fail(`Expected a number for ${what}, got "${text}"`);
}

function pkParam(url: string, name: string): number {
  return toInt(new URL(url).searchParams.get(name) ?? '', `${name} in ${url}`);
}

/** Data rows of the first table whose headers match, or null. Merged cells are repeated per column. */
function tableRows($: Page, matches: (headers: string[]) => boolean) {
  for (const table of $('table').toArray()) {
    const headers = $(table).find('th').toArray().map(th => squash($(th).text()));
    if (!matches(headers)) continue;
    const rows = $(table).find('tr').toArray()
      .filter(tr => $(tr).children('td').length > 0)
      .map(tr => $(tr).children('td').toArray()
        .flatMap(td => Array.from({ length: Number($(td).attr('colspan') ?? 1) }, () => $(td))));
    // Projects without public tests have a "result" column, and Marmoset then
    // leaves the headers of the two release columns out while still filling them.
    if (headers[2] === 'result' && rows.some(row => row.length === headers.length + 2)) {
      headers.splice(3, 0, 'release tests score', 'release tested');
    }
    for (const row of rows) {
      if (row.length !== headers.length) fail(`Table row has ${row.length} cells, expected ${headers.length}`);
    }
    return { headers, rows };
  }
  return null;
}

const sameHeaders = (expected: string[]) => (actual: string[]) => actual.join('|') === expected.join('|');

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "Fri, 28 Mar 2025 at 10:07 PM" → "2025-03-28T22:07" (Waterloo local time) */
export function parseDate(text: string): string {
  const m = squash(text).match(/^\w{3}, (\d{2}) (\w{3}) (\d{4}) at (\d{2}):(\d{2}) (AM|PM)$/);
  const month = m ? MONTHS.indexOf(m[2]!) + 1 : 0;
  if (!m || month === 0) return fail(`Unrecognised date "${squash(text)}"`);
  const hour = (Number(m[4]) % 12) + (m[6] === 'PM' ? 12 : 0);
  return `${m[3]}-${String(month).padStart(2, '0')}-${m[1]}T${String(hour).padStart(2, '0')}:${m[5]}`;
}

/** "Thu, 10 Jul at 11:56 PM" has no year: it is the first such date at or after `since`. */
export function parseDateAfter(text: string, since: string): string {
  const year = Number(since.slice(0, 4));
  for (const y of [year, year + 1]) {
    const date = parseDate(squash(text).replace(/^(\w{3}, \d{2} \w{3}) at /, `$1 ${y} at `));
    if (date >= since) return date;
  }
  return fail(`Date "${squash(text)}" is not after ${since}`);
}

/** Past-term instances linked from the front page. */
export function parseInstances(html: string): InstanceLink[] {
  const $ = cheerio.load(html);
  const found = new Map<string, InstanceLink>();
  for (const a of $('a[href*="/marmoset-"]').toArray()) {
    const url = new URL($(a).attr('href')!, BASE_URL).href;
    const id = url.match(/^https:\/\/[^/]+\/marmoset-([\w-]+)\/$/)?.[1] ?? fail(`Unrecognised instance link ${url}`);
    const title = squash($(a).closest('p').find('b').first().text());
    found.set(id, { id, title: title || id, url });
  }
  return found.size > 0 ? [...found.values()] : fail('No Marmoset instances on the front page');
}

/** Accounts offered by a "login as" page. An empty list means no access to that instance. */
export function parseAccounts(html: string, pageUrl: string): AccountForm[] {
  const $ = cheerio.load(html);
  const self = squash($('body').text()).match(/Hi (\S+), please login as one of the users/)?.[1]
    ?? fail(`Not an account selection page: ${pageUrl}`);
  const table = tableRows($, sameHeaders(['Name', 'directory name', 'Authenticate']))
    ?? fail(`No account table on ${pageUrl}`);
  return table.rows.map(([name, dir, auth]) => {
    const form = auth!.find('form[name="PerformLogin"]');
    if (form.length !== 1) fail(`Expected one login form per account on ${pageUrl}`);
    const fields: Record<string, string> = {};
    for (const input of form.find('input[name]').toArray()) {
      fields[$(input).attr('name')!] = $(input).attr('value') ?? '';
    }
    const user = squash(dir!.text());
    return {
      user: user || fail(`Account without a directory name on ${pageUrl}`),
      displayName: squash(name!.text()),
      isGroup: user !== self,
      action: new URL(form.attr('action') ?? '', pageUrl).href,
      fields,
    };
  });
}

/** The account a page was served for, from its breadcrumb. */
export function parseLoggedInUser(html: string): string | null {
  const $ = cheerio.load(html);
  const text = squash($('div.breadcrumb p').last().text());
  return text.match(/^(\S+) :/)?.[1] ?? null;
}

const TERM = /^(Winter|Spring|Fall) \d{4}$/;

export function parseCourseList(html: string, pageUrl: string): CourseLink[] {
  const $ = cheerio.load(html);
  if (squash($('h1').first().text()) !== 'Courses') fail(`Not a course list: ${pageUrl}`);
  return $('a[href*="course.jsp?coursePK="]').toArray().map(a => {
    const url = new URL($(a).attr('href')!, pageUrl).href;
    const text = squash($(a).text());
    const m = text.match(/^(.+) \((\w+ \d{4})\) ?:?$/);
    if (!m || !TERM.test(m[2]!)) return fail(`Unrecognised course "${text}" on ${pageUrl}`);
    return { pk: pkParam(url, 'coursePK'), name: m[1]!, term: m[2]!, url };
  });
}

export function parseCoursePage(html: string, pageUrl: string): { course: CourseLink; projects: ProjectLink[] } {
  const $ = cheerio.load(html);
  const heading = squash($('h1').first().text());
  const m = heading.match(/^(.+?) ?, (\w+ \d{4}) ?:?/);
  if (!m || !TERM.test(m[2]!)) return fail(`Not a course page: ${pageUrl}`);
  const table = tableRows($, sameHeaders(['project', 'submissions', 'web submission', 'Due', 'Title']))
    ?? fail(`No project table on ${pageUrl}`);
  const projects = table.rows.map(row => {
    const name = squash(row[0]!.text());
    const href = row[1]!.find('a[href*="project.jsp?projectPK="]').attr('href')
      ?? fail(`No submissions link for project "${name}" on ${pageUrl}`);
    const url = new URL(href, pageUrl).href;
    return { pk: pkParam(url, 'projectPK'), name, title: squash(row[4]!.text()), url };
  });
  return { course: { pk: pkParam(pageUrl, 'coursePK'), name: m[1]!, term: m[2]!, url: pageUrl }, projects };
}

export function parseProjectPage(html: string, pageUrl: string): ProjectPage {
  const $ = cheerio.load(html);
  const body = squash($('body').text());
  const date = String.raw`\w{3}, \d{2} \w{3} \d{4} at \d{2}:\d{2} [AP]M`;
  const m = body.match(new RegExp(`Deadline: (${date})(?: ?\\(Late: (${date}) ?\\))?`))
    ?? fail(`No deadline on ${pageUrl}`);
  const table = tableRows($, h => h[0] === '#') ?? fail(`No submissions table on ${pageUrl}`);
  const { headers, rows } = table;
  // Release columns only exist for projects that have release tests.
  const main = headers[2] === 'result' ? 'result' : 'public tests score';
  const columns = ['#', 'submitted', main, 'release tests score', 'release tested', 'detailed test results', 'Download'];
  const isRelease = (h: string) => h.startsWith('release');
  if (![columns, columns.filter(h => !isRelease(h))].some(known => sameHeaders(known)(headers))) {
    fail(`Unrecognised submission columns [${headers.join(', ')}] on ${pageUrl}`);
  }
  const submissions = rows.map(row => {
    const cell = (header: string) => row[headers.indexOf(header)] ?? null;
    const text = (header: string) => squash(cell(header)?.text() ?? '');
    const link = (header: string, selector: string) => new URL(
      cell(header)!.find(selector).attr('href') ?? fail(`Missing ${selector} on ${pageUrl}`), pageUrl).href;
    const submissionUrl = link('detailed test results', 'a[href*="submission.jsp?submissionPK="]');
    const downloadUrl = link('Download', 'a[href*="DownloadSubmission?submissionPK="]');
    const pk = pkParam(submissionUrl, 'submissionPK');
    if (pkParam(downloadUrl, 'submissionPK') !== pk) fail(`Mismatched links for submission ${pk} on ${pageUrl}`);
    const submittedAt = parseDate(text('submitted'));
    const scores: Record<string, string> = { [main === 'result' ? 'result' : 'public']: text(main) };
    if (cell('release tests score')) scores.release = text('release tests score');
    for (const score of Object.values(scores)) {
      if (!/^(\d+ \/ \d+|\?|compiled|did not compile)$/.test(score)) fail(`Unknown score "${score}" on ${pageUrl}`);
    }
    // One merged "did not compile" cell covers all of these columns.
    const released = text(main) === 'did not compile' ? '' : text('release tested');
    return {
      pk,
      attempt: toInt(text('#'), 'attempt'),
      submittedAt,
      scores,
      releaseTestedAt: released ? parseDateAfter(released, submittedAt) : null,
      pageUrl: submissionUrl,
      downloadUrl,
    };
  });
  submissions.sort((a, b) => a.attempt - b.attempt);
  if (new Set(submissions.map(s => s.attempt)).size !== submissions.length) fail(`Duplicate attempts on ${pageUrl}`);
  return { deadline: parseDate(m[1]!), lateDeadline: m[2] ? parseDate(m[2]) : null, submissions };
}

const TEST_TYPES = ['public', 'release', 'secret'];
const TEST_OUTCOMES = ['passed', 'failed', 'error', 'timeout'];

export function parseSubmissionPage(html: string, pageUrl: string): SubmissionPage {
  const $ = cheerio.load(html);
  const attempt = squash($('body').text()).match(/Submission #(\d+), submitted at/)?.[1]
    ?? fail(`Not a submission page: ${pageUrl}`);
  const table = tableRows($, sameHeaders(['type', 'test #', 'outcome', 'points', 'name', 'short result', 'long result']));
  const tests = (table?.rows ?? []).map(row => {
    const [type, number, outcome, points, name, shortResult] = row.map(cell => squash(cell.text())) as
      [string, string, string, string, string, string];
    if (!TEST_TYPES.includes(type)) fail(`Unknown test type "${type}" on ${pageUrl}`);
    if (!TEST_OUTCOMES.includes(outcome)) fail(`Unknown test outcome "${outcome}" on ${pageUrl}`);
    return {
      type, number: toInt(number, 'test number'), outcome, points: toInt(points, 'points'), name, shortResult,
      longResult: row[6]!.text().trim(),
    };
  });
  const sections = $('h2').toArray().map(h => squash($(h).text()));
  const failedBuild = $('h2').filter((_, h) => squash($(h).text()) === 'Compile/Build unsuccessful');
  const buildError = failedBuild.length > 0 ? failedBuild.nextAll('pre').first().text().trim() : null;
  // Two headings identify the student and attempt; the third says how testing went.
  const known = ['Test Results', 'Compile/Build unsuccessful'];
  if (sections.length !== 3 || !known.includes(sections[2]!) || (table !== null) === (buildError !== null)
    || buildError === '') {
    fail(`Unrecognised submission page [${sections.join(' | ')}]: ${pageUrl}`);
  }
  const testRun = squash($('p').toArray().map(p => $(p).text()).find(t => t.includes('submissionPk')) ?? '');
  return { attempt: Number(attempt), tests, buildError, testRun };
}

// ── File layout ──────────────────────────────────────────────────────────────

/** Makes one path segment that is valid on Linux, macOS and Windows. */
export function safeName(name: string): string {
  const safe = name.replace(/[<>:"/\\|?*\x00-\x1f\s]+/g, '-').replace(/^[-.]+|[-.]+$/g, '');
  return safe || fail(`Cannot make a folder name from "${name}"`);
}

const TERM_ORDER: Record<string, number> = { Winter: 1, Spring: 2, Fall: 3 };

/** "Winter 2023" → "2023-1-winter", so terms sort chronologically. */
export function termDir(term: string): string {
  const [season, year] = term.split(' ') as [string, string];
  return `${year}-${TERM_ORDER[season] ?? fail(`Unknown term "${term}"`)}-${season.toLowerCase()}`;
}

export function projectPath(course: CourseLink, account: { user: string; isGroup: boolean }, project: string): string {
  const suffix = account.isGroup ? `+${safeName(account.user)}` : '';
  return path.join(termDir(course.term), safeName(course.name) + suffix, safeName(project));
}

export function submissionDir(s: { attempt: number; submittedAt: string }): string {
  return `${String(s.attempt).padStart(2, '0')}_${s.submittedAt.replace(':', '')}`;
}

const MAX_UNPACKED_BYTES = 1024 ** 3;

async function unzipInto(zip: Buffer, dest: string): Promise<void> {
  // yauzl itself rejects absolute paths, "..", encrypted entries and size mismatches.
  const file = await yauzl.fromBufferPromise(zip, { lazyEntries: true });
  const directories: [string, Date][] = [];
  let total = 0;
  for await (const entry of file.eachEntry()) {
    const target = path.join(dest, entry.fileName);
    const mode = entry.externalFileAttributes >>> 16;
    const type = mode & 0o170000;
    const modified = entry.getLastModDate();
    if (entry.fileName.endsWith('/')) {
      mkdirSync(target, { recursive: true });
      directories.push([target, modified]);
      continue;
    }
    if (type !== 0 && type !== 0o100000) fail(`"${entry.fileName}" is not a regular file`);
    total += entry.uncompressedSize;
    if (total > MAX_UNPACKED_BYTES) fail('Unpacked size is over 1 GiB');
    const data = await buffer(await file.openReadStreamPromise(entry));
    if (crc32(data) !== entry.crc32) fail(`"${entry.fileName}" is corrupt`);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, data, { flag: 'wx' }); // refuses duplicate names
    chmodSync(target, mode & 0o111 ? 0o755 : 0o644);
    utimesSync(target, modified, modified);
  }
  for (const [dir, modified] of directories.reverse()) utimesSync(dir, modified, modified);
}

/** Unpacks an upload, or keeps it as one file if it is not a safe, valid zip. */
export async function storeUpload(upload: Buffer, dest: string, fallbackName: string): Promise<boolean> {
  mkdirSync(dest, { recursive: true });
  try {
    await unzipInto(upload, dest);
    return true;
  } catch (error) {
    console.warn(`    Keeping upload as a single file: ${(error as Error).message}`);
    rmSync(dest, { recursive: true });
    mkdirSync(dest);
    writeFileSync(path.join(dest, fallbackName), upload);
    return false;
  }
}

// ── Session and HTTP ─────────────────────────────────────────────────────────

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const LOGIN_TIMEOUT_MS = 10 * 60_000;
const ATTEMPTS = 4;

class SessionExpired extends Error {
  constructor() { super('The Marmoset session expired. Run the same command again to log in and continue.'); }
}

/** True for a university sign-in page (redirect or auto-submitting SAML form). */
function isSignIn(url: string, body: string): boolean {
  return new URL(url).host !== new URL(BASE_URL).host || body.includes('SAMLRequest');
}

async function request(send: () => Promise<APIResponse>): Promise<{ url: string; type: string; body: Buffer }> {
  for (let attempt = 1; ; attempt++) {
    await sleep(750 + Math.random() * 500);
    try {
      const response = await send();
      const body = await response.body();
      const type = response.headers()['content-type'] ?? '';
      if (type.includes('html') && isSignIn(response.url(), body.toString('latin1'))) throw new SessionExpired();
      if (!response.ok()) fail(`HTTP ${response.status()} from ${response.url()}`);
      return { url: response.url(), type, body };
    } catch (error) {
      if (error instanceof SessionExpired || attempt === ATTEMPTS) throw error;
      const wait = 2 ** attempt;
      console.warn(`    ${(error as Error).message.split('\n')[0]}; retrying in ${wait}s`);
      await sleep(wait * 1000);
    }
  }
}

function decode(page: { type: string; body: Buffer }): string {
  const charset = page.type.match(/charset=["']?([\w-]+)/i)?.[1] ?? 'utf-8';
  return new TextDecoder(charset, { fatal: true }).decode(page.body);
}

async function getPage(context: BrowserContext, url: string) {
  const page = await request(() => context.request.get(url, { timeout: 60_000 }));
  if (!page.type.includes('html')) fail(`Expected a page but got ${page.type} from ${url}`);
  return { url: page.url, body: page.body, html: decode(page) };
}

/** A context signed in to the university but not yet to any Marmoset account. */
async function freshContext(browser: Browser): Promise<BrowserContext> {
  const state = JSON.parse(readFileSync(SESSION_FILE, 'utf8'));
  // JSESSIONID remembers the last chosen account, so every account starts without it.
  state.cookies = state.cookies.filter((c: { name: string }) => c.name !== 'JSESSIONID');
  return browser.newContext({ storageState: state });
}

async function ensureLogin(browser: Browser): Promise<void> {
  if (existsSync(SESSION_FILE)) {
    const context = await freshContext(browser);
    try {
      await getPage(context, BASE_URL);
      return;
    } catch (error) {
      if (!(error instanceof SessionExpired)) throw error;
    } finally {
      await context.close();
    }
  }
  console.log('Log in to Marmoset in the browser window. It closes by itself when you are done.');
  const visible = await chromium.launch({ headless: false });
  try {
    const context = await visible.newContext();
    const page = await context.newPage();
    await page.goto(BASE_URL);
    await page.waitForFunction(
      host => location.host === host && document.title.includes('Submit Server'),
      new URL(BASE_URL).host,
      { timeout: LOGIN_TIMEOUT_MS, polling: 1000 },
    );
    mkdirSync(STATE_DIR, { recursive: true });
    writeFileSync(SESSION_FILE, JSON.stringify(await context.storageState()), { mode: 0o600 });
  } finally {
    await visible.close();
  }
}

// ── Scraping ─────────────────────────────────────────────────────────────────

async function loginAs(context: BrowserContext, account: AccountForm) {
  const landing = await request(() => context.request.post(account.action, { form: account.fields, timeout: 60_000 }));
  const html = decode(landing);
  if (parseLoggedInUser(html) !== account.user) fail(`Could not log in as ${account.user}`);
  return { url: landing.url, html };
}

async function scrapeSubmission(
  context: BrowserContext, link: SubmissionLink, dir: string,
  identity: Pick<SubmissionRecord, 'instance' | 'account' | 'term' | 'course' | 'project'>,
): Promise<void> {
  const page = await getPage(context, link.pageUrl);
  const parsed = parseSubmissionPage(page.html, link.pageUrl);
  if (parsed.attempt !== link.attempt) fail(`Attempt number mismatch on ${link.pageUrl}`);
  const upload = await request(() => context.request.get(link.downloadUrl, { timeout: 120_000 }));
  if (upload.type.includes('html')) fail(`Got a page instead of a file from ${link.downloadUrl}`);

  // Build in a temporary folder so an interrupted run never leaves a partial submission.
  const partial = `${dir}.partial`;
  rmSync(partial, { recursive: true, force: true });
  mkdirSync(partial, { recursive: true });
  const unpacked = await storeUpload(upload.body, path.join(partial, 'files'), `${safeName(identity.project)}.zip`);
  const record: SubmissionRecord = {
    ...identity,
    submissionPk: link.pk,
    attempt: link.attempt,
    submittedAt: link.submittedAt,
    scores: link.scores,
    releaseTestedAt: link.releaseTestedAt,
    unpacked,
    zipSha256: new Bun.CryptoHasher('sha256').update(upload.body).digest('hex'),
    testRun: parsed.testRun,
    buildError: parsed.buildError,
    tests: parsed.tests,
  };
  writeFileSync(path.join(partial, 'submission.html'), page.body);
  writeFileSync(path.join(partial, 'submission.json'), `${JSON.stringify(record, null, 2)}\n`);
  renameSync(partial, dir);
}

async function scrapeAccount(browser: Browser, instance: InstanceLink, account: AccountForm, tree: string) {
  const context = await freshContext(browser);
  try {
    // The server session must see the selection page before it accepts a choice.
    await getPage(context, instance.url);
    const landing = await loginAs(context, account);
    // Accounts with a single course land on the course itself instead of a list.
    const courses = landing.url.includes('course.jsp')
      ? [parseCoursePage(landing.html, landing.url).course]
      : parseCourseList(landing.html, landing.url);

    const entries: CourseEntry[] = [];
    for (const course of courses) {
      const projects: ProjectEntry[] = [];
      const listing = parseCoursePage((await getPage(context, course.url)).html, course.url);
      console.log(`  ${account.user}: ${course.name} (${course.term}), ${listing.projects.length} projects`);
      for (const project of listing.projects) {
        const relative = projectPath(course, account, project.name);
        const page = await getPage(context, project.url);
        if (parseLoggedInUser(page.html) !== account.user) fail(`Wrong account on ${project.url}`);
        const { deadline, lateDeadline, submissions } = parseProjectPage(page.html, project.url);
        console.log(`    ${project.name}: ${submissions.length} submissions`);
        for (const link of submissions) {
          const dir = path.join(tree, relative, submissionDir(link));
          if (existsSync(dir)) continue;
          await scrapeSubmission(context, link, dir, {
            instance: instance.id, account: account.user, term: course.term, course: course.name, project: project.name,
          });
        }
        projects.push({
          pk: project.pk, name: project.name, title: project.title, path: relative,
          deadline, lateDeadline, submissions: submissions.length,
        });
      }
      entries.push({ pk: course.pk, name: course.name, term: course.term, projects });
    }
    return { user: account.user, displayName: account.displayName, courses: entries };
  } finally {
    await context.close();
  }
}

async function scrapeAll(browser: Browser, tree: string): Promise<InstanceEntry[]> {
  const context = await freshContext(browser);
  const pages: { link: InstanceLink; html: string }[] = [];
  try {
    const root = await getPage(context, BASE_URL);
    // The front page doubles as the account page for current-term courses.
    pages.push({ link: { id: 'current', title: 'Current courses', url: BASE_URL }, html: root.html });
    for (const link of parseInstances(root.html)) {
      pages.push({ link, html: (await getPage(context, link.url)).html });
    }
  } finally {
    await context.close();
  }
  const instances: InstanceEntry[] = [];
  for (const { link, html } of pages) {
    const accounts = parseAccounts(html, link.url);
    console.log(`${link.title}: ${accounts.length} accounts`);
    const entry: InstanceEntry = { ...link, accounts: [] };
    for (const account of accounts) entry.accounts.push(await scrapeAccount(browser, link, account, tree));
    instances.push(entry);
  }
  return instances;
}

// ── Verification ─────────────────────────────────────────────────────────────

/** Checks the tree against the site's own listings and returns every record in order. */
export function verifyTree(tree: string, instances: InstanceEntry[]) {
  const records: { path: string; record: SubmissionRecord }[] = [];
  const seen = new Set<string>();
  for (const instance of instances) for (const account of instance.accounts) for (const course of account.courses) {
    for (const project of course.projects) {
      const key = project.path.toLowerCase();
      if (seen.has(key)) fail(`Two projects share the folder ${project.path}`);
      seen.add(key);
      const dir = path.join(tree, project.path);
      const found = existsSync(dir) ? readdirSync(dir).sort() : [];
      if (found.length !== project.submissions) {
        fail(`${project.path} has ${found.length} submissions, Marmoset lists ${project.submissions}`);
      }
      for (const name of found) {
        const at = path.join(project.path, name);
        const record: SubmissionRecord = JSON.parse(readFileSync(path.join(tree, at, 'submission.json'), 'utf8'));
        const expected = [instance.id, account.user, course.term, course.name, project.name, name].join('|');
        const actual = [record.instance, record.account, record.term, record.course, record.project,
          submissionDir(record)].join('|');
        if (actual !== expected) fail(`${at} belongs to ${actual}`);
        const page = parseSubmissionPage(readFileSync(path.join(tree, at, 'submission.html'), 'utf8'), at);
        if (page.tests.length !== record.tests.length) fail(`${at} does not match its saved page`);
        if (!existsSync(path.join(tree, at, 'files'))) fail(`${at} has no files folder`);
        records.push({ path: at, record });
      }
    }
  }
  const onDisk = new Bun.Glob('*/*/*/*/submission.json').scanSync({ cwd: tree });
  const total = [...onDisk].length;
  if (total !== records.length) fail(`${total} submissions on disk, but Marmoset lists ${records.length}`);
  return records.sort((a, b) => (a.path < b.path ? -1 : 1));
}

export function toCsv(rows: (string | number)[][]): string {
  const cell = (value: string | number) =>
    /[",\r\n]/.test(String(value)) ? `"${String(value).replaceAll('"', '""')}"` : String(value);
  return rows.map(row => `${row.map(cell).join(',')}\n`).join('');
}

function submissionsCsv(records: ReturnType<typeof verifyTree>): string {
  const passed = (r: SubmissionRecord, type: string) => {
    const tests = r.tests.filter(t => t.type === type);
    return tests.length > 0 ? `${tests.filter(t => t.outcome === 'passed').length}/${tests.length}` : '';
  };
  return toCsv([
    ['term', 'course', 'account', 'project', 'attempt', 'submitted_at', 'scores',
      'public_passed', 'release_passed', 'secret_passed', 'instance', 'submission_pk', 'path'],
    ...records.map(({ path: at, record: r }) => [
      r.term, r.course, r.account, r.project, r.attempt, r.submittedAt,
      Object.entries(r.scores).map(([kind, score]) => `${kind}: ${score}`).join('; '),
      passed(r, 'public'), passed(r, 'release'), passed(r, 'secret'), r.instance, r.submissionPk, at,
    ]),
  ]);
}

// ── Pinning and packing ──────────────────────────────────────────────────────

const git = (repo: string, ...args: string[]) =>
  execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();

/** Returns HEAD, or throws unless the tree is clean and HEAD is what origin/main points to. */
export function pinnedCommit(repo: string): string {
  if (git(repo, 'status', '--porcelain') !== '') fail('The working tree has uncommitted changes. Commit them first.');
  git(repo, 'fetch', '--quiet', 'origin', 'main');
  const head = git(repo, 'rev-parse', 'HEAD');
  if (head !== git(repo, 'rev-parse', 'FETCH_HEAD')) fail('HEAD is not the pushed tip of origin/main. Push it first.');
  return head;
}

/** Versions actually in use, checked against the pins in package.json. */
function toolVersions(): Record<string, string> {
  const versions: Record<string, string> = { bun: Bun.version };
  if (Bun.version !== pkg.engines.bun) fail(`Needs Bun ${pkg.engines.bun}, but this is ${Bun.version}`);
  for (const [name, wanted] of Object.entries(pkg.dependencies)) {
    const installed = JSON.parse(readFileSync(path.join(ROOT, 'node_modules', name, 'package.json'), 'utf8')).version;
    if (installed !== wanted) fail(`${name} is ${installed}, expected ${wanted}. Run: bun install --frozen-lockfile`);
    versions[name] = installed;
  }
  return versions;
}

const TAR_LIMIT = { maxBuffer: 4 * 1024 ** 3 };

/** A tar whose bytes depend only on names, contents, times and permissions. */
const tarOf = (parent: string, name: string) => execFileSync('tar', [
  '--create', '--file=-', '--format=posix', '--pax-option=delete=atime,delete=ctime', '--sort=name',
  '--owner=0', '--group=0', '--numeric-owner', `--directory=${parent}`, name,
], TAR_LIMIT);

/** Packs `folder` into a .tar.zst and proves that extracting it restores the same tree. */
export function pack(folder: string, output: string): void {
  const [parent, name] = [path.dirname(folder), path.basename(folder)];
  const tar = tarOf(parent, name);
  const partial = `${output}.partial`;
  mkdirSync(path.dirname(output), { recursive: true });
  writeFileSync(partial, zstdCompressSync(tar, {
    params: { [constants.ZSTD_c_compressionLevel]: 22, [constants.ZSTD_c_checksumFlag]: 1 },
  }));
  const restored = mkdtempSync(path.join(parent, 'restored-'));
  try {
    const input = zstdDecompressSync(readFileSync(partial));
    execFileSync('tar', ['--extract', '--preserve-permissions', '--file=-', `--directory=${restored}`], { input });
    if (!tarOf(restored, name).equals(tar)) fail('The pack does not restore to the scraped files');
  } finally {
    rmSync(restored, { recursive: true });
  }
  renameSync(partial, output);
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function main(args: string[]): Promise<void> {
  const draft = args.includes('--draft');
  if (args.some(arg => arg !== '--draft')) fail('Usage: bun archive.ts [--draft]');
  const tools = toolVersions();
  const commit = draft ? 'draft' : pinnedCommit(ROOT);

  // Work is kept per commit, so output from different code is never mixed.
  const work = path.join(STATE_DIR, `work-${commit}`);
  const tree = path.join(work, 'tree');
  mkdirSync(tree, { recursive: true });
  const startFile = path.join(work, 'started-at');
  if (!existsSync(startFile)) writeFileSync(startFile, new Date().toISOString());
  const startedAt = readFileSync(startFile, 'utf8');

  const browser = await chromium.launch();
  let instances: InstanceEntry[];
  try {
    await ensureLogin(browser);
    instances = await scrapeAll(browser, tree);
  } finally {
    await browser.close();
  }

  const records = verifyTree(tree, instances);
  const courses = instances.flatMap(i => i.accounts.flatMap(a => a.courses));
  const counts = {
    courses: courses.length,
    projects: courses.reduce((sum, c) => sum + c.projects.length, 0),
    submissions: records.length,
    tests: records.reduce((sum, r) => sum + r.record.tests.length, 0),
  };
  const manifest = { commit, startedAt, finishedAt: new Date().toISOString(), tools, counts, instances };
  writeFileSync(path.join(tree, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(path.join(tree, 'submissions.csv'), submissionsCsv(records));
  console.log(`Verified: ${Object.entries(counts).map(([kind, n]) => `${n} ${kind}`).join(', ')}`);
  if (draft) return console.log(`Draft only, not packed: ${tree}`);

  if (pinnedCommit(ROOT) !== commit) fail('The commit changed during the run');
  const name = `marmoset-archive-${new Date().toLocaleDateString('en-CA')}-${commit.slice(0, 7)}`;
  const folder = path.join(work, name);
  renameSync(tree, folder);
  const output = path.join(DIST_DIR, `${name}.tar.zst`);
  try {
    pack(folder, output);
  } catch (error) {
    renameSync(folder, tree); // keep the scrape so that a rerun can continue
    throw error;
  }
  rmSync(work, { recursive: true });
  console.log(`Archive ready: ${output}`);
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch(error => {
    console.error(`\nStopped: ${(error as Error).message}`);
    process.exit(1);
  });
}
