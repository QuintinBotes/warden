import { describe, it, expect } from 'vitest';
import { CujSchema, defineConfig, type Cuj } from '@warden/core';
import { fakeProvider, fakeBrowserSession } from '@warden/core/testing';
import { ExploratoryStrategy } from './exploratory-strategy';

const config = defineConfig();

const missionCuj: Cuj = CujSchema.parse({
  id: 'CUJ-checkout',
  name: 'Guest checkout',
  owningTeam: 'payments',
  tier: 'tier1',
  steps: [
    { order: 2, name: 'Pay', module: '@apps/checkout', testIds: [] },
    { order: 1, name: 'Add item to cart', module: '@apps/cart', testIds: [] },
  ],
});

describe('ExploratoryStrategy', () => {
  it('has name "exploratory"', () => {
    expect(new ExploratoryStrategy().name).toBe('exploratory');
  });

  const bug = {
    name: 'report_finding',
    input: {
      title: 'Checkout accepts negative quantity',
      severity: 'HIGH',
      expected: 'Validation error',
      actual: 'Order placed with negative total',
      check: { kind: 'text_visible', value: 'Total: -10' },
    },
  };
  const brokenPage = { url: 'http://localhost:3000/checkout', title: 'Cart', text: 'Total: -10' };

  it('drives the browser and returns what the model reported', async () => {
    const provider = fakeProvider({ text: 'Explored the checkout flow.', toolCalls: [bug] });
    const browser = fakeBrowserSession({ page: brokenPage });

    const output = await new ExploratoryStrategy().run({
      provider,
      browser,
      url: 'http://localhost:3000/checkout',
      config,
      artifactsDir: 'out',
    });

    expect(output.findings).toMatchObject([
      {
        title: 'Checkout accepts negative quantity',
        severity: 'HIGH',
        steps: ['Open http://localhost:3000/checkout', expect.stringContaining('Resize')],
        screenshotPath: 'out/finding-1.png',
      },
    ]);
    expect(output.markdownReport).toContain('Explored the checkout flow.');
    expect(browser.actions[0]).toBe('goto http://localhost:3000/checkout');
    expect(browser.actions).toContain('screenshot out/finding-1.png');
  });

  it('gives an unknown severity a safe default', async () => {
    const output = await new ExploratoryStrategy().run({
      provider: fakeProvider({
        toolCalls: [{ ...bug, input: { ...bug.input, severity: 'APOCALYPTIC' } }],
      }),
      browser: fakeBrowserSession({ page: brokenPage }),
      config,
    });
    expect(output.findings[0]!.severity).toBe('MEDIUM');
  });

  it('produces a non-empty report even when no findings are reported', async () => {
    const output = await new ExploratoryStrategy().run({
      provider: fakeProvider({ text: 'No issues found.' }),
      browser: fakeBrowserSession(),
      config,
    });
    expect(output.findings).toEqual([]);
    expect(output.markdownReport.length).toBeGreaterThan(0);
  });

  it('refuses a provider that cannot hold a conversation', async () => {
    const { startChat: _none, ...provider } = fakeProvider();
    await expect(
      new ExploratoryStrategy().run({ provider, browser: fakeBrowserSession(), config }),
    ).rejects.toThrow(/cannot hold a tool-using conversation/);
  });

  it('throws a BrowserError when no browser session is provided', async () => {
    const provider = fakeProvider();
    await expect(new ExploratoryStrategy().run({ provider, config })).rejects.toMatchObject({
      name: 'BrowserError',
      code: 'E_BROWSER',
    });
  });

  it('asks for the journey steps in order when input.cuj is set', async () => {
    const promptFor = async (cuj?: Cuj): Promise<string> => {
      const provider = fakeProvider({ text: 'done' });
      await new ExploratoryStrategy().run({
        provider,
        browser: fakeBrowserSession(),
        config,
        ...(cuj && { cuj }),
      });
      return provider.calls[0]!.prompt;
    };

    const prompt = await promptFor(missionCuj);
    expect(prompt).toContain('Mission brief: Guest checkout');
    expect(prompt).toContain('payments');
    expect(prompt.indexOf('1. Add item to cart')).toBeGreaterThan(-1);
    expect(prompt.indexOf('2. Pay')).toBeGreaterThan(prompt.indexOf('1. Add item to cart'));

    expect(await promptFor()).not.toContain('Mission brief');
  });
});
