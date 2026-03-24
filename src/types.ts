export interface TermInstance {
  name: string;  // e.g. "Winter 2023 to Fall 2023"
  url: string;   // e.g. "https://marmoset.student.cs.uwaterloo.ca/marmoset-w23-f23/"
}

export interface InstanceAccount {
  dirName: string;     // e.g. "j24chung", "-j24chung-as2xu-p4liu-"
  displayName: string; // e.g. "Justin Chung", "j24chung family"
}

export interface Course {
  id: string;
  name: string;
  term: string;
  url: string;
  accountDir: string;  // from InstanceAccount.dirName
}

export interface Project {
  id: string;
  name: string;
  courseId: string;
  courseName: string;
  term: string;
  dueDate?: string;
  submissionCount: number;
  testSummary?: string;
  url: string;
}

export interface TestResult {
  name: string;
  type: 'public' | 'release' | 'secret';
  passed: boolean;
  testNumber?: number;   // col 1: 0-indexed test sequence
  points?: number;       // col 3: point weight of this test
  outcome?: string;      // col 2 raw string: 'passed' | 'failed' | 'error'
  shortResult?: string;  // col 5: brief human-readable summary
  output?: string;       // col 6: long result / execution details
}

export interface Submission {
  id: string;
  projectId: string;
  projectName: string;
  courseName: string;
  term: string;
  timestamp: string;
  status: string;
  score?: string;
  downloadUrl?: string;
  viewUrl?: string;      // URL to view/submission.jsp?submissionPK=N
  testResults: TestResult[];
}

export interface DownloadOptions {
  outputDir: string;
  submissionFilter: 'all' | 'latest' | 'best';
  overwrite: boolean;
}

export interface ProjectManifest {
  exportedAt: string;
  course: Course;
  project: Project;
  submissions: Submission[];
}

export interface DownloadSummary {
  totalCourses: number;
  totalProjects: number;
  totalSubmissions: number;
  totalFiles: number;
  outputDir: string;
}
