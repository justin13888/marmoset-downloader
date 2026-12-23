#!/usr/bin/env bun
/**
 * Archives every Marmoset submission and test result you can access.
 *
 * Any surprise (unknown column, failed download, wrong count) stops the run.
 */
import * as cheerio from 'cheerio';

const BASE_URL = 'https://marmoset.student.cs.uwaterloo.ca/';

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
