export { executionToCtrf, type ExecutionToCtrfOptions } from './ctrf.js';
export { renderPrReport, type RenderPrReportExtras } from './pr-report.js';
export {
  renderVisualFindingsTable,
  renderVisualRegressionSection,
} from './visual-comment-reporter.js';
export { computeGateDecision, resolveGateDecision } from './gate-decision.js';
export { CtrfReporter } from './ctrf-reporter.js';
export {
  GithubJobSummaryReporter,
  type GithubJobSummaryReporterOptions,
} from './github-job-summary-reporter.js';
export { PrCommentReporter } from './pr-comment-reporter.js';
export { CheckRunReporter } from './check-run-reporter.js';
export { VcsCommentReporter, repoRefFromContext } from './vcs-comment-reporter.js';
export { VcsCheckReporter } from './vcs-check-reporter.js';
export { createReporters, type CreateReportersDeps } from './create-reporters.js';
export { aggregate, mergeCtrf, readCtrfReports } from './aggregate.js';
export type {
  CheckRunAnnotation,
  OctokitChecksClient,
  OctokitIssuesClient,
} from './octokit-like.js';
