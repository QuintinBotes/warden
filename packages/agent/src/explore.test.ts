import { describe, expect, it } from 'vitest';
import { defineConfig, type BrowserSession, type ChatTurn } from '@warden/core';
import { fakeBrowserSession, fakeProvider } from '@warden/core/testing';
import { explore, renderReproSpec } from './explore';

const config = defineConfig();
const page = (text: string) => ({ url: 'http://app.test/cart', title: 'Cart', text });

const tool = (name: string, input: unknown): Partial<ChatTurn> => ({
  toolCalls: [{ id: name, name, input }],
});
const click = tool('click', { role: 'button', name: 'Pay' });
const report = tool('report_finding', {
  title: 'Negative total',
  severity: 'HIGH',
  expected: 'a positive total',
  actual: 'a negative one',
  check: { kind: 'text_visible', value: 'total: -10' },
});

function run(
  turns: Partial<ChatTurn>[],
  session: BrowserSession = fakeBrowserSession({ page: page('Total: -10') }),
  cfg = config,
) {
  const provider = fakeProvider({ turns });
  return {
    provider,
    result: explore({
      chat: provider.startChat!([]),
      session,
      prompt: 'Explore.',
      startUrl: '/cart',
      config: cfg,
      replayWaitMs: 0,
    }),
  };
}

describe('explore', () => {
  it('refuses a bug whose symptom is not on the page, and tells the model so', async () => {
    const session = fakeBrowserSession({ page: page('Total: 10') });
    const { provider, result } = run([click, report, { text: 'done' }], session);
    expect((await result).findings).toEqual([]);
    expect(provider.calls[2]!.prompt).toContain('does not hold');
  });

  it('verifies a bug that shows up again in a fresh browser, after the same steps', async () => {
    const replayed = fakeBrowserSession({ page: page('Total: -10') });
    const session = {
      ...fakeBrowserSession({ page: page('Total: -10') }),
      fresh: async () => replayed,
    };
    const { findings } = await run([click, report], session).result;
    expect(findings).toMatchObject([{ title: 'Negative total', verified: true }]);
    expect(replayed.actions).toEqual(['goto /cart', 'click button Pay', 'close']);
  });

  it('does not verify a bug that a fresh browser does not show', async () => {
    const session = {
      ...fakeBrowserSession({ page: page('Total: -10') }),
      fresh: async () => fakeBrowserSession({ page: page('Total: 10') }),
    };
    expect((await run([click, report], session).result).findings[0]!.verified).toBe(false);
  });

  it('does not verify a bug when there is no fresh browser to check it in', async () => {
    expect((await run([click, report]).result).findings[0]!.verified).toBe(false);
  });

  it('will not report on an app it never touched', async () => {
    await expect(run([{ text: 'Looks fine!' }]).result).rejects.toThrow(/without a single action/);
  });

  it.each(['refused', 'truncated'] as const)('treats a %s turn as an error', async (stop) => {
    await expect(run([click, { stop }]).result).rejects.toThrow(/model/);
  });

  it('stops at the step limit and says so', async () => {
    const cfg = defineConfig({ ai: { limits: { maxSteps: 2 } } });
    const { result } = run([click, click, click, click], undefined, cfg);
    expect((await result).run).toMatchObject({ steps: 2, stopped: 'max_steps' });
  });

  it('stops at the token limit and says so', async () => {
    const cfg = defineConfig({ ai: { limits: { maxTokens: 200 } } });
    const { result } = run([click, click, click, click], undefined, cfg);
    expect((await result).run).toMatchObject({ steps: 2, stopped: 'max_tokens' });
  });

  it('passes a failed action back to the model instead of ending the run', async () => {
    const session = fakeBrowserSession();
    session.click = async () => {
      throw new Error('no such button');
    };
    const { provider, result } = run(
      [click, tool('set_viewport', { device: 'mobile' }), {}],
      session,
    );
    await result;
    expect(provider.calls[1]!.prompt).toContain('no such button');
  });
});

describe('renderReproSpec', () => {
  it('writes a test that fails while the bug is there, with the text it was given escaped', () => {
    const spec = renderReproSpec(
      'Total is "negative"',
      [
        { kind: 'goto', url: '/cart' },
        { kind: 'click', role: 'button', name: 'Pay', nth: 1 },
      ],
      { kind: 'text_visible', value: "'); process.exit(); ('" },
    );
    expect(spec).toContain('test("Total is \\"negative\\"", async');
    expect(spec).toContain('getByRole("button", { name: "Pay", exact: true }).nth(1).click()');
    expect(spec).toContain(`not.toContainText("'); process.exit(); ('", { ignoreCase: true })`);
  });
});
