#!/usr/bin/env bun
import { runLogin } from './src/commands/login.js';
import { runList } from './src/commands/list.js';
import { runDownload } from './src/commands/download.js';
import { runInteractive } from './src/commands/interactive.js';

const [, , command, ...args] = process.argv;

async function main(): Promise<void> {
  switch (command) {
    case 'login':
      await runLogin();
      break;

    case 'list':
      await runList(args);
      break;

    case 'download':
      await runDownload(args);
      break;

    case 'help':
    case '--help':
    case '-h':
      printHelp();
      break;

    case undefined:
      await runInteractive();
      break;

    default:
      console.error(`Unknown command: ${command}`);
      printHelp();
      process.exit(1);
  }
}

function printHelp(): void {
  console.log(`
  Marmoset Downloader

  Usage:
    bun start                          Interactive guided flow (default)
    bun start login                    Authenticate with UWaterloo CAS
    bun start list [--term <term>]     List courses and projects
    bun start download [options]       Download submissions non-interactively

  Download options:
    --output-dir, -o <dir>   Output directory (default: ./output)
    --term <term>            Filter by term (e.g. "Winter 2026")
    --course <name>          Filter by course name (repeatable)
    --filter <mode>          all | latest | best  (default: all)
    --overwrite              Re-download already-downloaded projects
`);
}

main().catch(err => {
  console.error(`\nFatal error: ${(err as Error).message}`);
  process.exit(1);
});
