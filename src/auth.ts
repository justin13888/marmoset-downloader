import { chromium, type Browser, type BrowserContext } from 'playwright';
import { existsSync, mkdirSync } from 'fs';
import path from 'path';
import { progress } from './progress.js';

export const MARMOSET_BASE = 'https://marmoset.student.cs.uwaterloo.ca';
const MARMOSET_HOST = 'marmoset.student.cs.uwaterloo.ca';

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
  const context = await _browser.newContext({ storageState: AUTH_FILE });
  // Strip instance-level cookies (path like /marmoset-*) so this context must
  // freshly authenticate via PerformLogin — prevents stale cookies from AUTH_FILE
  // silently locking the context to a single account.
  const cookies = await context.cookies();
  const hasInstanceCookies = cookies.some(c => /^\/marmoset-/.test(c.path));
  if (hasInstanceCookies) {
    await context.clearCookies();
    await context.addCookies(cookies.filter(c => !/^\/marmoset-/.test(c.path)));
  }
  return context;
}

export async function ensureAuth(): Promise<BrowserContext> {
  mkdirSync(AUTH_DIR, { recursive: true });

  if (existsSync(AUTH_FILE)) {
    progress.step('Found saved session, checking validity...');
    _browser = await chromium.launch({ headless: true });
    const context = await _browser.newContext({ storageState: AUTH_FILE });
    const valid = await isSessionValid(context);
    if (valid) {
      progress.success('Session is valid.');
      return context;
    }
    await context.close();
    await _browser.close();
    _browser = null;
    progress.warn('Saved session has expired, opening browser to re-login...');
  }

  return doLogin();
}

async function isSessionValid(context: BrowserContext): Promise<boolean> {
  const page = await context.newPage();
  try {
    // Use 'commit' so we inspect the raw HTTP response before any JS runs
    const response = await page.goto(MARMOSET_BASE, { waitUntil: 'commit', timeout: 15_000 });
    if (!response) return false;

    // Server-side redirect (302) to SSO → URL is no longer Marmoset
    if (!response.url().includes(MARMOSET_HOST)) return false;

    // SAML POST binding: Marmoset returns 200 with an auto-submit form to ADFS
    const body = await response.text().catch(() => '');
    if (body.includes('SAMLRequest')) return false;

    return true;
  } catch {
    return false;
  } finally {
    await page.close();
  }
}

export async function doLogin(): Promise<BrowserContext> {
  progress.section('UWaterloo Login');
  console.log('  Opening a browser window. Please log in with your WatIAM credentials.');
  console.log('  Once you see the Marmoset course list, come back here and press Enter.\n');

  const browser = await chromium.launch({ headless: false });
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(MARMOSET_BASE);

  await waitForEnter('  Press Enter after you have logged in successfully: ');

  // Verify we're actually on Marmoset, not still on SSO login
  const currentUrl = page.url();
  if (!currentUrl.includes(MARMOSET_HOST)) {
    await context.close();
    await browser.close();
    throw new Error('Login did not complete — still on login page. Please try again.');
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
