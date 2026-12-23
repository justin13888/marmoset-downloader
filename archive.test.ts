import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  pack, parseAccounts, parseCourseList, parseCoursePage, parseDate, parseDateAfter, parseInstances, parseLoggedInUser,
  parseProjectPage, parseSubmissionPage, pinnedCommit, projectPath, safeName, storeUpload, submissionDir,
  termDir, toCsv, verifyTree, type SubmissionRecord,
} from './archive.ts';

const HOST = 'https://marmoset.student.cs.uwaterloo.ca';
const fixture = (name: string) => readFileSync(path.join(import.meta.dir, 'fixtures', `${name}.html`), 'utf8');

const temp = mkdtempSync(path.join(tmpdir(), 'marmoset-test-'));
afterAll(() => rmSync(temp, { recursive: true }));
let counter = 0;
const tempDir = () => {
  const dir = path.join(temp, String(counter++));
  mkdirSync(dir);
  return dir;
};

describe('parsers', () => {
  test('front page lists every past instance and no current account', () => {
    const instances = parseInstances(fixture('root'));
    expect(instances).toHaveLength(8);
    expect(instances[2]).toEqual({
      id: 'w23-f23', title: 'Winter 2023 to Fall 2023', url: `${HOST}/marmoset-w23-f23/`,
    });
    expect(parseAccounts(fixture('root'), `${HOST}/`)).toEqual([]);
  });

  test('account page separates personal and group accounts', () => {
    const accounts = parseAccounts(fixture('accounts'), `${HOST}/marmoset-w23-f23/`);
    expect(accounts.map(a => [a.user, a.isGroup])).toEqual([
      ['a1student', false], ['-a1student-b2student-c3student-', true],
    ]);
    expect(accounts[0]!.action).toBe(`${HOST}/marmoset-w23-f23/authenticate/PerformLogin`);
  });

  test('course list and logged-in user', () => {
    const courses = parseCourseList(fixture('course-list'), `${HOST}/marmoset-w23-f23/view/index.jsp`);
    expect(courses.map(c => [c.pk, c.name, c.term])).toEqual([
      [3, 'CS136', 'Winter 2023'], [4, 'CS136L', 'Winter 2023'], [36, 'CS246', 'Fall 2023'],
    ]);
    expect(parseLoggedInUser(fixture('course-list'))).toBe('a1student');
    expect(parseLoggedInUser(fixture('course-group'))).toBe('-a1student-b2student-c3student-');
  });

  test('course page lists projects even when they have no submissions', () => {
    const { course, projects } = parseCoursePage(fixture('course'), `${HOST}/x/view/course.jsp?coursePK=3`);
    expect([course.pk, course.name, course.term]).toEqual([3, 'CS136', 'Winter 2023']);
    expect(projects).toHaveLength(57);
    expect(projects[0]).toMatchObject({ pk: 313, name: 'a9q3c-cuckoo' });
    expect(parseCoursePage(fixture('course-group'), `${HOST}/x/view/course.jsp?coursePK=37`).projects).toHaveLength(7);
  });

  test('project page has both deadlines and submissions in attempt order', () => {
    const page = parseProjectPage(fixture('project'), `${HOST}/x/view/project.jsp?projectPK=268`);
    expect([page.deadline, page.lateDeadline]).toEqual(['2025-03-28T23:59', '2025-03-30T23:59']);
    expect(page.submissions.map(s => [s.attempt, s.pk, s.submittedAt, s.scores])).toEqual([
      [1, 240320, '2025-03-28T22:07', { public: '6 / 6' }],
      [2, 240321, '2025-03-28T22:07', { public: '6 / 6' }],
    ]);
  });

  test('project page with release tests, a failed build and no late deadline', () => {
    const page = parseProjectPage(fixture('project-release'), `${HOST}/x/view/project.jsp?projectPK=268`);
    expect(page.lateDeadline).toBeNull();
    expect(page.submissions.map(s => [s.attempt, s.scores, s.releaseTestedAt])).toEqual([
      [1, { public: 'did not compile', release: 'did not compile' }, null],
      [2, { public: '0 / 1', release: '?' }, null],
      [3, { public: '0 / 1', release: '?' }, null],
    ]);
    const tested = fixture('project-release').replace(/<td>\?<\/td>\s*<td><\/td>/, '<td>1 / 1</td><td>Fri, 05 Apr at 05:06 PM</td>');
    expect(parseProjectPage(tested, 'https://x/').submissions[2]!.releaseTestedAt).toBe('2024-04-05T17:06');
  });

  test('project page without public tests omits the release headers', () => {
    const page = parseProjectPage(fixture('project-no-public-tests'), `${HOST}/x/view/project.jsp?projectPK=36`);
    expect(page.submissions.map(s => [s.pk, s.scores])).toEqual([
      [81179, { result: 'compiled', release: '?' }], [81195, { result: 'compiled', release: '?' }],
    ]);
  });

  test('project page without submissions', () => {
    expect(parseProjectPage(fixture('project-empty'), 'https://x/').submissions).toEqual([]);
  });

  test('failed build keeps the compiler output', () => {
    const page = parseSubmissionPage(fixture('submission-build-error'), 'x');
    expect(page.tests).toEqual([]);
    expect(page.buildError).toContain('Error: load.asm was not found!');
  });

  test('submission page has every test and the test run', () => {
    const page = parseSubmissionPage(fixture('submission'), 'x');
    expect(page.attempt).toBe(2);
    expect(page.tests).toHaveLength(21);
    expect(page.tests[0]).toMatchObject({ type: 'public', number: 0, outcome: 'passed', points: 1 });
    expect(page.tests[0]!.longResult).toContain('Your program produced:\n5500\n');
    expect(page.testRun).toContain('testRun #272130');
  });

  test('unknown content is an error, never a guess', () => {
    const submission = fixture('submission');
    expect(() => parseSubmissionPage(submission.replace('<td>secret</td>', '<td>hidden</td>'), 'x')).toThrow('test type');
    expect(() => parseSubmissionPage(submission.replace('<td>passed</td>', '<td>maybe</td>'), 'x')).toThrow('outcome');
    expect(() => parseProjectPage(fixture('project').replace('<th>Download</th>', '<th>Get</th>'), 'x')).toThrow('columns');
    expect(() => parseProjectPage(fixture('course'), 'x')).toThrow();
    expect(() => parseCoursePage(fixture('project'), 'x')).toThrow();
    expect(() => parseAccounts('<p>Error 500</p>', 'x')).toThrow();
  });

  test('dates', () => {
    expect(parseDateAfter('Mon, 01 Jan at 12:10 AM', '2023-12-31T23:50')).toBe('2024-01-01T00:10');
    expect(parseDate('Thu, 07 Sep 2023 at 01:26 PM')).toBe('2023-09-07T13:26');
    expect(parseDate('Fri, 01 Mar 2024 at 12:05 AM')).toBe('2024-03-01T00:05');
    expect(parseDate('Fri, 01 Mar 2024 at 12:05 PM')).toBe('2024-03-01T12:05');
    expect(() => parseDate('yesterday')).toThrow();
  });
});

