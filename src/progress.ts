export class Progress {
  private startTime = Date.now();

  section(label: string): void {
    console.log(`\n── ${label}`);
  }

  step(message: string): void {
    console.log(`  ${message}`);
  }

  info(message: string): void {
    console.log(`  ℹ ${message}`);
  }

  success(message: string): void {
    console.log(`  ✓ ${message}`);
  }

  warn(message: string): void {
    console.log(`  ⚠ ${message}`);
  }

  error(message: string): void {
    console.error(`  ✗ ${message}`);
  }

  counter(current: number, total: number, label: string): void {
    const pct = total > 0 ? Math.round((current / total) * 100) : 0;
    const bar = buildBar(pct, 20);
    process.stdout.write(`\r  [${bar}] ${current}/${total} ${label}  `);
    if (current === total) process.stdout.write('\n');
  }

  elapsed(): string {
    const ms = Date.now() - this.startTime;
    const s = Math.round(ms / 1000);
    return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
  }
}

function buildBar(pct: number, width: number): string {
  const filled = Math.round((pct / 100) * width);
  return '█'.repeat(filled) + '░'.repeat(width - filled);
}

export const progress = new Progress();
