// Generates the cross-language golden for the dynamic ccusage pricing overrides.
//
// The override builder now lives in a standalone copy (./lib/ccusage-pricing-overrides.mts)
// taken from the TypeScript collector when that package began its retirement
// (issue #59 stage 2). The copy imports nothing from packages/collector, which is
// deleted with v0.7.0; the accepted trade-off is that it no longer tracks the
// collector's live implementation — the golden diff below is its only guard.
// It produces both halves of the fixture: the raw `/api/v1/model-pricing`
// response the catalogue is parsed from, and the overrides it must yield. The
// Go client parses the same response and must reproduce the same map
// (clients/go/internal/pricing).
//
// Regenerate after any intentional change to catalogue parsing, the canonical
// row an id is priced from, or the case-variant aliases:
//
//   node_modules/.bin/tsx scripts/clients-go-gen-pricing-goldens.mts \
//     > clients/go/internal/pricing/goldens/ccusage-overrides.json
//
// Never hand-edit the output: the whole point is that the builder defines the
// expected values.
import { readFileSync } from 'node:fs'

import {
  createCcusagePricingOverrides,
  type ModelsDevCatalogRules,
  validateModelPricingResponse
} from './lib/ccusage-pricing-overrides.mts'

type Row = Record<string, unknown>

const row = (provider: string, modelId: string, input: number, output: number, extra: Row = {}): Row => ({
  provider,
  modelId,
  inputCostPerMillion: input,
  outputCostPerMillion: output,
  cacheReadCostPerMillion: null,
  cacheWriteCostPerMillion: null,
  contextWindow: 200_000,
  maxInputTokens: null,
  pricing: {},
  ...extra
})

const tiers = (...values: Array<[number, number, number, number?, number?]>) => ({
  tiers: values.map(([size, input, output, cacheRead, cacheWrite]) => ({
    tier: { type: 'context', size },
    input,
    output,
    ...(cacheRead === undefined ? {} : { cache_read: cacheRead }),
    ...(cacheWrite === undefined ? {} : { cache_write: cacheWrite })
  }))
})