describe('layout', () => {
  const course = { pk: 1, name: 'CS246_PROJECT', term: 'Fall 2023', url: '' };

  test('names', () => {
    expect(termDir('Spring 2025')).toBe('2025-2-spring');
    expect(submissionDir({ attempt: 3, submittedAt: '2023-01-30T14:07' })).toBe('03_2023-01-30T1407');
    expect(safeName('../a: b/c')).toBe('a-b-c');
    expect(() => safeName('..')).toThrow();
    expect(projectPath(course, { user: 'a1', isGroup: false }, 'a5')).toBe('2023-3-fall/CS246_PROJECT/a5');
    expect(projectPath(course, { user: '-a1-b2-', isGroup: true }, 'a5')).toBe('2023-3-fall/CS246_PROJECT+a1-b2/a5');
  });

  test('CSV quoting', () => {
    expect(toCsv([['a,b', 'say "hi"', 3]])).toBe('"a,b","say ""hi""",3\n');
  });
});

describe('uploads', () => {
  const python = (script: string) => {
    const file = path.join(tempDir(), 'upload.zip');
    execFileSync('python3', ['-I', '-c', `import sys, zipfile\nz = zipfile.ZipFile(sys.argv[1], 'w')\n${script}\nz.close()`, file]);
    return readFileSync(file);
  };
  const keptWhole = async (upload: Buffer) => {
    const dest = path.join(tempDir(), 'files');
    expect(await storeUpload(upload, dest, 'a1.zip')).toBe(false);
    expect(readFileSync(path.join(dest, 'a1.zip'))).toEqual(Buffer.from(upload));
    expect(existsSync(path.join(dest, '..', 'evil'))).toBe(false);
  };

  test('unpacks files with their times and executable bit', async () => {
    const zip = python(`
i = zipfile.ZipInfo('src/run.sh', (2023, 1, 30, 14, 6, 8)); i.external_attr = 0o100755 << 16; z.writestr(i, 'echo hi')
z.writestr('main.c', 'int main;')`);
    const dest = path.join(tempDir(), 'files');
    expect(await storeUpload(zip, dest, 'a1.zip')).toBe(true);
    const script = statSync(path.join(dest, 'src/run.sh'));
    expect(script.mode & 0o777).toBe(0o755);
    expect(script.mtime.toISOString()).toBe('2023-01-30T19:06:08.000Z');
    expect(readFileSync(path.join(dest, 'main.c'), 'utf8')).toBe('int main;');
  });

  test('keeps path traversal, symlinks and duplicates packed', async () => {
    await keptWhole(python(`z.writestr('ok', 'x'); z.writestr('../evil', 'x')`));
    await keptWhole(python(`i = zipfile.ZipInfo('link'); i.external_attr = 0o120777 << 16; z.writestr(i, '/etc/passwd')`));
    await keptWhole(python(`import warnings; warnings.simplefilter('ignore'); z.writestr('a', '1'); z.writestr('a', '2')`));
  });

  test('keeps uploads that are not zips, or are corrupt', async () => {
    await keptWhole(Buffer.from('int main;'));
    const zip = python(`z.writestr('a', 'hello world')`);
    zip[zip.indexOf('hello')] = 0x48;
    await keptWhole(zip);
  });
});

