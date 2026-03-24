import { writeFileSync, mkdirSync } from 'fs';
import path from 'path';
import type { Course, Project, Submission } from './types.js';

type ExportData = Array<{ course: Course; projects: Array<{ project: Project; submissions: Submission[] }> }>;

// ── Sort helper ───────────────────────────────────────────────────────────────

function sortExportData(data: ExportData): ExportData {
  return [...data]
    .sort((a, b) => {
      const termCmp = (a.course.term ?? '').localeCompare(b.course.term ?? '');
      return termCmp !== 0 ? termCmp : a.course.name.localeCompare(b.course.name);
    })
    .map(({ course, projects }) => ({
      course,
      projects: [...projects]
        .sort((a, b) => a.project.name.localeCompare(b.project.name))
        .map(({ project, submissions }) => ({
          project,
          submissions: [...submissions].sort((a, b) => a.id.localeCompare(b.id)),
        })),
    }));
}

// ── JSON export ───────────────────────────────────────────────────────────────

export function exportSummaryJson(outputDir: string, data: ExportData): string {
  const filePath = path.join(outputDir, 'summary.json');
  mkdirSync(outputDir, { recursive: true });
  writeFileSync(filePath, JSON.stringify(sortExportData(data), null, 2));
  return filePath;
}

// ── CSV export ────────────────────────────────────────────────────────────────

export function exportTestResultsCsv(outputDir: string, data: ExportData): string {
  const filePath = path.join(outputDir, 'test-results.csv');
  mkdirSync(outputDir, { recursive: true });

  const rows: string[][] = [
    ['Account Dir', 'Term', 'Course', 'Project', 'Submission ID', 'Timestamp', 'Status', 'Score',
     'Test Name', 'Test Type', 'Passed', 'Points', 'Outcome'],
  ];

  for (const { course, projects } of sortExportData(data)) {
    for (const { project, submissions } of projects) {
      for (const sub of submissions) {
        if (sub.testResults.length === 0) {
          rows.push([
            course.accountDir ?? '', course.term, course.name, project.name,
            sub.id, sub.timestamp, sub.status, sub.score ?? '',
            '', '', '', '', '',
          ]);
        } else {
          for (const test of sub.testResults) {
            rows.push([
              course.accountDir ?? '', course.term, course.name, project.name,
              sub.id, sub.timestamp, sub.status, sub.score ?? '',
              test.name, test.type, test.passed ? 'true' : 'false',
              test.points != null ? String(test.points) : '',
              test.outcome ?? '',
            ]);
          }
        }
      }
    }
  }

  writeFileSync(filePath, rows.map(r => r.map(csvCell).join(',')).join('\n') + '\n');
  return filePath;
}

export function exportSubmissionsCsv(outputDir: string, data: ExportData): string {
  const filePath = path.join(outputDir, 'submissions.csv');
  mkdirSync(outputDir, { recursive: true });

  const rows: string[][] = [
    ['Account Dir', 'Term', 'Course', 'Project', 'Submission ID', 'Timestamp', 'Status', 'Score',
     'Public Tests Passed', 'Release Tests Passed', 'Secret Tests Passed'],
  ];

  for (const { course, projects } of sortExportData(data)) {
    for (const { project, submissions } of projects) {
      for (const sub of submissions) {
        const publicPassed = sub.testResults.filter(t => t.type === 'public' && t.passed).length;
        const releasePassed = sub.testResults.filter(t => t.type === 'release' && t.passed).length;
        const secretPassed = sub.testResults.filter(t => t.type === 'secret' && t.passed).length;

        rows.push([
          course.accountDir ?? '', course.term, course.name, project.name,
          sub.id, sub.timestamp, sub.status, sub.score ?? '',
          String(publicPassed), String(releasePassed), String(secretPassed),
        ]);
      }
    }
  }

  writeFileSync(filePath, rows.map(r => r.map(csvCell).join(',')).join('\n') + '\n');
  return filePath;
}

function csvCell(value: string): string {
  // Quote cells containing commas, quotes, or newlines
  if (/[,"\n\r]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}
