import { chromium, type Browser, type BrowserContext } from 'playwright';
import { existsSync, mkdirSync } from 'fs';
import path from 'path';
import { progress } from './progress.js';

export const MARMOSET_BASE = 'https://marmoset.student.cs.uwaterloo.ca';
const CAS_HOST = 'cas.uwaterloo.ca';

const AUTH_DIR = path.join(process.cwd(), 'playwright', '.auth');
export const AUTH_FILE = path.join(AUTH_DIR, 'session.json');

let _browser: Browser | null = null;

export async function closeBrowser(): Promise<void> {
  if (_browser) {
    await _browser.close();
    _browser = null;
  }
}

export async function createSessionContext(): Promise<BrowserContext> {
  if (!_browser) throw new Error('No browser available. Call ensureAuth() first.');
  return _browser.newContext({ storageState: AUTH_FILE });
}

export async function ensureAuth(): Promise<BrowserContext> {
  mkdirSync(AUTH_DIR, { recursive: true });

  if (existsSync(AUTH_FILE)) {
    progress.step('Found saved session, checking validity...');
    _browser = await chromium.launch({ headless: true });
    const context = await _browser.newContext({ storageState: AUTH_FILE });
    const page = await context.newPage();
    try {
      await page.goto(MARMOSET_BASE, { waitUntil: 'domcontentloaded', timeout: 15_000 });
      const isCAS = page.url().includes(CAS_HOST);
      await page.close();
      if (!isCAS) {
        progress.success('Session is valid.');
        return context;
      }
    } catch (err) {
      await page.close();
    }
    await context.close();
    await _browser.close();
    _browser = null;
    progress.warn('Saved session has expired, opening browser to re-login...');
  }

  return doLogin();
}

export async function doLogin(): Promise<BrowserContext> {
  progress.section('CAS Login');
  console.log('  Opening a browser window. Please log in with your WatIAM credentials.');
  console.log('  Once you see the Marmoset course list, come back here and press Enter.\n');

  const browser = await chromium.launch({ headless: false });
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(MARMOSET_BASE);

  await waitForEnter('  Press Enter after you have logged in successfully: ');

  // Verify we're actually on Marmoset, not still on CAS
  const currentUrl = page.url();
  if (currentUrl.includes(CAS_HOST)) {
    await context.close();
    await browser.close();
    throw new Error('Login did not complete — still on CAS login page. Please try again.');
  }

  await context.storageState({ path: AUTH_FILE });
  progress.success(`Session saved to ${AUTH_FILE}`);

  await page.close();
  // Re-open headless context with saved state for subsequent use
  await browser.close();

  _browser = await chromium.launch({ headless: true });
  const headlessContext = await _browser.newContext({ storageState: AUTH_FILE });
  return headlessContext;
}

function waitForEnter(prompt: string): Promise<void> {
  return new Promise(resolve => {
    process.stdout.write(prompt);
    process.stdin.setEncoding('utf8');
    process.stdin.once('data', () => resolve());
  });
}
