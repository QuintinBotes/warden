import type { ZodType } from 'zod';

/**
 * Browser engine abstraction. Deterministic interactions (`click`/`fill`/`goto`) and
 * AI-driven ones (`act`/`extract`) live behind one interface so Playwright (CI default),
 * the Claude-in-Chrome extension (`claude-chrome`, local-first), and Stagehand (v2) are
 * interchangeable via config.
 */

export interface BrowserLaunchOptions {
  headless: boolean;
  viewport: { width: number; height: number };
  timeout: number;
  baseUrl?: string;
  /** Playwright storage-state file to start signed in from. */
  storageState?: string;
  /** Origins the page may navigate to. Anything else is refused; omit to allow every origin. */
  allowedOrigins?: string[];
}

export interface PageState {
  url: string;
  title: string;
  text: string;
}

export interface BrowserSession {
  goto(url: string): Promise<void>;
  /** Deterministic, role-based interaction (Playwright-style). */
  click(role: string, name: string, nth?: number): Promise<void>;
  fill(label: string, value: string): Promise<void>;
  /** AI/dynamic action from a natural-language instruction (Claude-Chrome or Stagehand). */
  act(instruction: string): Promise<void>;
  extract<T>(instruction: string, schema: ZodType<T>): Promise<T>;
  screenshot(path: string): Promise<void>;
  readPage(): Promise<PageState>;
  /** Accessibility tree of the page — the roles and names `click` and `fill` take. */
  snapshot?(): Promise<string>;
  press?(key: string): Promise<void>;
  select?(label: string, value: string): Promise<void>;
  /** Uncaught exceptions, console errors and 5xx responses seen so far. */
  problems?(): string[];
  /** A second session with none of this one's state, for replaying steps from scratch. */
  fresh?(): Promise<BrowserSession>;
  setViewport(width: number, height: number): Promise<void>;
  close(): Promise<void>;
}

export interface BrowserEngine {
  name: 'playwright' | 'claude-chrome' | 'stagehand';
  launch(opts: BrowserLaunchOptions): Promise<BrowserSession>;
}
