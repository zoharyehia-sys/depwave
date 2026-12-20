import { runDoctor, type CacheCheckInput, type DoctorInput, type GitCheckInput } from '@depwave/core';
import { renderDoctorMarkdown, renderDoctorText } from '@depwave/reporters';
import { Command, Option } from 'clipanion';
import * as t from 'typanion';
import { AnalysisPipeline, createPipeline } from '../AnalysisPipeline.js';
import { EXIT_FAILURE } from './ImpactCommand.js';

/** `--strict` and the verdict isn't safe: a gate CI can run before trusting selective runs. */
export const EXIT_UNSAFE = 5;

export class DoctorCommand extends Command {
  static override paths = [['doctor']];

  static override usage = Command.Usage({
    description: 'Say whether this repository is safe for selective test runs: git and the merge base, workspace detection, unresolved imports, test runner and test files, and cache health.',
    examples: [
      ['Before turning on selective runs in CI', '$0 doctor'],
      ['Gate on it: exit non-zero unless everything checks out', '$0 doctor --strict'],
    ],
  });

  base = Option.String('--base', 'origin/main', { description: 'Base revision (the merge-base with --head is used)' });
  head = Option.String('--head', 'HEAD', { description: 'Head revision' });
  format = Option.String('--format', 'text', { validator: t.isEnum(['text', 'json', 'markdown'] as const), description: 'text (default), json, or markdown' });
  cwd = Option.String('--cwd', { description: 'Repository to check (defaults to the current directory)' });
  cache = Option.Boolean('--cache', true, { description: 'Check the persistent cache in .depwave/ (--no-cache to skip it)' });
  strict = Option.Boolean('--strict', false, { description: `Exit with ${EXIT_UNSAFE} unless the verdict is "safe"` });

  async execute(): Promise<number> {
    let closeCache = (): void => {};
    try {
      const pipeline = await createPipeline(this.cwd ?? process.cwd(), { cache: this.cache });
      closeCache = () => pipeline.deps.cache?.close();

      const headResult = await checkHead(pipeline, this.head);
      const input: DoctorInput = {
        git: await checkGit(pipeline, this.base, this.head, headResult !== undefined),
        cache: checkCache(this.cache, pipeline),
        ...(headResult ? { head: headResult } : {}),
      };
      const report = runDoctor(input);
      const output = {
        text: () => renderDoctorText(report),
        markdown: () => renderDoctorMarkdown(report),
        json: () => `${JSON.stringify(report, null, 2)}\n`,
      };
      this.context.stdout.write(output[this.format]());
      return this.strict && report.verdict !== 'safe' ? EXIT_UNSAFE : 0;
    } catch (error) {
      this.context.stderr.write(`depwave: ${error instanceof Error ? error.message : String(error)}\n`);
      return EXIT_FAILURE;
    } finally {
      closeCache();
    }
  }
}

/** The head revision's graph and workspace, or undefined (with the error folded into the git check) if it doesn't resolve. */
async function checkHead(pipeline: AnalysisPipeline, head: string): Promise<DoctorInput['head']> {
  try {
    const { graph, unresolved, workspace } = await pipeline.graphAt(head);
    return { workspace, graph, unresolved };
  } catch {
    return undefined;
  }
}

/** Needs `head` to have resolved too: a merge-base against an unresolvable head is meaningless even if git reports one. */
async function checkGit(pipeline: AnalysisPipeline, base: string, head: string, headResolved: boolean): Promise<GitCheckInput> {
  try {
    const mergeBase = await pipeline.deps.git.mergeBase(base, head);
    if (!headResolved) throw new Error(`${head} does not resolve`);
    return { ok: true, base, head, mergeBase };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function checkCache(enabled: boolean, pipeline: AnalysisPipeline): CacheCheckInput {
  if (!enabled || !pipeline.deps.cache) return { enabled: false };
  try {
    return { enabled: true, stats: pipeline.deps.cache.stats() };
  } catch (error) {
    return { enabled: true, error: error instanceof Error ? error.message : String(error) };
  }
}
