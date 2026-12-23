# Marmoset archiver

Archives everything you can access on [Marmoset](https://marmoset.student.cs.uwaterloo.ca/), UWaterloo's submission and testing server: every submission's code, score, test results and build errors, for personal and group accounts, across all past terms.

It is one script, [`archive.ts`](archive.ts), and it is all or nothing. If a page looks unfamiliar, a download fails or a count is off, it stops instead of producing an incomplete archive.

## Usage

Needs Linux with a desktop, Git, GNU tar and [Bun](https://bun.sh) 1.4.3 (`mise install` provides Bun).

```sh
bun install --frozen-lockfile
bun run browser       # downloads the pinned Chromium
bun archive.ts        # writes dist/marmoset-archive-<date>-<commit>.tar.zst
```

A browser window opens for the WatIAM and Duo login and closes by itself afterwards. If the run is interrupted or the session expires, run the same command again and it continues where it stopped.

The script only runs from a clean working tree whose commit is pushed to `origin/main`, so every archive can be traced to the exact code that made it. While changing the code, use `bun archive.ts --draft`, which scrapes and verifies into `.marmoset/work-draft/` but never makes a pack. Delete that folder after changing what gets saved, because existing submissions are not downloaded again.

## Archive layout

```
marmoset-archive-<date>-<commit>/
├── manifest.json                  commit, tool versions, counts, and every course and project
│                                  (including projects without submissions) with its deadlines
├── submissions.csv                one row per submission
└── 2023-1-winter/CS136/a3q2-calc/
    └── 01_2023-01-30T1407/        attempt number and submission time
        ├── submission.json        scores, tests with full output, build errors, test run
        ├── submission.html        the page exactly as Marmoset served it
        └── files/                 the submitted code, unpacked
```

- Group accounts get a suffix: `2023-3-fall/CS246_PROJECT+<members>/`.
- Times without a zone are Waterloo local time.
- Submission IDs are only unique within one `instance`, such as `w23-f23`.
- An upload that is not a safe, valid zip is kept as a single file, with `"unpacked": false`.

Extract with `tar --zstd -xf <file>`.

The format is `.tar.zst` rather than `.zip` because many submissions differ only slightly. zstd finds those repeats across files and zip cannot. Measured on 431 submissions (December 2026): 9.1 MB against 46.0 MB with `zip -9`, or 80% smaller.

## Development

```sh
bun test              # offline, against anonymised copies of real pages in fixtures/
bun run typecheck
```

All versions are pinned exactly. Marmoset's pages have been stable for years. The likeliest thing to break is the university login, which is why that step is done by hand in a real browser.
