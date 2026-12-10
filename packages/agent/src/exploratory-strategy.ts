import path from 'node:path';
import {
  BrowserError,
  ProviderError,
  type AgentInput,
  type AgentOutput,
  type AgentStrategy,
  type ExploratoryFinding,
} from '@warden/core';
import { renderCujMissionBrief } from '@warden/cuj';
import { EXPLORATORY_SYSTEM_PROMPT } from './prompts';
import { EXPLORE_TOOLS, explore, type ExploreResult } from './explore';
import { summarizeChange, summarizeFixtures } from './strategy-support';

const SEVERITY_ORDER: Record<ExploratoryFinding['severity'], number> = {
  CRITICAL: 0,
  HIGH: 1,
  MEDIUM: 2,
  LOW: 3,
};

/**
 * Exploratory strategy — "browse and break things". Builds the mission from the change under
 * test, then lets the model drive the injected browser (see {@link explore}).
 */
export class ExploratoryStrategy implements AgentStrategy {
  readonly name = 'exploratory' as const;

  async run(input: AgentInput): Promise<AgentOutput> {
    const { browser, provider, config } = input;
    if (!browser) {
      throw new BrowserError('Exploratory strategy requires a BrowserSession (input.browser).');
    }
    if (!provider.startChat) {
      throw new ProviderError(
        `The "${provider.name}" provider cannot hold a tool-using conversation, which exploring needs.`,
      );
    }

    const targetUrl = input.url ?? '/';
    const promptParts: string[] = [];
    if (input.cuj) {
      const steps = [...input.cuj.steps].sort((a, b) => a.order - b.order);
      promptParts.push(
        renderCujMissionBrief(input.cuj),
        'Walk these steps in order before anything else:',
        ...steps.map((step) => `${step.order}. ${step.name}`),
        '',
      );
    }
    promptParts.push(
      `Target URL: ${targetUrl}`,
      '',
      'Change under test:',
      '<change>',
      summarizeChange(input.changeSurface, input.diff),
      '</change>',
    );
    if (input.fixtures) {
      promptParts.push(
        '',
        summarizeFixtures(input.fixtures),
        '',
        'Reference these real seeded record identifiers in your findings instead of guessing values ' +
          'from the page.',
      );
    }
    promptParts.push('', 'Explore the application and report every bug you can show.');

    const artifactsDir = input.artifactsDir;
    const result = await explore({
      chat: provider.startChat(EXPLORE_TOOLS, {
        systemPrompt: EXPLORATORY_SYSTEM_PROMPT,
        model: config.ai.model,
      }),
      session: browser,
      prompt: promptParts.join('\n'),
      startUrl: targetUrl,
      config,
      ...(artifactsDir && {
        saveScreenshot: async (session, index) => {
          const file = path.join(artifactsDir, `finding-${index}.png`);
          await session.screenshot(file);
          return file;
        },
      }),
    });

    const findings = result.findings.sort(
      (a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity],
    );
    return {
      findings,
      run: result.run,
      markdownReport: renderReport(targetUrl, findings, result),
    };
  }
}

const STOP_NOTES: Record<ExploreResult['run']['stopped'], string> = {
  done: '',
  max_steps: ' It stopped at the step limit, so parts of the app were not looked at.',
  max_tokens: ' It stopped at the token limit, so parts of the app were not looked at.',
  timeout: ' It stopped at the time limit, so parts of the app were not looked at.',
};

function renderReport(
  targetUrl: string,
  findings: ExploratoryFinding[],
  { run, summary }: ExploreResult,
): string {
  const { inputTokens, outputTokens } = run.usage;
  const lines: string[] = [
    '# Exploratory QA Report',
    '',
    `**Target:** ${targetUrl}`,
    `**Run:** ${run.steps} steps, ${inputTokens + outputTokens} tokens.${STOP_NOTES[run.stopped]}`,
    '',
  ];

  if (summary.trim().length > 0) {
    lines.push('## Summary', '', summary.trim(), '');
  }

  lines.push(`## Findings (${findings.length})`, '');
  if (findings.length === 0) {
    lines.push('No issues were found during exploration.');
  } else {
    for (const finding of findings) {
      lines.push(`### [${finding.severity}] ${finding.title}`, '');
      lines.push(
        finding.verified
          ? '**Verified:** reproduced from scratch in a fresh browser.'
          : '**Not verified:** replaying the steps did not show it again.',
        '',
      );
      if (finding.steps.length > 0) {
        lines.push('**Steps to reproduce:**');
        finding.steps.forEach((step, i) => lines.push(`${i + 1}. ${step}`));
        lines.push('');
      }
      lines.push(`**Expected:** ${finding.expected}`);
      lines.push(`**Actual:** ${finding.actual}`);
      if (finding.screenshotPath) {
        lines.push(`**Screenshot:** ${finding.screenshotPath}`);
      }
      lines.push('');
    }
  }

  return lines.join('\n').trimEnd() + '\n';
}
