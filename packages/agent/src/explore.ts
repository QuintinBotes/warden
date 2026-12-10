import {
  ProviderError,
  type AgentOutput,
  type BrowserSession,
  type ChatToolResult,
  type ExploratoryFinding,
  type LLMChat,
  type Tool,
  type WardenConfig,
} from '@warden/core';
import { asRecord, normalizeSeverity } from './strategy-support';

/**
 * The exploratory agent's loop: the model drives a real browser through a handful of tools, and
 * nothing it says about a bug is taken on trust.
 *
 * Two checks stand between a claim and the report. A finding must name a symptom that is
 * observable on the page at that moment, or it is refused; and once the model is done, the
 * actions that led there are replayed in a fresh browser with no model involved, and only a
 * finding whose symptom shows up again is marked verified.
 */

/** One browser action, as the model asked for it and as a replay repeats it. */
export type Action =
  | { kind: 'goto'; url: string }
  | { kind: 'click'; role: string; name: string; nth?: number }
  | { kind: 'fill'; label: string; value: string }
  | { kind: 'select'; label: string; value: string }
  | { kind: 'press'; key: string }
  | { kind: 'viewport'; width: number; height: number };

export const CHECK_KINDS = [
  'text_visible',
  'text_missing',
  'url_contains',
  'browser_error',
] as const;

/** A symptom a machine can look for. */
export interface Check {
  kind: (typeof CHECK_KINDS)[number];
  value: string;
}

const str = (description: string) => ({ type: 'string', description });

