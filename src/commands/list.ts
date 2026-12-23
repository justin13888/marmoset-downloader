import { ensureAuth, createSessionContext } from '../auth.js';
import {
  discoverTermInstances,
  discoverInstanceAccounts,
  authenticateAsAccount,
  discoverCourses,
  discoverProjects,
} from '../scraper.js';
import { progress } from '../progress.js';
import type { Course } from '../types.js';

export async function runList(args: string[]): Promise<void> {
  progress.section('Discovering Term Instances, Courses & Projects');

  const termFilter = getFlag(args, '--term');

  const context = await ensureAuth();
  try {
    const instances = await discoverTermInstances(context);

    if (instances.length === 0) {
      progress.warn('No term instances found.');
      return;
    }

    // Optional --term filter (matches against instance name)
    const filtered = termFilter
      ? instances.filter(t => t.name.toLowerCase().includes(termFilter.toLowerCase()))
      : instances;

    progress.success(`Found ${filtered.length} term instance(s)\n`);

    for (let ti = 0; ti < filtered.length; ti++) {
      const instance = filtered[ti];
      console.log(`  [${ti + 1}/${filtered.length}] ${instance.name}`);

      try {
        const accounts = await discoverInstanceAccounts(context, instance);
        progress.info(`Found ${accounts.length} directory(s): ${accounts.map(a => a.dirName).join(', ')}`);

        for (const account of accounts) {
          console.log(`    Directory: ${account.dirName} (${account.displayName})`);

          const subCtx = await createSessionContext();
          try {
            const landingUrl = await authenticateAsAccount(subCtx, instance, accounts.indexOf(account));
            const courses = await discoverCourses(subCtx, instance.url, landingUrl);
            if (courses.length === 0) {
              progress.warn(`No courses found for directory ${account.dirName}`);
            }

            if (courses.length === 0) {
              console.log('      (no courses)\n');
              continue;
            }

            for (const course of courses) {
              printCourse(course);
              try {
                const projects = await discoverProjects(subCtx, course);
                if (projects.length === 0) {
                  console.log('        (no projects)\n');
                  continue;
                }
                for (const proj of projects) {
                  const due = proj.dueDate ? `  due: ${proj.dueDate}` : '';
                  const tests = proj.testSummary ? `  [${proj.testSummary}]` : '';
                  console.log(`        • ${proj.name}${due}${tests}`);
                }
                console.log('');
              } catch (err) {
                progress.warn(`        Could not load projects: ${(err as Error).message}`);
              }
            }
          } finally {
            await subCtx.close();
          }
        }
      } catch (err) {
        progress.warn(`  Could not load instance: ${(err as Error).message}`);
      }
    }
  } finally {
    await context.browser()?.close();
  }
}

function printCourse(course: Course): void {
  const term = course.term ? ` (${course.term})` : '';
  console.log(`      ${course.name}${term}`);
}

function getFlag(args: string[], flag: string): string | null {
  const idx = args.indexOf(flag);
  return idx !== -1 && idx + 1 < args.length ? args[idx + 1] : null;
}