describe('verification', () => {
  const setup = () => {
    const tree = tempDir();
    const record: SubmissionRecord = {
      instance: 'w25-f25', account: 'a1student', term: 'Winter 2025', course: 'CS341', project: 'PQ2',
      submissionPk: 240321, attempt: 2, submittedAt: '2025-03-28T22:07', scores: {}, releaseTestedAt: null, unpacked: true, zipSha256: '',
      ...(({ tests, testRun, buildError }) => ({ tests, testRun, buildError }))(parseSubmissionPage(fixture('submission'), 'x')),
    };
    const at = '2025-1-winter/CS341/PQ2/02_2025-03-28T2207';
    mkdirSync(path.join(tree, at, 'files'), { recursive: true });
    const write = (r: SubmissionRecord) => writeFileSync(path.join(tree, at, 'submission.json'), JSON.stringify(r));
    write(record);
    writeFileSync(path.join(tree, at, 'submission.html'), fixture('submission'));
    const listing = (submissions: number) => [{
      id: 'w25-f25', title: '', url: '', accounts: [{
        user: 'a1student', displayName: '', courses: [{
          pk: 13, name: 'CS341', term: 'Winter 2025', projects: [{
            pk: 268, name: 'PQ2', title: '', path: '2025-1-winter/CS341/PQ2', deadline: '', lateDeadline: null, submissions,
          }],
        }],
      }],
    }];
    return { tree, record, write, listing };
  };

  test('accepts a complete tree and rejects missing, extra or foreign submissions', () => {
    const { tree, record, write, listing } = setup();
    expect(verifyTree(tree, listing(1))).toHaveLength(1);
    expect(() => verifyTree(tree, listing(2))).toThrow('Marmoset lists 2');
    expect(() => verifyTree(tree, [])).toThrow('Marmoset lists 0');
    write({ ...record, account: 'someone' });
    expect(() => verifyTree(tree, listing(1))).toThrow('belongs to');
    write({ ...record, tests: [] });
    expect(() => verifyTree(tree, listing(1))).toThrow('saved page');
  });
});

describe('pinning and packing', () => {
  test('requires a clean tree whose HEAD is pushed', () => {
    const [remote, repo] = [tempDir(), tempDir()];
    const git = (...args: string[]) => execFileSync('git', [
      '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-C', repo, ...args,
    ], { encoding: 'utf8', stdio: 'pipe' }).trim();
    execFileSync('git', ['init', '--quiet', '--bare', '-b', 'main', remote]);
    git('init', '--quiet', '-b', 'main');
    git('remote', 'add', 'origin', remote);
    writeFileSync(path.join(repo, 'a'), '1');
    git('add', 'a');
    git('commit', '-qm', 'one');
    git('push', '-q', 'origin', 'main');
    expect(pinnedCommit(repo)).toBe(git('rev-parse', 'HEAD'));

    writeFileSync(path.join(repo, 'untracked'), '');
    expect(() => pinnedCommit(repo)).toThrow('uncommitted');
    rmSync(path.join(repo, 'untracked'));
    writeFileSync(path.join(repo, 'a'), '2');
    expect(() => pinnedCommit(repo)).toThrow('uncommitted');
    git('commit', '-qam', 'two');
    expect(() => pinnedCommit(repo)).toThrow('not the pushed tip');
  });

  test('a pack extracts to the same files with standard tools', () => {
    const [source, out, extracted] = [path.join(tempDir(), 'archive'), tempDir(), tempDir()];
    mkdirSync(path.join(source, 'b'), { recursive: true });
    writeFileSync(path.join(source, 'b/code.c'), 'int main;');
    const file = path.join(out, 'archive.tar.zst');
    pack(source, file);
    expect(existsSync(`${file}.partial`)).toBe(false);
    execFileSync('tar', ['--zstd', '-xf', file, '-C', extracted]);
    expect(readFileSync(path.join(extracted, 'archive/b/code.c'), 'utf8')).toBe('int main;');
  });
});
