import type { ZodType } from 'zod';
import {
  BrowserError,
  type BrowserEngine,
  type BrowserLaunchOptions,
  type BrowserSession,
} from '@warden/core';

/**
 * The Playwright engine — Warden's CI default. Deterministic, role-based interactions
 * (`goto`/`click`/`fill`) map onto Playwright's locator API; the AI actions (`act`/`extract`)
 * are unsupported here and throw, since they require the `claude-chrome` (or v2 `stagehand`)
 * engine. Playwright is imported lazily inside `launch()` so unit tests that never launch a
 * real browser do not need one installed at import time.
 */

/** A locator returned by Playwright's `getByRole` / `getByLabel`. */
export interface PlaywrightLocator {
  click(): Promise<void>;
  fill(value: string): Promise<void>;
  selectOption?(value: string): Promise<unknown>;
  ariaSnapshot?(): Promise<string>;
  nth?(index: number): PlaywrightLocator;
  or?(other: PlaywrightLocator): PlaywrightLocator;
}

/**
 * The structural subset of Playwright's `Page` that {@link buildPlaywrightSession} depends on.
 * Keeping it structural lets the mapping be unit-tested against a lightweight fake page with no
 * real browser.
 */
export interface PlaywrightPage {
  goto(url: string): Promise<unknown>;
  getByRole(role: string, options?: { name?: string; exact?: boolean }): PlaywrightLocator;
  getByLabel(label: string): PlaywrightLocator;
  getByPlaceholder?(text: string): PlaywrightLocator;
  locator?(selector: string): PlaywrightLocator;
  keyboard?: { press(key: string): Promise<void> };
  screenshot(options: { path: string }): Promise<unknown>;
  url(): string;
  title(): Promise<string>;
  innerText(selector: string): Promise<string>;
  setViewportSize(size: { width: number; height: number }): Promise<void>;
}

const NO_AI_ACTIONS =
  'requires the claude-chrome or stagehand engine; the playwright engine only supports deterministic interactions';

/**
 * Wrap a Playwright `Page` in a Warden {@link BrowserSession}. `cleanup` (when provided) tears
 * down the browser/context and is invoked on `close()`.
 */
export function buildPlaywrightSession(
  page: PlaywrightPage,
  cleanup?: () => Promise<void>,
  extras: Pick<BrowserSession, 'problems' | 'fresh'> = {},
): BrowserSession {
  return {
    ...extras,
    async goto(url) {
      await page.goto(url);
    },
    async click(role, name, nth) {
      const matches = page.getByRole(role, { name, exact: true });
      await (nth === undefined ? matches : (matches.nth?.(nth) ?? matches)).click();
    },
    async fill(label, value) {
      const byLabel = page.getByLabel(label);
      const byPlaceholder = page.getByPlaceholder?.(label);
      await (byPlaceholder && byLabel.or ? byLabel.or(byPlaceholder) : byLabel).fill(value);
    },
    ...(page.keyboard && { press: (key: string) => page.keyboard!.press(key) }),
    async select(label, value) {
      await page.getByLabel(label).selectOption?.(value);
    },
    ...(page.locator && {
      snapshot: async () => (await page.locator!('body').ariaSnapshot?.()) ?? '',
    }),
    async act() {
      throw new BrowserError(`act() ${NO_AI_ACTIONS}`);
    },
    async extract<T>(_instruction: string, _schema: ZodType<T>): Promise<T> {
      throw new BrowserError(`extract() ${NO_AI_ACTIONS}`);
    },
    async screenshot(path) {
      await page.screenshot({ path });
    },
    async readPage() {
      return { url: page.url(), title: await page.title(), text: await page.innerText('body') };
    },
    async setViewport(width, height) {
      await page.setViewportSize({ width, height });
    },
    async close() {
      if (cleanup) await cleanup();
    },
  };
}

export class PlaywrightEngine implements BrowserEngine {
  readonly name = 'playwright' as const;

  /** Directory where recorded video and the trace bundle are written. */
  constructor(private readonly mediaDir: string = 'test-results/media') {}

  async launch(opts: BrowserLaunchOptions): Promise<BrowserSession> {
    // Lazy import: only pull in Playwright (and require a browser binary) when actually launching.
    const { chromium } = await import('playwright');
    const browser = await chromium.launch({ headless: opts.headless });

    const open = async (media: boolean): Promise<BrowserSession> => {
      // Video and a trace with screenshots give the dashboard's E2E replay something to show.
      const context = await browser.newContext({
        viewport: opts.viewport,
        baseURL: opts.baseUrl,
        ...(opts.storageState && { storageState: opts.storageState }),
        ...(media && { recordVideo: { dir: this.mediaDir } }),
      });
      if (media) await context.tracing.start({ screenshots: true, snapshots: true });

      // A page the app links to is not the app: without this, one click on an external link has
      // the agent filling in a stranger's forms.
      const allowed = opts.allowedOrigins;
      if (allowed) {
        await context.route('**/*', (route) => {
          const request = route.request();
          const leaving =
            request.isNavigationRequest() && !allowed.includes(new URL(request.url()).origin);
          return leaving ? route.abort('blockedbyclient') : route.fallback();
        });
      }

      const page = await context.newPage();
      page.setDefaultTimeout(opts.timeout);

      const problems: string[] = [];
      page.on('pageerror', (err) => problems.push(`Uncaught exception: ${err.message}`));
      page.on('console', (msg) => {
        if (msg.type() === 'error') problems.push(`Console error: ${msg.text()}`);
      });
      page.on('response', (res) => {
        if (res.status() >= 500) {
          problems.push(`HTTP ${res.status()}: ${res.request().method()} ${res.url()}`);
        }
      });

      const close = async () => {
        if (media) {
          try {
            await context.tracing.stop({ path: `${this.mediaDir}/trace.zip` });
          } catch {
            // tracing may not have started cleanly; tearing down regardless.
          }
        }
        await context.close();
        if (media) await browser.close();
      };

      return buildPlaywrightSession(page as unknown as PlaywrightPage, close, {
        problems: () => [...problems],
        fresh: () => open(false),
      });
    };

    return open(true);
  }
}
