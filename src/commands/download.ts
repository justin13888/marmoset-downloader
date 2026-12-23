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
import type { DownloadOptions, Course, Project, Submission } from '../types.js';

export interface DownloadArgs {
  courses?: string[];  // course name substrings to include
  term?: string;       // term filter (e.g. "Winter 2026")
  outputDir?: string;
  filter?: DownloadOptions['submissionFilter'];
  overwrite?: boolean;
}

export async function runDownload(args: string[]): Promise<void> {
  const parsed = parseArgs(args);
  const submissionFilter = parsed.filter ?? 'all';
  const outputDir = parsed.outputDir ?? DEFAULT_OUTPUT_DIR;
  const opts: DownloadOptions = { outputDir, submissionFilter, overwrite: parsed.overwrite ?? false };

  progress.section('Marmoset Downloader');
  progress.info(`Filter: ${submissionFilter} submissions`);

  const context = await ensureAuth();

  const exportData: Array<{
    course: Course;
    projects: Array<{ project: Project; submissions: Submission[] }>;
  }> = [];

  let totalProjects = 0;
  let totalSubmissions = 0;

  try {
    const instances = await discoverTermInstances(context);
    progress.success(`Found ${instances.length} term instance(s)`);

    // Optional --term filter on instance names
    const filteredInstances = parsed.term
      ? instances.filter(t => t.name.toLowerCase().includes(parsed.term!.toLowerCase()))
      : instances;

    if (filteredInstances.length === 0) {
      progress.warn('No matching term instances found.');
      return;
    }

    for (let ti = 0; ti < filteredInstances.length; ti++) {
      const instance = filteredInstances[ti];
      progress.section(`Instance ${ti + 1}/${filteredInstances.length}: ${instance.name}`);

      const accounts = await discoverInstanceAccounts(context, instance);
      progress.info(`Found ${accounts.length} directory(s): ${accounts.map(a => a.dirName).join(', ')}`);

      for (const account of accounts) {
        progress.step(`Directory: ${account.dirName} (${account.displayName})`);

        const subCtx = await createSessionContext();
        try {
          const landingUrl = await authenticateAsAccount(subCtx, instance, accounts.indexOf(account));
          let courses = await discoverCourses(subCtx, instance.url, landingUrl);
          if (courses.length === 0) {
            progress.warn(`No courses found for directory ${account.dirName}`);
          }
          courses = courses.map(c => ({ ...c, accountDir: account.dirName }));

          if (parsed.courses && parsed.courses.length > 0) {
            courses = courses.filter(c =>
              parsed.courses!.some(name => c.name.toLowerCase().includes(name.toLowerCase())),
            );
          }

          if (courses.length === 0) {
            progress.info('No matching courses for this account.');
            continue;
          }

          for (let ci = 0; ci < courses.length; ci++) {
            const course = courses[ci];
            progress.section(`Course ${ci + 1}/${courses.length}: ${course.name} (${course.term})`);

            const projects = await discoverProjects(subCtx, course);
            progress.info(`${projects.length} project(s)`);

            const courseData: { project: Project; submissions: Submission[] }[] = [];

            for (let pi = 0; pi < projects.length; pi++) {
              const project = projects[pi];
              progress.step(`[${pi + 1}/${projects.length}] ${project.name}`);

              try {
                const submissions = await downloadProject(subCtx, course, project, opts);
                courseData.push({ project, submissions });
                totalProjects++;
                totalSubmissions += submissions.length;
              } catch (err) {
                progress.error(`Failed to download ${project.name}: ${(err as Error).message}`);
              }
            }

            exportData.push({ course, projects: courseData });
          }
        } finally {
          await subCtx.close();
        }
      }
    }

    // Export metadata
    progress.section('Exporting metadata');
    const jsonPath = exportSummaryJson(outputDir, exportData);
    const csvPath = exportSubmissionsCsv(outputDir, exportData);
    const testCsvPath = exportTestResultsCsv(outputDir, exportData);
    progress.success(`JSON summary → ${jsonPath}`);
    progress.success(`Submissions CSV → ${csvPath}`);
    progress.success(`Test results CSV → ${testCsvPath}`);

    progress.section('Done');
    console.log(`  Instances:   ${filteredInstances.length}`);
    console.log(`  Projects:    ${totalProjects}`);
    console.log(`  Submissions: ${totalSubmissions}`);
    console.log(`  Elapsed:     ${progress.elapsed()}\n`);
  } finally {
    await context.browser()?.close();
  }
}

function parseArgs(args: string[]): DownloadArgs {
  const result: DownloadArgs = {};

  for (let i = 0; i < args.length; i++) {
    switch (args[i]) {
      case '--output-dir':
      case '-o':
        result.outputDir = args[++i];
        break;
      case '--term':
        result.term = args[++i];
        break;
      case '--course':
        result.courses = (result.courses ?? []).concat(args[++i]);
        break;
      case '--filter':
        result.filter = args[++i] as DownloadOptions['submissionFilter'];
        break;
      case '--overwrite':
        result.overwrite = true;
        break;
    }
  }

  return result;
}