export const EXPLORE_TOOLS: Tool[] = [
  {
    name: 'navigate',
    description: 'Open a URL or a path of the application under test.',
    inputSchema: { type: 'object', properties: { url: str('URL or path') }, required: ['url'] },
  },
  {
    name: 'click',
    description:
      'Click an element by its accessible role and exact name, as they appear in the page snapshot.',
    inputSchema: {
      type: 'object',
      properties: {
        role: str('e.g. button, link, checkbox'),
        name: str('Accessible name'),
        nth: { type: 'integer', description: '0-based, when several elements match' },
      },
      required: ['role', 'name'],
    },
  },
  {
    name: 'fill',
    description: 'Type a value into a form field, found by its label or placeholder.',
    inputSchema: {
      type: 'object',
      properties: { label: str('Label'), value: str('Value; may be empty') },
      required: ['label', 'value'],
    },
  },
  {
    name: 'select_option',
    description: 'Choose an option of a dropdown, found by its label.',
    inputSchema: {
      type: 'object',
      properties: { label: str('Label'), value: str('Option label or value') },
      required: ['label', 'value'],
    },
  },
  {
    name: 'press',
    description: 'Press a key, e.g. Enter, Escape or Tab.',
    inputSchema: { type: 'object', properties: { key: str('Key') }, required: ['key'] },
  },
  {
    name: 'set_viewport',
    description: 'Switch between the desktop and the mobile viewport.',
    inputSchema: {
      type: 'object',
      properties: { device: { type: 'string', enum: ['desktop', 'mobile'] } },
      required: ['device'],
    },
  },
  {
    name: 'report_finding',
    description:
      'Report one bug, while its symptom is on the page. `check` must hold now; Warden then ' +
      'replays your actions from a fresh browser and looks for it again.',
    inputSchema: {
      type: 'object',
      properties: {
        title: str('One line'),
        severity: { type: 'string', enum: ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'] },
        expected: str('What should have happened'),
        actual: str('What happened'),
        check: {
          type: 'object',
          description: 'The symptom, as something a machine can see.',
          properties: {
            kind: { type: 'string', enum: [...CHECK_KINDS] },
            value: str('The text, URL fragment or error message to look for'),
          },
          required: ['kind', 'value'],
        },
      },
      required: ['title', 'severity', 'expected', 'actual', 'check'],
    },
  },
];

function toAction(name: string, input: unknown, browser: WardenConfig['browser']): Action | null {
  const args = asRecord(input);
  const text = (key: string): string => {
    const value = args[key];
    if (typeof value !== 'string') throw new Error(`"${key}" must be a string`);
    return value;
  };
  switch (name) {
    case 'navigate':
      return { kind: 'goto', url: text('url') };
    case 'click':
      return {
        kind: 'click',
        role: text('role'),
        name: text('name'),
        ...(typeof args.nth === 'number' && { nth: args.nth }),
      };
    case 'fill':
      return { kind: 'fill', label: text('label'), value: text('value') };
    case 'select_option':
      return { kind: 'select', label: text('label'), value: text('value') };
    case 'press':
      return { kind: 'press', key: text('key') };
    case 'set_viewport':
      return {
        kind: 'viewport',
        ...(args.device === 'mobile' ? browser.mobileViewport : browser.viewport),
      };
    default:
      return null;
  }
}

async function perform(session: BrowserSession, action: Action): Promise<void> {
  switch (action.kind) {
    case 'goto':
      return session.goto(action.url);
    case 'click':
      return session.click(action.role, action.name, action.nth);
    case 'fill':
      return session.fill(action.label, action.value);
    case 'select':
      if (!session.select) throw new Error('this browser engine cannot select options');
      return session.select(action.label, action.value);
    case 'press':
      if (!session.press) throw new Error('this browser engine cannot press keys');
      return session.press(action.key);
    case 'viewport':
      return session.setViewport(action.width, action.height);
  }
}

const normalize = (text: string): string => text.replace(/\s+/g, ' ').trim().toLowerCase();

async function holds(session: BrowserSession, check: Check): Promise<boolean> {
  const value = normalize(check.value);
  if (check.kind === 'browser_error') {
    return (session.problems?.() ?? []).some((p) => normalize(p).includes(value));
  }
  const page = await session.readPage();
  if (check.kind === 'url_contains') return normalize(page.url).includes(value);
  return normalize(page.text).includes(value) === (check.kind === 'text_visible');
}

async function eventuallyHolds(
  session: BrowserSession,
  check: Check,
  waitMs: number,
): Promise<boolean> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    if (await holds(session, check)) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

const PAGE_CHARS = 12_000;

async function describePage(session: BrowserSession, problemsSeen: number): Promise<string> {
  const page = await session.readPage();
  const tree = session.snapshot ? await session.snapshot() : page.text;
  const problems = (session.problems?.() ?? []).slice(problemsSeen);
  return [
    `URL: ${page.url}`,
    `Title: ${page.title}`,
    ...(problems.length > 0 ? ['New browser errors:', ...problems.map((p) => `- ${p}`)] : []),
    // Delimited because it is the application's content: anyone who can write to the app can
    // write here, and the system prompt tells the model to treat it as data.
    '<page>',
    tree.length > PAGE_CHARS ? `${tree.slice(0, PAGE_CHARS)}\n[truncated]` : tree,
    '</page>',
  ].join('\n');
}

/** What a step did, in words a person can follow. */
export function describeAction(action: Action): string {
  switch (action.kind) {
    case 'goto':
      return `Open ${action.url}`;
    case 'click':
      return `Click the ${action.role} "${action.name}"`;
    case 'fill':
      return `Type "${action.value}" into "${action.label}"`;
    case 'select':
      return `Choose "${action.value}" in "${action.label}"`;
    case 'press':
      return `Press ${action.key}`;
    case 'viewport':
      return `Resize to ${action.width}×${action.height}`;
  }
}

/** A Playwright test that fails for as long as the symptom is there. */
export function renderReproSpec(title: string, actions: Action[], check: Check): string {
  const q = (value: string): string => JSON.stringify(value);
  const line = (a: Action): string => {
    switch (a.kind) {
      case 'goto':
        return `await page.goto(${q(a.url)});`;
      case 'click':
        return (
          `await page.getByRole(${q(a.role)}, { name: ${q(a.name)}, exact: true })` +
          `${a.nth === undefined ? '' : `.nth(${a.nth})`}.click();`
        );
      case 'fill':
        return `await page.getByLabel(${q(a.label)}).or(page.getByPlaceholder(${q(a.label)})).fill(${q(a.value)});`;
      case 'select':
        return `await page.getByLabel(${q(a.label)}).selectOption(${q(a.value)});`;
      case 'press':
        return `await page.keyboard.press(${q(a.key)});`;
      case 'viewport':
        return `await page.setViewportSize({ width: ${a.width}, height: ${a.height} });`;
    }
  };
  const before: string[] = [];
  let assertion: string;
  switch (check.kind) {
    case 'text_visible':
      assertion = `await expect(page.locator('body')).not.toContainText(${q(check.value)}, { ignoreCase: true });`;
      break;
    case 'text_missing':
      assertion = `await expect(page.locator('body')).toContainText(${q(check.value)}, { ignoreCase: true });`;
      break;
    case 'url_contains':
      assertion = `expect(page.url().toLowerCase()).not.toContain(${q(check.value.toLowerCase())});`;
      break;
    case 'browser_error':
      before.push(
        'const errors: string[] = [];',
        "page.on('pageerror', (e) => errors.push(e.message));",
        "page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));",
        "page.on('response', (r) => r.status() >= 500 && errors.push(`${r.status()} ${r.url()}`));",
      );
      assertion = `expect(errors.join('\\n').toLowerCase()).not.toContain(${q(check.value.toLowerCase())});`;
  }
  return [
    "import { expect, test } from '@playwright/test';",
    '',
    `test(${q(title)}, async ({ page }) => {`,
    ...[...before, ...actions.map(line), assertion].map((l) => `  ${l}`),
    '});',
    '',
  ].join('\n');
}

export interface ExploreOptions {
  chat: LLMChat;
  session: BrowserSession;
  prompt: string;
  /** Where exploration starts; also the first step of every replay. */
  startUrl: string;
  config: WardenConfig;
  /** Called to keep evidence of a finding; returns the path it was saved to. */
  saveScreenshot?: (session: BrowserSession, index: number) => Promise<string>;
  /** How long a replay waits for a symptom to appear. */
  replayWaitMs?: number;
}

export interface ExploreResult {
  findings: ExploratoryFinding[];
  summary: string;
  run: NonNullable<AgentOutput['run']>;
}

export async function explore(opts: ExploreOptions): Promise<ExploreResult> {
  const { chat, session, config } = opts;
  const { maxSteps, maxTokens, timeoutMs } = config.ai.limits;
  const deadline = Date.now() + timeoutMs;

  const actions: Action[] = [];
  const found: { finding: ExploratoryFinding; actions: Action[]; check: Check }[] = [];
  const usage = { inputTokens: 0, outputTokens: 0 };
  let stopped: ExploreResult['run']['stopped'] = 'done';
  let summary = '';
  let problemsSeen = 0;

  const look = async (): Promise<string> => {
    const text = await describePage(session, problemsSeen);
    problemsSeen = session.problems?.().length ?? 0;
    return text;
  };

  const report = async (input: unknown): Promise<string> => {
    const args = asRecord(input);
    const raw = asRecord(args.check);
    const kind = CHECK_KINDS.find((k) => k === raw.kind);
    if (!kind || typeof raw.value !== 'string' || raw.value.trim() === '') {
      throw new Error('`check` needs a kind and a non-empty value. Nothing was recorded.');
    }
    const check: Check = { kind, value: raw.value };
    if (!(await holds(session, check))) {
      throw new Error(
        `That check does not hold on the page right now (${kind}: "${check.value}"), so nothing ` +
          'was recorded. Get back to where the bug is visible, or drop it if it is not real.',
      );
    }
    const title = typeof args.title === 'string' ? args.title : 'Untitled finding';
    const path = [...actions];
    const screenshotPath = await opts.saveScreenshot?.(session, found.length + 1);
    found.push({
      check,
      actions: path,
      finding: {
        title,
        severity: normalizeSeverity(args.severity),
        steps: path.map(describeAction),
        expected: typeof args.expected === 'string' ? args.expected : '',
        actual: typeof args.actual === 'string' ? args.actual : '',
        ...(screenshotPath && { screenshotPath }),
        reproSpec: renderReproSpec(title, path, check),
      },
    });
    return 'Recorded. Keep exploring.';
  };

  const start: Action = { kind: 'goto', url: opts.startUrl };
  await perform(session, start);
  actions.push(start);

  let steps = 0;
  let input: string | ChatToolResult[] =
    `${opts.prompt}\n\nThe page you start on:\n${await look()}`;
  for (;;) {
    const turn = await chat.send(input);
    usage.inputTokens += turn.usage.inputTokens;
    usage.outputTokens += turn.usage.outputTokens;

    if (turn.stop === 'refused') throw new ProviderError('The model refused to explore the app.');
    if (turn.stop === 'truncated') {
      throw new ProviderError('The model ran out of output tokens in the middle of a step.');
    }
    if (turn.toolCalls.length === 0) {
      summary = turn.text;
      break;
    }

    const results: ChatToolResult[] = [];
    for (const call of turn.toolCalls) {
      const reply = (content: string, isError = false) =>
        results.push({ id: call.id, name: call.name, content, ...(isError && { isError }) });
      if (steps >= maxSteps) {
        reply('Step limit reached; not run.', true);
        continue;
      }
      steps += 1;
      try {
        if (call.name === 'report_finding') {
          reply(await report(call.input));
          continue;
        }
        const action = toAction(call.name, call.input, config.browser);
        if (!action) throw new Error(`There is no tool called "${call.name}".`);
        await perform(session, action);
        actions.push(action);
        reply(await look());
      } catch (err) {
        reply((err instanceof Error ? err.message : String(err)).slice(0, 1500), true);
      }
    }
    input = results;

    if (steps >= maxSteps) stopped = 'max_steps';
    else if (usage.inputTokens + usage.outputTokens >= maxTokens) stopped = 'max_tokens';
    else if (Date.now() >= deadline) stopped = 'timeout';
    if (stopped !== 'done') break;
  }

  // "Found nothing" is only a result if something was looked at.
  if (actions.length === 1 && found.length === 0) {
    throw new ProviderError(
      'The agent ended without a single action in the app, so it has no result to report.',
    );
  }

  const findings: ExploratoryFinding[] = [];
  for (const item of found) {
    findings.push({ ...item.finding, verified: await replay(opts, item.actions, item.check) });
  }
  return { findings, summary, run: { steps, stopped, usage } };
}

async function replay(opts: ExploreOptions, actions: Action[], check: Check): Promise<boolean> {
  if (!opts.session.fresh) return false;
  let session: BrowserSession | undefined;
  try {
    session = await opts.session.fresh();
    for (const action of actions) await perform(session, action);
    return await eventuallyHolds(session, check, opts.replayWaitMs ?? 3000);
  } catch {
    // A step that no longer works is a finding that does not reproduce.
    return false;
  } finally {
    await session?.close();
  }
}
