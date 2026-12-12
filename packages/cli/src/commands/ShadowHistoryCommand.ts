import { aggregateShadow } from '@depwave/core';
import { renderShadowHistoryMarkdown, renderShadowHistoryText } from '@depwave/reporters';
import { Command, Option } from 'clipanion';
import * as t from 'typanion';
import { loadShadowRecords } from '../shadow/history.js';
import { EXIT_MISSED } from './ShadowCommand.js';
import { EXIT_FAILURE } from './ImpactCommand.js';

export class ShadowHistoryCommand extends Command {
  static override paths = [['shadow', 'history']];

  static override usage = Command.Usage({
    description: 'Add up many shadow runs: observed recall, its confidence bound, and whether selective runs are backed by the evidence',
    details:
      'Reads the `depwave shadow --format json` outputs CI saved (files, or folders searched for them). Only runs where depwave chose a subset count toward recall: a run where a global trigger selected everything cannot miss. Each miss is labeled: flaky when another run of the same commit had a non-failing result for it, test discovery when depwave does not see the file as a test, otherwise unexplained. With --check, exits with 3 unless the evidence shows the target recall at the given confidence.',
    examples: [
      ['After downloading every build’s depwave-shadow.json artifact into shadow/', '$0 shadow history --input shadow/'],
      ['Gate a switch to selective runs', '$0 shadow history --input shadow/ --check --target 0.999'],
    ],
  });

  input = Option.Array('--input', { description: 'A shadow JSON file, or a folder to search for them; repeatable' });
  target = Option.String('--target', { validator: t.isNumber(), description: 'Recall to show (default 0.999)' });
  confidence = Option.String('--confidence', { validator: t.isNumber(), description: 'Confidence for the recall bound (default 0.95)' });
  check = Option.Boolean('--check', false, { description: 'Exit with 3 unless the evidence shows the target recall' });
  format = Option.String('--format', 'text', { validator: t.isEnum(['text', 'json', 'markdown'] as const), description: 'text (default), json, or markdown' });
  cwd = Option.String('--cwd', { description: 'Where relative --input paths start (defaults to the current directory)' });

  async execute(): Promise<number> {
    try {
      const inputs = this.input ?? [];
      if (inputs.length === 0) throw new Error('shadow history needs --input <file|dir>: `depwave shadow --format json` outputs');
      const { records, skipped } = loadShadowRecords(inputs, this.cwd ?? process.cwd());
      if (records.length === 0) {
        throw new Error(`no shadow results found in ${inputs.join(', ')}${skipped.length > 0 ? ` (skipped ${skipped.length} other JSON ${skipped.length === 1 ? 'file' : 'files'})` : ''}`);
      }
      const history = aggregateShadow(records, { target: this.target ?? 0.999, confidence: this.confidence ?? 0.95 });
      const output = {
        text: () => renderShadowHistoryText(history) + (skipped.length > 0 ? `  (skipped ${skipped.length === 1 ? '1 JSON file that isn\'t a shadow result' : `${skipped.length} JSON files that aren't shadow results`})\n` : ''),
        markdown: () => renderShadowHistoryMarkdown(history),
        json: () => `${JSON.stringify({ history, sources: records.map((r) => r.source), skipped }, null, 2)}\n`,
      };
      this.context.stdout.write(output[this.format]());
      return this.check && history.verdict !== 'ready' ? EXIT_MISSED : 0;
    } catch (error) {
      this.context.stderr.write(`depwave: ${error instanceof Error ? error.message : String(error)}\n`);
      return EXIT_FAILURE;
    }
  }
}
