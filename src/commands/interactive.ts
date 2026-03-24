import { checkbox, select } from '@inquirer/prompts';
import { ensureAuth, createSessionContext } from '../auth.js';
import {
  discoverTermInstances,
  discoverInstanceAccounts,
  authenticateAsAccount,
  discoverCourses,
  discoverProjects,
} from '../scraper.js';
import { downloadProject, DEFAULT_OUTPUT_DIR } from '../downloader.js';
import { exportSummaryJson, exportSubmissionsCsv, exportTestResultsCsv } from '../exporter.js';
import { progress } from '../progress.js';
import type { TermInstance, Course, Project, Submission, DownloadOptions } from '../types.js';

export async function runInteractive(): Promise<void> {
  console.log('\n  Marmoset Downloader — Interactive Mode');
  console.log('  ──────────────────────────────────────\n');

  // ── Auth ──────────────────────────────────────────────────────────────────
  progress.section('Authentication');
  const context = await ensureAuth();

  try {
    // ── Discover term instances ──────────────────────────────────────────────
    progress.section('Discovering Term Instances');
    const allInstances = await discoverTermInstances(context);

    if (allInstances.length === 0) {
      progress.warn('No term instances found on Marmoset.');
      return;
    }

    progress.success(`Found ${allInstances.length} term instance(s)`);

    // ── Select term instances ────────────────────────────────────────────────
    const selectedInstances = await checkbox<TermInstance>({
      message: 'Which term instances do you want to explore?',
      choices: allInstances.map(t => ({
        name: t.name,
        value: t,
        checked: true,
      })),
    });

    if (selectedInstances.length === 0) {
      console.log('\n  Nothing selected. Exiting.\n');
      return;
    }

    // ── Authenticate + discover courses ──────────────────────────────────────
    progress.section('Authenticating & Discovering Courses');
    const allCourses: Array<{ instance: TermInstance; course: Course }> = [];

    for (let i = 0; i < selectedInstances.length; i++) {
      const instance = selectedInstances[i];
      progress.counter(i + 1, selectedInstances.length, instance.name);

      const accounts = await discoverInstanceAccounts(context, instance);
      for (const account of accounts) {
        const subCtx = await createSessionContext();
        try {
          await authenticateAsAccount(subCtx, instance, accounts.indexOf(account));
          const courses = await discoverCourses(subCtx, instance.url);
          for (const course of courses) {
            allCourses.push({ instance, course: { ...course, accountDir: account.dirName } });
          }
        } finally {
          await subCtx.close();
        }
      }
    }

    if (allCourses.length === 0) {
      progress.warn('No courses found in the selected instances.');
      return;
    }

    progress.success(`Found ${allCourses.length} course(s)`);

    // ── Select courses ───────────────────────────────────────────────────────
    const selectedCoursePairs = await checkbox<{ instance: TermInstance; course: Course }>({
      message: 'Which courses do you want to explore?',
      choices: allCourses.map(({ instance, course }) => ({
        name: `[${course.accountDir}] ${course.name}${course.term ? '  (' + course.term + ')' : ''}  [${instance.name}]`,
        value: { instance, course },
        checked: true,
      })),
    });

    if (selectedCoursePairs.length === 0) {
      console.log('\n  Nothing selected. Exiting.\n');
      return;
    }

    // ── Discover projects ────────────────────────────────────────────────────
    progress.section('Discovering Projects');
    const courseProjects: Array<{ course: Course; projects: Project[] }> = [];

    for (let i = 0; i < selectedCoursePairs.length; i++) {
      const { course } = selectedCoursePairs[i];
      progress.counter(i + 1, selectedCoursePairs.length, course.name);
      const projects = await discoverProjects(context, course);
      courseProjects.push({ course, projects });
    }

    const totalProjects = courseProjects.reduce((sum, cp) => sum + cp.projects.length, 0);
    progress.success(`Found ${totalProjects} project(s) across ${selectedCoursePairs.length} course(s)`);

    // ── Select projects ──────────────────────────────────────────────────────
    const projectChoices = courseProjects.flatMap(({ course, projects }) =>
      projects.map(p => ({
        name: `[${course.name}] ${p.name}${p.dueDate ? '  (due ' + p.dueDate + ')' : ''}`,
        value: { course, project: p },
        checked: true,
      })),
    );

    const selectedProjectPairs = await checkbox<{ course: Course; project: Project }>({
      message: 'Which projects do you want to scrape?',
      choices: projectChoices,
    });

    if (selectedProjectPairs.length === 0) {
      console.log('\n  Nothing selected. Exiting.\n');
      return;
    }

    // ── Submission filter ────────────────────────────────────────────────────
    console.log('');
    const submissionFilter = await select<DownloadOptions['submissionFilter']>({
      message: 'Which submissions to include?',
      choices: [
        { name: 'All submissions', value: 'all' },
        { name: 'Latest submission only', value: 'latest' },
        { name: 'Best-scoring submission only', value: 'best' },
      ],
    });

    // ── Download submissions ─────────────────────────────────────────────────
    const outputDir = DEFAULT_OUTPUT_DIR;
    const opts: DownloadOptions = { outputDir, submissionFilter, overwrite: false };

    console.log('');
    progress.section('Downloading Submissions');

    // Group selected pairs by course for cleaner progress output
    const byCourse = new Map<string, { course: Course; projects: Project[] }>();
    for (const { course, project } of selectedProjectPairs) {
      const key = `${course.accountDir}:${course.id}`;
      if (!byCourse.has(key)) byCourse.set(key, { course, projects: [] });
      byCourse.get(key)!.projects.push(project);
    }

    const exportData: Array<{
      course: Course;
      projects: Array<{ project: Project; submissions: Submission[] }>;
    }> = [];

    let totalSubmissions = 0;
    const courses = [...byCourse.values()];

    for (let ci = 0; ci < courses.length; ci++) {
      const { course, projects } = courses[ci];
      progress.section(`Course ${ci + 1}/${courses.length}: ${course.name}`);

      const courseData: { project: Project; submissions: Submission[] }[] = [];

      for (let pi = 0; pi < projects.length; pi++) {
        const project = projects[pi];
        progress.step(`[${pi + 1}/${projects.length}] ${project.name}`);

        try {
          const submissions = await downloadProject(context, course, project, opts);
          totalSubmissions += submissions.length;
          courseData.push({ project, submissions });
        } catch (err) {
          progress.error(`Failed: ${(err as Error).message}`);
        }
      }

      exportData.push({ course, projects: courseData });
    }

    // ── Export metadata ───────────────────────────────────────────────────────
    progress.section('Exporting metadata');
    const jsonPath = exportSummaryJson(outputDir, exportData);
    const csvPath = exportSubmissionsCsv(outputDir, exportData);
    const testCsvPath = exportTestResultsCsv(outputDir, exportData);
    progress.success(`JSON summary → ${jsonPath}`);
    progress.success(`Submissions CSV → ${csvPath}`);
    progress.success(`Test results CSV → ${testCsvPath}`);

    // ── Summary ──────────────────────────────────────────────────────────────
    progress.section('Complete');
    console.log(`  Instances:   ${selectedInstances.length}`);
    console.log(`  Courses:     ${courses.length}`);
    console.log(`  Projects:    ${selectedProjectPairs.length}`);
    console.log(`  Submissions: ${totalSubmissions}`);
    console.log(`  Output:      ${outputDir}`);
    console.log(`  Elapsed:     ${progress.elapsed()}\n`);
  } finally {
    await context.browser()?.close();
  }
}