// Every group below is a shape the override builder has to get right. They are
// deliberately small: the fixture is a contract, not a catalogue dump.
const models: Row[] = [
  // 1. Two spellings of one id, disagreeing only on a $0 placeholder. The
  //    priced row wins, the alias has to reach the other spelling, and the id
  //    is a tier variant of an authored model, so it is exact-only.
  row('zai', 'glm-5.3-flash', 0.15, 0.5, { cacheReadCostPerMillion: 0.03 }),
  row('amd', 'GLM-5.3-Flash', 0, 0),

  // 2. Disagreeing rows for one id: the authoring provider's row prices it, so
  //    the bare id has an exact key of its own and the variant key
  //    `xiaomi/mimo-v2.6-flash-uncensored` cannot answer for it.
  row('xiaomi', 'mimo-v2.6-flash', 0.14, 0.28),
  row('reseller-a', 'mimo-v2.6-flash', 0.12, 0.25),
  row('reseller-b', 'MiMo-V2.6-Flash', 0.2, 0.4),
  row('xiaomi', 'xiaomi/mimo-v2.6-flash-uncensored', 0.5, 1.5),

  // 3. Official vendor publishes a $0 placeholder next to a real reseller price.
  row('nvidia', 'step-5-preview', 0, 0),
  row('stepfun-ai', 'step-5-preview', 1, 2.7),

  // 4. Agreeing group where the official vendor row still represents it.
  row('reseller', 'gpt-6', 1, 2),
  row('openai', 'gpt-6', 1, 2),

  // 5. A single 200k tier is expressible: the above-200k fields must appear.
  row('anthropic', 'claude-opus-4-6', 15, 75, {
    contextWindow: 200_000,
    cacheReadCostPerMillion: 1.5,
    cacheWriteCostPerMillion: 18.75,
    pricing: tiers([200_000, 15, 75, 1.5, 18.75])
  }),

  // 6. Changing prices across later tiers cannot be expressed by one 200k
  //    threshold: the merged override must drop the above-200k fields.
  row('openai', 'gpt-5.5-sol', 1.25, 10, {
    contextWindow: 400_000,
    pricing: tiers([200_000, 1.25, 10], [272_000, 2.5, 15])
  }),

  // 7. Cache prices absent: no cache keys at all.
  row('deepseek', 'deepseek-flash', 0.15, 0.6, { contextWindow: 1_000_000 }),

  // 8. Fast multiplier carried through.
  row('xai', 'grok-4.5', 2, 6, {
    contextWindow: 500_000,
    pricing: { ...tiers([200_000, 2, 6, 0.3]), fastMultiplier: 2 }
  }),

  // 9. Every row free: no row carries a price, so the group is emitted as a $0
  //    key. Upstream would drop the id, but here the key is also what keeps a
  //    priced variant key from answering for it.
  row('local', 'free-model', 0, 0),
  row('local-2', 'free-model', 0, 0),

  // 10. Non-ASCII id, reached through a provider prefix.
  row('local', 'módel/中文-模型', 0.3, 0.9),

  // 11. Two authoring vendors disagree, listed in the opposite of provider
  //     order. The trust ranking must pick the alphabetically first provider, so
  //     the catalogue's row order cannot decide what every collector bills.
  row('zhipuai', 'glm-9-flash', 0.12, 0.42),
  row('zai', 'glm-9-flash', 0.15, 0.5),
  row('vendor', 'vendor/glm-9-flash-uncensored', 5, 10),

  // 12. Rows agreeing on price but disagreeing on context window. The selection
  //     keeps one row and its window becomes maxInputTokens, so the pick has
  //     to be the alphabetically first provider rather than whichever row the
  //     catalogue listed first.
  row('zeta', 'order-model', 1, 2, { contextWindow: 128_000 }),
  row('alpha', 'order-model', 1, 2, { contextWindow: 400_000 }),

  // 13. A base id carried by rows that disagree, plus a *stacked* variant
  //     suffix. The trust ranking picks the authoring row for the base, so the
  //     variant key is not what prices it — nothing has to fold the suffix.
  //     Nothing in the live catalogue is shaped this way, which is exactly why
  //     the golden has to carry it: a fixture built only from real rows cannot
  //     catch a divergence the real rows never produce.
  row('xiaomi', 'stacked-base', 0.4, 1.1),
  row('vendor-y', 'stacked-base', 0.9, 2.2),
  row('vendor', 'vendor/stacked-base-abliterated-uncensored', 3, 7),

  // 14. The legacy `context_over_200k` shape: no tiers array, so the rate
  //     reader has to parse the single fallback tier. The tier is at the
  //     200k threshold and alone, so the override keeps its above-200k keys
  //     (the strip applies only to unrepresentable models). Without a row
  //     shaped this way the legacy reader never runs and a regression in it
  //     could not move the golden.
  row('legacy', 'legacy-tier-model', 0.2, 0.6, {
    pricing: { context_over_200k: { input: 0.4, output: 1.2 } }
  }),

  // 15. An unversioned id: priced exactly, and reported exact-only so a router
  //     tier that merely contains the name is not billed from it.
  row('morph', 'auto', 0.85, 1.55),

  // 16-20. The comparator's rungs, one group each. Every pair agrees on the
  //       rungs above the one under test, and the row that should win is listed
  //       second and sorts later by provider, so the alphabetical tie-break
  //       picks the other one: drop or reorder a rung and a group flips.

  // 16. A long-context tier outranks a provider that sorts first.
  row('aaa-reseller', 'tier-rung-model-2', 1, 2),
  row('zzz-reseller', 'tier-rung-model-2', 3, 4, { pricing: tiers([200_000, 5, 6]) }),

  // 17. An explicit cache read outranks its absence.
  row('aaa-reseller', 'read-rung-model-2', 1, 2),
  row('zzz-reseller', 'read-rung-model-2', 3, 4, { cacheReadCostPerMillion: 0.3 }),

  // 18. Cache read is asked before cache write: a row with only a read beats a
  //     row with only a write, and a row with both beats a read-only row.
  row('aaa-reseller', 'read-before-write-model-2', 1, 2, { cacheWriteCostPerMillion: 0.5 }),
  row('zzz-reseller', 'read-before-write-model-2', 3, 4, { cacheReadCostPerMillion: 0.4 }),
  row('aaa-reseller', 'write-rung-model-2', 1, 2, { cacheReadCostPerMillion: 0.1 }),
  row('zzz-reseller', 'write-rung-model-2', 3, 4, {
    cacheReadCostPerMillion: 0.4,
    cacheWriteCostPerMillion: 0.5
  }),

  // 19. A published context window outranks none.
  row('aaa-reseller', 'window-rung-model-2', 1, 2, { contextWindow: 0 }),
  row('zzz-reseller', 'window-rung-model-2', 3, 4, { contextWindow: 128_000 }),

  // 20. Trust outranks every bonus: the platform row wins without any, and the
  //     owner row wins over a platform that carries a tier.
  row('aaa-reseller', 'trust-rung-model-2', 1, 2, {
    cacheReadCostPerMillion: 0.1,
    cacheWriteCostPerMillion: 0.2,
    contextWindow: 128_000,
    pricing: tiers([200_000, 2, 3])
  }),
  row('azure', 'trust-rung-model-2', 3, 4),
  row('azure', 'owner-rung-model-2', 1, 2, { pricing: tiers([200_000, 2, 3]) }),
  row('openai', 'owner-rung-model-2', 3, 4),

  // 21. Two spellings of one id from one provider: every rung above the model
  //     id ties, so the lexically smaller id prices the group. The alias
  //     mechanism copies the winner's price to the other spelling, so both
  //     keys show it - which is what makes the tie-break observable here.
  row('reseller', 'spell-model.2', 1, 2),
  row('reseller', 'spell-model-2', 3, 4)
]

