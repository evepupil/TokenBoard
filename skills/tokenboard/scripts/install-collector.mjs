#!/usr/bin/env node
import { existsSync } from 'node:fs'
import { isMainModule } from './is-main.mjs'
import { printHelpIfRequested } from './cli-help.mjs'
import { join } from 'node:path'
import { configDir, mergeConfig, parseArgs, perSourceConsensusClient, readClientType, readConfig } from './config.mjs'
import { defaultReleaseRepo, installClientBinary, resolveReleaseFeedForInstall } from './client-binary.mjs'
import { resolveReleaseTag } from './release-feed.mjs'
import { redactUrlCredentials } from './redact-credentials.mjs'
import { warnUnsupportedNodeVersion } from './node-version.mjs'
import { errorMessage } from './error-message.mjs'
import { hasPinnedSource } from './setup-options.mjs'
import { describeGitClientSource, tsCollectorRetiredError } from './ts-retirement.mjs'

const defaultRepoUrl = 'https://github.com/evepupil/TokenBoard.git'

export function buildBinaryInstallConfig({ repo, baseUrl, explicitRepo = false, explicitBase = false, updatedAt }) {
  // Every later `self-update` resolves the feed on its own, so the recorded
  // feed has to outlive this install — the same rule `migrateToBinaryClient`
  // follows. The tag is deliberately not recorded: it pins one install, and
  // persisting it would freeze the client on that version.
  //
  // `null` is the tombstone for "back to the default": the merge keeps it, and
  // every reader treats a falsy feed as absent. An explicit default must clear
  // the previous override, or it would win again on the next self-update.
  return {
    clientType: 'binary',
    updatedAt,
    ...(explicitRepo
      ? { releaseRepo: repo && repo !== defaultReleaseRepo ? repo : null }
      : repo && repo !== defaultReleaseRepo
        ? { releaseRepo: repo }
        : {}),
    ...(explicitBase ? { releaseBaseUrl: baseUrl || null } : baseUrl ? { releaseBaseUrl: baseUrl } : {})
  }
}

// resolveInstallClientType decides which client this run installs. It is
// readClientType plus one GA guard: a bare re-run must not flip an install
// whose source was chosen explicitly. This path has none of the guards the
// automatic migration applies, so the guard covers the same ground:
// - a staged `perSource` map predates the switch and never chose the binary;
//   installing by default would flip the machine's client out from under the
//   map (its `all` runs require the map to agree with clientType). The guard
//   follows the map's consensus: a uniform checkout map keeps the install on
//   git, a uniform binary map stays on the binary default, and a mixed map —
//   which cannot run `all` under either client — gives no signal;
// - a recorded fork mirror (repoUrl) or pinned ref (repoRef) is the same kind
//   of explicit source choice, and the default feed's binary would silently
//   drop it.
// Explicit flags, the environment and a recorded clientType all outrank the
// heuristic as before.
export function resolveInstallClientType({ flags = {}, env = process.env, saved = {} } = {}) {
  const clientType = readClientType({ flags, env, config: saved })
  const pinnedSource =
    hasPinnedSource({ repoUrl: flags['repo-url'], repoRef: flags['repo-ref'] }, defaultRepoUrl) ||
    hasPinnedSource({ repoUrl: env.TOKENBOARD_REPO_URL, repoRef: env.TOKENBOARD_REPO_REF }, defaultRepoUrl) ||
    hasPinnedSource(saved, defaultRepoUrl)
  if (
    clientType === 'binary' &&
    !flags.client &&
    !env.TOKENBOARD_CLIENT &&
    !saved.clientType &&
    (pinnedSource || perSourceConsensusClient(saved) === 'git')
  ) {
    return 'git'
  }
  return clientType
}

function runCli() {
  if (
    printHelpIfRequested(
      process.argv.slice(2),
      'Usage: install-collector.mjs --client binary [--release-repo OWNER/REPO] [--release-tag TAG] [--release-base-url URL]'
    )
  ) {
    return
  }
  // The binary install needs no Node runtime; the floor is advisory, matching
  // setup and sync. The Go client this drops in is what later syncs run, and
  // it does not involve Node.
  warnUnsupportedNodeVersion(process.versions.node)
  const flags = parseArgs(process.argv.slice(2))
  let saved = {}
  let clientType
  try {
    // The saved config is consulted so a bare re-run on a binary install does
    // not silently resolve back to the retired git client (a recorded mirror,
    // pinned ref or checkout-staged perSource map) and so the feed it records
    // survives the re-run.
    if (existsSync(join(configDir(), 'config.json'))) {
      saved = readConfig()
    }
    clientType = resolveInstallClientType({ flags, env: process.env, saved })
    if (clientType !== 'binary') {
      // The git client is retired (issue #59): refuse before cloning anything,
      // with the migration steps, rather than installing a client that sync
      // will then refuse to run. A fork mirror or pinned ref is a pinned
      // source choice to this resolver, so it is named as such.
      const pinnedSource =
        hasPinnedSource({ repoUrl: flags['repo-url'], repoRef: flags['repo-ref'] }, defaultRepoUrl) ||
        hasPinnedSource(
          { repoUrl: process.env.TOKENBOARD_REPO_URL, repoRef: process.env.TOKENBOARD_REPO_REF },
          defaultRepoUrl
        ) ||
        hasPinnedSource(saved, defaultRepoUrl)
      throw tsCollectorRetiredError({
        surface: 'install-collector',
        detail: describeGitClientSource({ flags, env: process.env, config: saved, pinned: pinnedSource })
      })
    }
  } catch (error) {
    console.error(errorMessage(error))
    process.exit(1)
  }

  // The installer is binary-only since issue #59 stage 3c: everything above
  // the refusal resolves to 'binary' or stops, so there is no other path.
  // A binary install has no checkout to clone or pull: the release tarball
  // carries everything the client needs. The config directory is the binary's
  // home, so this is the only install step. A non-default feed recorded at
  // install time is reused unless the caller asked for a feed explicitly —
  // passing the default repository explicitly means "switch back to the
  // default", which must clear the stored override rather than keep it.
  // Both resolvers throw on the bare-flag spellings (`--release-tag` with no
  // value parses as `true`). The CLI's contract is a one-line error, so a
  // usage error here is caught and printed like the other input checks.
  let feed
  let tag
  try {
    feed = resolveReleaseFeedForInstall({ flags, env: process.env, saved })
    tag = resolveReleaseTag({ flags, env: process.env })
  } catch (error) {
    console.error(redactUrlCredentials(errorMessage(error)))
    process.exit(1)
  }
  installClientBinary({
    repo: feed.repo,
    tag,
    baseUrl: feed.baseUrl,
    configDir: configDir(),
    // The installer's notices (including "a ccusage from an earlier release
    // is left in place") go out through this channel. Without it the default
    // is a no-op and the message would never reach the operator.
    log: (line) => console.log(line)
  })
    .then((installed) => {
      mergeConfig(
        buildBinaryInstallConfig({
          repo: feed.repo,
          baseUrl: feed.baseUrl,
          explicitRepo: feed.explicitRepo,
          explicitBase: feed.explicitBase,
          updatedAt: new Date().toISOString()
        })
      )
      console.log(`TokenBoard client ${installed.version} ready at ${installed.path}`)
    })
    .catch((error) => {
      // The release base URL and repo can carry `user:token@host` userinfo
      // (a private mirror), and this sink is the terminal or a CI log.
      console.error(redactUrlCredentials(errorMessage(error)))
      process.exit(1)
    })
}

if (isMainModule(import.meta.url)) {
  runCli()
}
