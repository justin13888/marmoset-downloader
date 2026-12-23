import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  parseAccounts, parseCourseList, parseCoursePage, parseDate, parseDateAfter, parseInstances,
  parseLoggedInUser, parseProjectPage, parseSubmissionPage,
} from './archive.ts';

const HOST = 'https://marmoset.student.cs.uwaterloo.ca';
const fixture = (name: string) => readFileSync(path.join(import.meta.dir, 'fixtures', `${name}.html`), 'utf8');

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
