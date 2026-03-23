import { doLogin } from '../auth.js';
import { progress } from '../progress.js';

export async function runLogin(): Promise<void> {
  progress.section('Marmoset Login');
  try {
    const context = await doLogin();
    await context.browser()?.close();
    progress.success('Login successful. Session saved.');
    console.log('\n  Run `bun start` to begin downloading.\n');
  } catch (err) {
    progress.error(`Login failed: ${(err as Error).message}`);
    process.exit(1);
  }
}
