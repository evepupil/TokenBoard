// The TypeScript collector is retired (issue #59): v0.5.1 announced it, and
// v0.6.0 turns every entry point that would run or install the git-mode client
// into a hard error carrying the migration steps. The message lives here so
// setup, sync and the installer cannot drift apart.
//
// The recovery is spelled out rather than pointed at: the three steps below
// are exactly the ones no automatic path performs for the operator. The
// upgrade command flips the machine-wide client, nothing rewrites a perSource
// map, and a fork or mirror has to name its own release feed.

const toBinaryCommand =
  'node skills/tokenboard/scripts/upgrade.mjs --to-binary (from the checkout root), or node scripts/upgrade.mjs --to-binary (from the skill directory)'

export function tsCollectorRetiredError({ surface, detail }) {
  return new Error(
    `The TypeScript collector (git-mode client) was retired in v0.6.0 (issue #59), so ${surface} refuses to continue: ${detail}. ` +
      `To migrate: 1) ${toBinaryCommand} installs the released Go client and flips clientType; ` +
      '2) remove any perSource ts/git entries — no upgrade rewrites that map (status.mjs prints the profile-scoped cleanup); ' +
      '3) fork or mirror installs pass --release-repo/--release-base-url (and --release-tag to pin) so the binary comes from your release feed — when re-running setup or install-collector on a machine that still records a pinned source, add --client binary so the recorded pin does not resolve to the checkout again. ' +
      'The frozen rollback tree is the upstream branch ts-collector-final (v0.5.0).'
  )
}

// describeGitClientSource explains why the active install resolved to the git
// client. Callers pass the config (or server profile) their own resolver
// consulted; the order mirrors the resolvers' precedence closely enough that
// the first matching sentence is the actionable one. `pinned` is the setup
// resolver's checkout-source fact (a non-default repoUrl or a pinned ref),
// which setup weighs before the perSource map; sync never resolves git from
// it, so other callers leave it false.
export function describeGitClientSource({ flags = {}, env = process.env, config = {}, source, pinned = false } = {}) {
  if (flags.client === 'git') return 'the --client git flag'
  if (env.TOKENBOARD_CLIENT === 'git') return 'TOKENBOARD_CLIENT=git'
  if (config.clientType === 'git') return 'the recorded clientType: "git"'
  if (pinned) return 'a pinned checkout source (repoUrl/repoRef) — a fork or mirror needs a release feed'
  const perSource = config.perSource && typeof config.perSource === 'object' ? config.perSource : {}
  const onTs = (value) => value === 'ts' || value === 'git'
  const candidates =
    source && onTs(perSource[source]) ? [source] : Object.keys(perSource).filter((name) => onTs(perSource[name]))
  if (candidates.length > 0) return `the perSource entries still on ts/git (${candidates.join(', ')})`
  return 'a legacy checkout install with no recorded clientType'
}