const response = { models, nextCursor: null }
const { models: parsed } = validateModelPricingResponse(response)
// The fallback config plays the static bundled layer. It carries above-200k keys
// for two models so the merge's strip is exercised in both directions: the
// unrepresentable model must lose them, the representable one must keep them.
const fallback = {
  defaults: {
    pricingOverrides: {
      'gpt-5.5-sol': {
        inputCostPerTokenAbove200kTokens: 9e-6,
        outputCostPerTokenAbove200kTokens: 9e-5
      },
      'deepseek-flash': {
        inputCostPerTokenAbove200kTokens: 3e-7,
        outputCostPerTokenAbove200kTokens: 1.2e-6
      }
    }
  }
}
// The trust ranking reads the same artifact the Go client embeds with its
// frozen corpus, so both sides classify an id exact-only from one list. The
// golden carries the lists it was built with, and the Go test asserts the
// embedded artifact still equals them.
const rules = JSON.parse(
  readFileSync(
    new URL('../clients/go/internal/nativepricing/data/models-dev-catalog-rules.json', import.meta.url),
    'utf8'
  )
) as ModelsDevCatalogRules
const { overrides, exactOnlyModelIds } = createCcusagePricingOverrides(parsed, fallback, rules)

// Sort every object's keys by code point so the committed file is byte-stable
// regardless of merge order or the machine's locale/ICU data.
const sortedJson = (value: unknown) =>
  JSON.stringify(
    value,
    (_key, entry: unknown) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry
      const pairs = Object.entries(entry as Record<string, unknown>).sort(([left], [right]) =>
        left < right ? -1 : left > right ? 1 : 0
      )
      return Object.fromEntries(pairs)
    },
    2
  )

process.stdout.write(
  `${sortedJson({
    catalogue: response,
    fallback,
    rules: {
      owners: [...rules.owners].sort(),
      platforms: [...rules.platforms].sort(),
      authoredModelIds: [...rules.authoredModelIds].sort()
    },
    overrides,
    exactOnly: exactOnlyModelIds
  })}\n`
)
