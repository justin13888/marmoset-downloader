# Marmoset Downloader

Scrapes [Marmoset](https://marmoset.student.cs.uwaterloo.ca/) to download your submission files and test results.

## Requirements

- [Bun](https://bun.sh) >= 1.0

## Setup

```sh
bun install
bunx playwright install chromium
```

## Usage

### Interactive (recommended)

```sh
bun start
```

Walks you through: login → pick courses → pick projects → download options → saves files + CSV/JSON exports.

### Subcommands

```sh
bun start login               # Authenticate only (saves session for future runs)
bun start list                # Print all courses and projects without downloading
bun start list --term "Winter 2026"

bun start download            # Download everything
bun start download --term "Winter 2026"
bun start download --course "CS246"
bun start download --filter latest      # all | latest | best (default: all)
bun start download --output-dir ~/marmoset-exports
bun start download --overwrite          # Re-download already-downloaded projects
```

## Output

```
output/
  <term>/
    <course>/
      <project>/
        manifest.json          # All submissions + test results for this project
        <timestamp>/
          submission.json      # Per-submission metadata
          <submitted-file>.zip # Downloaded source files
  summary.json                 # All courses/projects/submissions in one file
  submissions.csv              # One row per submission
  test-results.csv             # One row per test case
```

## Auth

On first run a visible browser window opens. Log in with your WatIAM credentials via CAS, then press Enter in the terminal. The session is saved to `playwright/.auth/session.json` and reused on subsequent runs. Re-login is triggered automatically if the session expires.

## Notes

- Adds a randomized delay between requests to avoid hammering the server.
- Incremental by default — already-downloaded projects are skipped unless `--overwrite` is passed.
- The scraper selectors in `src/scraper.ts` may need adjustment if Marmoset's HTML changes. All selectors are in the `SEL` constant at the top of that file.
