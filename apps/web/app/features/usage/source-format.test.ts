import { describe, expect, test } from 'vitest'
import { costUnavailableSources } from '@tokenboard/usage-core'
import {
  costUnavailableSourceNames,
  formatCostIncompleteNotice,
  formatCostUnavailableNotice,
  formatCostUnavailableSourceName,
  formatCostWithAvailability,
  formatModelCostWithAvailability,
  formatSource,
  formatSourceCostNote,
  formatUnavailableCostLabel,
  hasUnavailableCostSource,
  unpricedCostNotice
} from './source-format'

describe('source-format', () => {
  test('formats all Antigravity sources', () => {
    expect(formatSource('antigravity-cli')).toBe('Antigravity CLI (agy)')
    expect(formatSource('antigravity')).toBe('Antigravity')
    expect(formatSource('antigravity-ide')).toBe('Antigravity IDE')
  })

  test('marks all Antigravity sources as cost unavailable', () => {
    const sourceSplit = [{ source: 'codex' }, { source: 'antigravity-ide' }]

    expect(hasUnavailableCostSource(sourceSplit)).toBe(true)
    expect(formatCostWithAvailability(0.42, sourceSplit)).toBe('$0.42 (Antigravity IDE 费用不可用)')
    expect(formatSourceCostNote('antigravity')).toBe('Antigravity 费用不可用')
    expect(formatSourceCostNote('antigravity-cli')).toBe('Antigravity CLI 费用不可用')
    expect(formatCostWithAvailability(0.42, [{ source: 'antigravity-cli' }, { source: 'antigravity-ide' }])).toBe(
      '$0.42 (Antigravity 费用不可用)'
    )
  })

  test('formats the new sources', () => {
    expect(formatSource('opencode')).toBe('OpenCode')
    expect(formatSource('pi')).toBe('Pi')
    expect(formatSource('grok-build')).toBe('Grok Build')
    expect(formatSource('deepseek-harness')).toBe('DeepSeek Harness')
    expect(formatSource('unknown-tool')).toBe('unknown-tool')
  })

  // ccusage subcommand names are upstream brand spellings; the display label may differ
  // (e.g. amp's official name), but the raw source string is the safe fallback.
  test('formats the ccusage tool sources', () => {
    expect(formatSource('amp')).toBe('Amp')
    expect(formatSource('droid')).toBe('Droid')
    expect(formatSource('codebuff')).toBe('Codebuff')
    expect(formatSource('hermes')).toBe('Hermes')
    expect(formatSource('goose')).toBe('Goose')
    expect(formatSource('kilo')).toBe('Kilo')
    expect(formatSource('copilot')).toBe('GitHub Copilot CLI')
    expect(formatSource('gemini-cli')).toBe('Gemini CLI')
    expect(formatSource('kimi')).toBe('Kimi')
    expect(formatSource('qwen')).toBe('Qwen Code')
    expect(formatSource('openclaw')).toBe('OpenClaw')
    expect(formatSource('zcode')).toBe('ZCode')
  })

  test('does not mark cost-reporting sources as cost-unavailable', () => {
    // The twelve ccusage tool sources self-report cost, and DeepSeek Harness does too, so none of
    // them may take the `费用不可用` treatment that the Antigravity family and Grok Build get.
    for (const source of [
      'amp',
      'droid',
      'codebuff',
      'hermes',
      'goose',
      'kilo',
      'copilot',
      'gemini-cli',
      'kimi',
      'qwen',
      'openclaw',
      'zcode',
      'deepseek-harness'
    ]) {
      expect(formatSourceCostNote(source)).toBe('')
      expect(hasUnavailableCostSource([{ source }])).toBe(false)
    }

    // The loop pins set membership through the per-source note and the predicate. The aggregate
    // notices have their own collective wording on top of that set, and nothing reached them for
    // deepseek-harness: a change that swept the source into `unavailableCostSources` alone left the
    // whole file green.
    expect(formatCostUnavailableNotice([{ source: 'deepseek-harness' }])).toBe('')
    expect(formatUnavailableCostLabel([{ source: 'deepseek-harness' }])).toBe('')
    // Asked with the marker set, the join must carry the lower-bound notice alone: the second half
    // is implied by the exact match, and states why the join came out the way it did — this source
    // contributes no source-level notice, only the model-level one.
    expect(formatCostIncompleteNotice([{ source: 'deepseek-harness' }], true)).toBe(unpricedCostNotice)
    expect(formatCostIncompleteNotice([{ source: 'deepseek-harness' }], true)).not.toContain('费用不可用')
  })

  test('treats Grok Build cost as unavailable', () => {
    expect(hasUnavailableCostSource([{ source: 'grok-build' }])).toBe(true)
    expect(hasUnavailableCostSource([{ source: 'opencode' }, { source: 'pi' }])).toBe(false)

    expect(formatCostWithAvailability(0.42, [{ source: 'grok-build' }])).toBe('$0.42 (Grok Build 费用不可用)')
  })

  // An install on an older client uploads DeepSeek Harness rows that carry no `unpriced` mark and a
  // zero cost; the row must read as a plain figure, not as an unavailable-cost source.
  test('renders an unmarked deepseek-harness row as a plain figure', () => {
    expect(formatModelCostWithAvailability(0, [], [{ source: 'deepseek-harness' }], false)).toBe('$0.00')
    // Callers forward `item.sourceSplit`, and both report parsers pass an absent model split through
    // as `undefined` (`report-queries.ts:261`, `report-history-parser.ts:54`), so the absent shape
    // has to read exactly as the empty one.
    expect(formatModelCostWithAvailability(0, undefined, [{ source: 'deepseek-harness' }], false)).toBe('$0.00')
  })

  // On its own a deepseek-harness-only report cannot show which branch produced the figure: both
  // return `$0.00`. Pair the empty model split with a report that does hold a source lacking cost,
  // so the fallback is visible, and with a model split that answers for itself. Dropping the
  // emptiness check on `modelSourceSplit` now reddens the first case.
  test('falls back to the report split when the model row carries none', () => {
    const reportSplit = [{ source: 'deepseek-harness' }, { source: 'grok-build' }]

    expect(formatModelCostWithAvailability(0, [], reportSplit, false)).toBe('$0.00 (费用可用性未知)')
    expect(formatModelCostWithAvailability(0, [{ source: 'deepseek-harness' }], reportSplit, false)).toBe('$0.00')
  })

  // The same zero, once the row is marked `unpriced`, keeps its figure and gains the lower-bound
  // notice instead of replacing it.
  test('labels a marked deepseek-harness zero as a lower bound', () => {
    expect(formatModelCostWithAvailability(0, [], [{ source: 'deepseek-harness' }], true)).toContain(unpricedCostNotice)
  })

  test('stays generic when unavailable sources span different families', () => {
    const mixed = [{ source: 'antigravity-cli' }, { source: 'grok-build' }]

    expect(formatCostWithAvailability(0.42, mixed)).toBe('$0.42 (部分来源费用不可用)')
    expect(formatCostUnavailableNotice(mixed)).toBe('部分来源费用不可用')
    expect(formatCostUnavailableSourceName(mixed)).toBe('无费用来源')
  })

  test('keeps Antigravity wording when it is the only unavailable family', () => {
    const antigravityOnly = [{ source: 'codex' }, { source: 'antigravity-ide' }]

    expect(formatCostUnavailableNotice(antigravityOnly)).toBe('Antigravity 费用不可用')
    expect(formatCostUnavailableSourceName(antigravityOnly)).toBe('Antigravity')
    expect(formatCostUnavailableNotice([{ source: 'codex' }])).toBe('')
    expect(formatCostUnavailableSourceName([{ source: 'codex' }])).toBe('')
  })

  test('names a single non-Antigravity unavailable source', () => {
    expect(formatCostUnavailableNotice([{ source: 'grok-build' }])).toBe('Grok Build 费用不可用')
    expect(formatCostUnavailableSourceName([{ source: 'grok-build' }])).toBe('Grok Build')
  })

  test('lists every cost-unavailable source family once', () => {
    expect(costUnavailableSourceNames()).toEqual(['Antigravity', 'Grok Build'])
  })

  test('derives unavailable-cost detection from the shared source contract', () => {
    expect(costUnavailableSources.every((source) => hasUnavailableCostSource([{ source }]))).toBe(true)
  })

  test('does not treat inherited object keys as unavailable-cost sources', () => {
    expect(hasUnavailableCostSource([{ source: 'toString' }])).toBe(false)
    expect(formatCostWithAvailability(0.42, [{ source: 'toString' }])).toBe('$0.42')
    expect(formatSourceCostNote('toString')).toBe('')
  })

  // `formatSource` reads a string out of a plain object, so a source named after an inherited
  // member would otherwise render that member's name. The stored-source path is guarded by the
  // ingest enum, but the lookup should not depend on that guard being present.
  test('falls back to the raw source for keys the label table does not own', () => {
    expect(formatSource('claude-code')).toBe('Claude Code')
    for (const key of ['constructor', '__proto__', 'toString', 'valueOf', 'hasOwnProperty']) {
      expect(formatSource(key)).toBe(key)
    }
    // The fallback is the raw string, not the member's own value.
    expect(formatSource('constructor')).not.toContain('native code')
  })
})
