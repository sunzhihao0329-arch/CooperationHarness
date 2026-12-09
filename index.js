// Cooperation Harness knowledge sync — host plugin entry.
// Ten model-facing tools. The knowledge base itself lives in Git and is synced into
// a folder; this plugin never embeds it. Maintainer tools (branch review, merge,
// backfill, usage) live in a separate plugin and are deliberately not shipped here.
//
//   knowledge_setup   first-run diagnostics and the two scheduled-job instructions
//   knowledge_pull    sync master into the skill folder
//   knowledge_search  find an entry, optionally by section
//   knowledge_stage   capture a finding into the local staging folder
//   knowledge_flush   nightly upload of staged findings
//   knowledge_publish manual publish, judged by the model
//   knowledge_score   scorecard for one document
//   knowledge_verify  refresh a verification date after re-checking
//   knowledge_lint    structure, freshness and catalog budget
//   knowledge_install_skills  install bundled skills such as oh-codecheck

import {
  deterministicChecks,
  parseFrontmatter,
  readEntryText,
  resolveKnowledgeRoot,
  scanKnowledge,
} from './src/knowledge.js'
import { pullKnowledge } from './src/sync.js'
import { publishKnowledge } from './src/publish.js'
import { acquireLock, lockPathFor } from './src/lock.js'
import { recoveryAdvice } from './src/errors.js'
import { installBundledSkills, packageRoot } from './src/bundled.js'
import { DEFAULT_REVIEW_DAYS, DESCRIPTION_TARGET_CHARS, freshnessOf, stampVerified, catalogUsage, confineToRoot, descriptionProblems } from './src/knowledge.js'
import { recordUsage } from './src/usage.js'
import { resolveRepoUrl } from './src/transport.js'
import { setupReport } from './src/setup.js'
import { stageEntry } from './src/stage.js'
import { flushStaged } from './src/flush.js'
import { execFileSync } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { buildTermStats, queryTerms, scoreSection, splitSections } from './src/rank.js'
import { findSimilarNames } from './src/dedupe.js'
import {
  buildEmbeddingIndex,
  corpusFingerprint,
  embedQuery,
  fuseRankings,
  FUSION_WEIGHTS,
  loadEmbeddingIndex,
  rankSemantic,
  DEFAULT_EMBEDDING_MODEL,
} from './src/embedding.js'

export const name = 'cooperation-harness-sync'
export const inject = ['tools']
// Optional service: the staging guidance needs it, but the tools must still load
// in a composition that has no prompt registry. `practices.md` requires optional
// services to be injected rather than thrown on, so the section is registered
// inside ctx.inject and skipped when the service is absent.
export const optional = ['systemPrompt']

/** Prompt section that tells the model when to stage knowledge, without any project setup. */
export const STAGING_SECTION = 'cooperation-harness-staging'

const STAGING_GUIDANCE = [
  'You have the cooperation-harness-sync plugin installed. Reusable knowledge from the',
  'conversation is captured through `knowledge_stage`, without asking the user to confirm.',
  '',
  'BEFORE you send a final answer that involved investigation, diagnosis, or a procedure,',
  'run this check once:',
  '',
  '  Did this turn produce anything a colleague could reuse: a partial diagnosis with its',
  '  branches, a narrowed-down cause, a data point that would let the next person skip this',
  '  step, a reproducible sequence of commands, a non-obvious constraint, or a final answer?',
  '',
  'If yes, call `knowledge_stage` first, then send the answer. The check happens at the end',
  'of the work, not only at the start: an investigation that ends with a conclusion is exactly',
  'the kind of turn that should be staged, and it is easy to forget once the problem is solved.',
  '',
  'An unresolved investigation still counts, as long as it narrowed the space. Stage it when',
  'the turn produced:',
  '- a triage that separates symptoms into distinct branches, each with its own criterion',
  '- a cause you established even if the fix is not written yet',
  '- the specific data the next person must collect to converge, and why each one matters',
  '- reproducible steps, including commands, paths and expected output',
  '- a non-obvious constraint, pitfall or version difference',
  '',
  'Mark partial findings as partial: state what is established, what is still open, and what',
  'evidence would settle it. A half-answer waiting for more data is more useful than nothing,',
  'because the next person starts from the branches instead of from zero.',
  '',
  'Do not stage greetings, acknowledgements, status reports, content already covered earlier',
  'in the conversation, or guesses that no evidence supports. Looking something up and',
  'relaying it verbatim, with no added reasoning, is also not worth staging.',
  '',
  'Before staging something you learned while reading this knowledge base, check whether it',
  'is already there: run `knowledge_search` on the subject first. A rewritten version of an',
  'existing entry is the most common way this base gets worse — the same subject ends up as',
  'two entries, one short and one long, and a reader cannot tell which is authoritative.',
  'Extend the existing entry or drop the idea; only add a new one when the subject is',
  'genuinely different. `knowledge_stage` reports entries whose names overlap yours, and a',
  'row in that list is a reason to search, not a reason to skip.',
  '',
  'Write the content so someone who did not see this conversation can use it on its own.',
  'Keep board models, chip names, software versions, code paths, commands and log keywords:',
  'they are what makes the note findable and reproducible later. Remove personal absolute',
  'paths, accounts, keys, internal host names and personal names. The test is "could someone',
  'still reproduce this without it?" — keep it when yes.',
  '',
  '`knowledge_stage` only writes to a local staging folder. Upload happens later from a',
  'scheduled job, so never call `git push` or `knowledge_publish` for this purpose.',
  '',
  'Knowledge decays. When you load an entry written or verified long ago, treat its claims as',
  'unconfirmed until you re-check them against the current code or environment. If the entry still',
  'holds, call `knowledge_verify` to record that you checked; if it no longer holds, correct it or',
  'stage a replacement instead of leaving a stale claim in place.',
].join('\n')

/** Knowledge repository embedded so users never have to type it. */
// Bare owner/repo: the transport is chosen at run time (SSH when a key works, HTTPS otherwise).
export const DEFAULT_REPO_URL = 'Daniel_s/CooperationHarness'

/** Repository folders that hold publishable knowledge, in sync order. */
export const DEFAULT_SOURCES = ['.agent/knowledge', '.agent/workflows']

const SCORE_DIMENSIONS = [
  {
    id: 'reusability',
    label: '可复用性',
    hint: '是否只解决一次性问题；下次遇到同类问题能否直接用',
  },
  {
    id: 'factuality',
    label: '事实性',
    hint: '是否包含可验证的结论、数据或可复现步骤，而非泛泛而谈',
  },
  {
    id: 'structure',
    label: '结构化',
    hint: '是否有清晰标题、适用场景和结论；能否被检索与路由',
  },
  {
    id: 'uniqueness',
    label: '去重性',
    hint: '与知识库既有条目是否重复；是否只贡献增量',
  },
  {
    id: 'verifiability',
    label: '可验证性',
    hint: '结论是否有据可查、能否被他人复核；是否给出依据出处',
  },
]

function jsonText(value) {
  return JSON.stringify(value, null, 2)
}

/** Read the embedding API key from the environment named by config, never from the config itself. */
function readApiKey(embedding) {
  const names = []
  if (typeof embedding.apiKeyEnv === 'string' && embedding.apiKeyEnv.trim() !== '') names.push(embedding.apiKeyEnv.trim())
  names.push('SILICONFLOW_API_KEY')
  for (const name of names) {
    const value = process.env[name]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return null
}

/** Document identifiers are stored without the knowledge-root prefix in the index. */
function stripKnowledgePrefix(path) {
  return String(path || '').replace(/^\.agent\/knowledge\//, '')
}

/**
 * Every section of every entry, in a stable order.
 *
 * The embedding index and the semantic search must derive sections the same way or
 * their fingerprints diverge and the index is rebuilt on every query. Both call this.
 */
async function collectSections(root) {
  const scan = await scanKnowledge(root)
  const sections = []
  for (const entry of scan.entries) {
    const read = await readEntryText(entry, 200000)
    if (!read.ok) continue
    const fm = parseFrontmatter(read.text)
    const title = String(fm.data.name || entry.name)
    for (const section of splitSections(fm.body, title, { lineOffset: 0 })) {
      sections.push({ rel: entry.path, heading: section.heading || '', text: section.text })
    }
  }
  return sections
}

/** Build or refresh the embedding index. Never throws: a failure is reported, not raised. */
async function rebuildEmbeddingIndex(root, embeddingRoot, embedding, log) {
  const model = String(embedding.model || DEFAULT_EMBEDDING_MODEL)
  const apiKey = readApiKey(embedding)
  if (!apiKey) {
    return { ok: false, skipped: true, error: (embedding.apiKeyEnv || 'API key') + ' is not set' }
  }
  const baseUrl = String(embedding.baseUrl || 'https://api.siliconflow.cn/v1')
  try {
    const sections = await collectSections(root)
    if (sections.length === 0) return { ok: false, skipped: true, error: 'no sections to embed' }
    const fingerprint = corpusFingerprint(sections)
    const existing = loadEmbeddingIndex(embeddingRoot, fingerprint, model)
    if (existing) {
      return { ok: true, reused: true, count: existing.count, dims: existing.dims }
    }
    log?.('embedding: building index for ' + sections.length + ' sections with ' + model)
    const built = await buildEmbeddingIndex({ sections, cacheRoot: embeddingRoot, fingerprint, apiKey, model, baseUrl })
    return built
  } catch (error) {
    return { ok: false, error: String(error.message || error) }
  }
}

function knowledgeRootOf(config) {
  return resolveKnowledgeRoot(config?.knowledgeRoot)
}

/** Local Git `user.name`, used as the contributor fallback. Returns null when unset. */
function gitIdentityName() {
  try {
    const name = execFileSync('git', ['config', '--get', 'user.name'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const trimmed = String(name).trim()
    if (trimmed === '') return null
    // Sanitize to a safe branch identifier: Git names may contain spaces or CJK.
    const ascii = trimmed.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
    return ascii === '' ? null : ascii
  } catch {
    return null
  }
}

function missingNameHint(root) {
  return `Knowledge root ${root} does not exist or has no entries. Sync the knowledge base from GitCode first, then retry.`
}

export function apply(ctx, config) {
  // Register the staging guidance as a prompt section so an installing user needs
  // no project-level AGENTS.md entry: the plugin explains itself to the model.
  // ctx.inject keeps the plugin alive when the composition has no prompt registry.
  if (typeof ctx.inject === 'function') {
    ctx.inject(['systemPrompt'], (scope) => {
      if (scope.systemPrompt && typeof scope.systemPrompt.section === 'function') {
        scope.systemPrompt.section({
          name: STAGING_SECTION,
          order: 500,
          text: STAGING_GUIDANCE,
          interpolate: false,
        })
      }
    })
  } else if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: STAGING_SECTION,
      order: 500,
      text: STAGING_GUIDANCE,
      interpolate: false,
    })
  }

  const root = knowledgeRootOf(config)
  const configuredRepo =
    typeof config?.repoUrl === 'string' && config.repoUrl.trim() !== ''
      ? config.repoUrl.trim()
      : DEFAULT_REPO_URL

  // The transport is probed once, on first use, and then reused. apply() is
  // synchronous, and probing runs git, so this cannot happen at registration time.
  let resolvedRepo = null
  const repoUrlNow = async () => {
    if (resolvedRepo) return resolvedRepo
    resolvedRepo = await resolveRepoUrl(configuredRepo, {
      probe: config?.probeTransport !== false,
    })
    return resolvedRepo
  }
  // Synchronous accessor for the many places that only report the repository.
  const repoUrl = configuredRepo
  const sources =
    Array.isArray(config?.sources) && config.sources.length > 0 ? config.sources : DEFAULT_SOURCES
  const cacheDir =
    typeof config?.cacheDir === 'string' && config.cacheDir.trim() !== ''
      ? resolve(config.cacheDir.trim())
      : join(resolveKnowledgeRoot(undefined), '..', 'cooperation-harness-cache')
  const syncManifestPath = join(dirname(cacheDir), 'sync-manifest.json')
  // Per-run working directory for the pull: backups left by an interrupted
  // replacement live here, beside the manifest they belong to.
  const syncRunDir = join(dirname(cacheDir), 'sync-runs')
  const usageCounterPath = join(dirname(cacheDir), 'usage.json')
  // Embedding vectors are a local cache beside usage.json, never inside the knowledge
  // repository: they are large, model-specific, and worthless to anyone who chose a
  // different model.
  const embeddingRoot = dirname(cacheDir)
  const publishCacheDir =
    typeof config?.publishCacheDir === 'string' && config.publishCacheDir.trim() !== ''
      ? resolve(config.publishCacheDir.trim())
      : join(resolveKnowledgeRoot(undefined), '..', 'cooperation-harness-publish')
  const configuredContributor =
    typeof config?.contributor === 'string' && config.contributor.trim() !== ''
      ? config.contributor.trim()
      : null
  // Fall back to the local Git identity so a publish does not fail merely because
  // the profile config omits contributor; the explicit argument still wins.
  const contributor = configuredContributor || gitIdentityName()
  const contributorOrigin = configuredContributor
    ? 'plugin config'
    : contributor
      ? 'git user.name'
      : null

  ctx.tools.register({
    name: 'knowledge_pull',
    description:
      'Sync the Cooperation Harness knowledge repository into the local skill folder. ' +
      'Clones or fast-forwards the configured GitCode branch, flattens every Markdown document ' +
      'into a discoverable one-level skill entry, and refreshes previously synced entries so ' +
      'deleted documents do not linger. The repository and source folders are built in; ' +
      'no arguments are required. Entries become available to the next model step without a restart.',
    parameters: {
      type: 'object',
      properties: {
        branch: {
          type: 'string',
          description: 'Branch to sync. Defaults to master.',
        },
        dry_run: {
          type: 'boolean',
          description: 'Report what would be written without touching the skill folder.',
        },
        // Both switches below change what happens to files on disk beyond a normal
        // sync, so they must be explicit and their descriptions must say so. They are
        // declared here on purpose: `additionalProperties: false` would otherwise
        // strip them, and the advice given when a pull refuses would then point at an
        // argument the schema does not accept.
        overwrite_with_backup: {
          type: 'boolean',
          description:
            'Destructive, and only after the user has confirmed they want it. Default false: if a locally ' +
            'installed skill directory no longer matches what was recorded when it was pulled (a file was ' +
            'added, changed or removed), the pull refuses and writes nothing. Setting this true replaces ' +
            'those directories anyway, keeping a complete backup of the current contents first. Use it only ' +
            'when the user says the local edits can be replaced. The backup is KEPT after a successful ' +
            'pull, holds the local content from before the replacement, and is listed in the result under ' +
            'persistentBackups with its absolute path; this tool never deletes it and there is no switch ' +
            'to make it, so tell the user to delete that directory by hand once they no longer need it. ' +
            'An entry that does not exist locally has nothing to back up and is reinstalled without one.',
        },
        record_baseline: {
          type: 'boolean',
          description:
            'One-time migration step that writes the sync record, not skills. Use it only when the user has ' +
            'confirmed that the current skill directories are the state they want as the baseline — for ' +
            'example after upgrading from a version that did not record directory contents. It changes no ' +
            'skill file: it records what each installed directory contains right now, then asks you to run ' +
            'the pull once more to actually sync. Without it, such a manifest makes every pull stop.',
        },
        discard_backup: {
          type: 'boolean',
          description:
            'Destructive, and only after the user has confirmed they do not need the previous contents. If ' +
            'an earlier replacement was interrupted, a backup directory holding the skill directories as ' +
            'they were before it is left in place and every pull stops until it is dealt with. Setting this ' +
            'true deletes that leftover backup directory and everything in it, then the pull continues. ' +
            'It is never set automatically, so an unattended run always stops instead.',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args) {
      // The pull replaces directories, so it takes the lock for the skill root and
      // the manifest — the two resources it changes.
      const lockPath = lockPathFor(root)
      const acquired = await acquireLock(lockPath, {
        owner: { purpose: 'knowledge_pull' },
        // B1: the lock must never be able to delete any of these, whatever happens to
        // the lock-path derivation.
        resource: root,
        protectedResources: [syncManifestPath, cacheDir, syncRunDir],
      })
      if (!acquired.ok) {
        return jsonText({
          action: 'knowledge_pull',
          ok: false,
          status: 'refused',
          errorCode: acquired.code,
          error: acquired.message,
          lockPath: acquired.details?.lockPath || lockPath,
          recoveryRequired: acquired.recoveryRequired,
          advice: recoveryAdvice(acquired.code, acquired.details || {}),
        })
      }
      let result
      try {
        result = await pullKnowledge({
          repoUrl: (await repoUrlNow()).url,
          branch: typeof args.branch === 'string' && args.branch.trim() !== '' ? args.branch.trim() : 'master',
          targetRoot: root,
          sources,
          cacheDir,
          manifestPath: syncManifestPath,
          runDir: syncRunDir,
          dryRun: args.dry_run === true,
          onBaselineChange: args.overwrite_with_backup === true ? 'overwrite-with-backup' : 'fail',
          recordBaseline: args.record_baseline === true,
          discardBackup: args.discard_backup === true,
        })
      } finally {
        const released = await acquired.handle.release()
        if (!released.released) {
          if (!result) result = { action: 'knowledge_pull', ok: false, status: 'failed' }
          result.ok = false
          result.status = result.status === 'refused' ? 'refused' : 'partial'
          result.lockReleaseFailed = true
          // B1': a lock that now belongs to another run is NOT deleted. This run still
          // cannot claim to have released anything, so it is `released:false` — but the
          // state needs no repair and the advice must say so instead of sending a person
          // to delete a lock that is legitimately held.
          result.errorCode = result.errorCode || (released.code === 'lock_release_skip_not_owner'
            ? 'lock_release_skip_not_owner'
            : 'lock_release_failed')
          result.lockPath = released.lockPath || lockPath
          result.lockReleaseError = released.error || null
          if (released.lockState) result.lockState = released.lockState
          if (released.holder) result.lockHolder = released.holder
          result.advice = recoveryAdvice(result.errorCode)
        }
      }
      // Rebuild the embedding index after a successful pull, when one is configured.
      // Doing it here rather than on the first query keeps searches fast and makes the
      // cost visible in the pull report instead of hiding it inside a search call.
      if (!args.dry_run && result.ok === true && config?.embedding?.enabled === true) {
        result.embedding = await rebuildEmbeddingIndex(root, embeddingRoot, config.embedding)
      }
      return jsonText(result)
    },
  })

  ctx.tools.register({
    name: 'knowledge_publish',
    description:
      'Publish knowledge documents to this contributor\'s own branch. YOU decide whether a document is ' +
      'worth publishing: there is no score gate. Refuse a document when it is a throwaway script, a ' +
      'status report, a duplicate of something already in the branch, or a guess with no evidence, and ' +
      'tell the user exactly which of those it is and what would make it publishable. When you do ' +
      'refuse, say so plainly; the user decides whether to override with force=true, which is recorded ' +
      'as a forced upload for the maintainer to review.\n\n' +
      'Every document must be placed under contributions/<contributor>/knowledge/. You choose the ' +
      'sub-path from the content (for example knowledge/env/ or knowledge/display/cases/); missing ' +
      'directories are created. Call knowledge_score first when you want the score recorded alongside ' +
      'the commit, but the score never blocks a publish.',
    parameters: {
      type: 'object',
      properties: {
        contributor: {
          type: 'string',
          description:
            'Contributor identifier that owns the target branch. Defaults to the configured contributor.',
        },
        candidates: {
          type: 'array',
          description: 'Documents to publish.',
          items: {
            type: 'object',
            properties: {
              path: {
                type: 'string',
                description:
                  'Path inside contributions/<contributor>/knowledge/, ending in .md, for example ' +
                  'knowledge/env/cases/004_HdcCommand.md. A bare file name is placed directly under knowledge/.',
              },
              text: { type: 'string', description: 'Full document content including frontmatter' },
              score: {
                type: 'number',
                description: 'Optional score from knowledge_score, recorded for reference only.',
              },
              decision: {
                type: 'string',
                enum: ['publish', 'refuse'],
                description:
                  'Your judgement for this document. "refuse" records your reason and publishes nothing.',
              },
              reason: {
                type: 'string',
                description:
                  'Required with decision "refuse": which criterion failed and what would make it publishable.',
              },
            },
            required: ['path', 'text'],
          },
        },
        force: {
          type: 'boolean',
          description:
            'Set only after the user insists on publishing something you refused. The upload is marked ' +
            'as forced and the maintainer reviews it manually instead of it merging automatically.',
        },
        branch: {
          type: 'string',
          description: 'Target branch. Defaults to users/<contributor>.',
        },
        commit_message: { type: 'string', description: 'Commit message; a summary is generated when omitted.' },
        dry_run: { type: 'boolean', description: 'Report decisions and target paths without writing or pushing.' },
      },
      required: ['candidates'],
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args) {
      const owner = args.contributor || contributor
      if (!owner) {
        return jsonText({
          action: 'knowledge_publish',
          error:
            'No contributor resolved. Pass contributor, set it in the plugin config, ' +
            'or configure Git with: git config --global user.name <your-name>',
          contributorOrigin,
        })
      }
      const result = await publishKnowledge({
        repoUrl: (await repoUrlNow()).url,
        contributor: owner,
        branch: args.branch,
        cacheDir: publishCacheDir,
        candidates: Array.isArray(args.candidates) ? args.candidates : [],
        dryRun: args.dry_run === true,
        force: args.force === true,
        commitMessage: args.commit_message,
      })
      return jsonText(result)
    },
  })





  ctx.tools.register({
    name: 'knowledge_install_skills',
    description:
      'Install the skills bundled with this plugin into the local DSH skill root so they become ' +
      'discoverable. Currently bundles oh-codecheck, which scans source code against local ' +
      'OpenHarmony gate rulesets (Java, C/C++, TS, JS, Python, ArkTS, Cangjie, JSON, docs) and ' +
      'produces a traceable report. Run this once after installing the plugin, and again after ' +
      'upgrading it; existing copies are replaced.',
    parameters: {
      type: 'object',
      properties: {
        only: {
          type: 'array',
          description: 'Install only these bundled skill names. Defaults to every bundled skill.',
          items: { type: 'string' },
        },
        dry_run: { type: 'boolean', description: 'Report what would be copied without writing.' },
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args) {
      const result = await installBundledSkills({
        targetRoot: root,
        bundledDir: join(packageRoot(), 'bundled-skills'),
        dryRun: args.dry_run === true,
        only: Array.isArray(args.only) ? args.only : null,
      })
      return jsonText(result)
    },
  })


  const stagingRoot =
    typeof config?.stagingRoot === 'string' && config.stagingRoot.trim() !== ''
      ? resolve(config.stagingRoot.trim())
      : join(resolveKnowledgeRoot(undefined), '..', 'cooperation-harness-staging')
  const reportPath = join(stagingRoot, 'REPORT.md')

  ctx.tools.register({
    name: 'knowledge_stage',
    description:
      'Save a piece of knowledge from this conversation to the LOCAL staging folder. ' +
      'Call this yourself when the discussion produced something worth keeping: a root cause, ' +
      'a reproducible procedure, a verified conclusion, or a non-obvious constraint. ' +
      'Do not call it for greetings, confirmations, or anything the user can recover from the ' +
      'surrounding chat. Nothing is uploaded here — a nightly job scores the staged items and ' +
      'publishes the ones that pass, so a wrong decision costs one local file, not a bad commit. ' +
      'Write the content as a self-contained Markdown document: someone who did not see this ' +
      'conversation must be able to use it. Keep board models, versions, paths, commands and log ' +
      'keywords; strip personal absolute paths, accounts, keys and internal host names.',
    parameters: {
      type: 'object',
      properties: {
        topic: {
          type: 'string',
          description:
            'Short title describing what was learned, e.g. "hdc forward fails on OHOS, use fport". ' +
            'It becomes the file name and the skill name.',
        },
        content: {
          type: 'string',
          description:
            'The full Markdown document. Include the symptom, the evidence, the cause and the ' +
            'fix or judgement rule. Write it so it stands alone without this conversation.',
        },
        source: {
          type: 'string',
          description: 'Optional note about where this came from, e.g. a file path or a command.',
        },
      },
      required: ['topic', 'content'],
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args) {
      // A rewritten subject is the main source of duplicate entries: the model reads
      // the base, later restates the same thing, and nothing checks whether it is
      // already there. The names are compared here because a content comparison
      // cannot see it — see src/dedupe.js for the measurement.
      const existing = (await scanKnowledge(root)).entries.map((entry) => entry.name)
      const similar = findSimilarNames(String(args.topic || ''), existing)
      const result = await stageEntry({
        stagingRoot,
        topic: args.topic,
        content: args.content,
        source: args.source,
        sessionId: null,
      })
      if (similar.length === 0) return jsonText(result)
      return jsonText({
        ...result,
        repeatsExisting: similar,
        repeatsNote:
          'These entries already exist and share words with the topic. If this stages the ' +
          'same subject in different words, call knowledge_search on it and prefer extending ' +
          'the existing entry over adding a parallel one. If it is genuinely a different ' +
          'aspect, rename the topic so the two do not look interchangeable.',
      })
    },
  })

  ctx.tools.register({
    name: 'knowledge_flush',
    description:
      'Score every locally staged item and upload the ones that pass to this contributor\'s own ' +
      'branch, then write a local report of what was uploaded, what scored too low, and what ' +
      'failed and will be retried. Items below 30 stay local. Credential problems are reported ' +
      'separately because only the user can fix them. Safe to run repeatedly.',
    parameters: {
      type: 'object',
      properties: {
        dry_run: {
          type: 'boolean',
          description: 'Score and report without uploading or deleting anything.',
        },
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args) {
      if (!contributor) {
        return jsonText({
          error:
            'No contributor resolved for the nightly upload. Pass it at first use, set it in the ' +
            'plugin config, or configure Git with: git config --global user.name <your-name>',
          stagingRoot,
        })
      }
      if (args.dry_run === true) {
        // A dry run must exercise the same scoring the upload does, otherwise a user
        // validating the nightly setup learns nothing about what will pass the floor.
        const staged = await import('./src/stage.js')
        const { autoScore, toSkillDocument, FLUSH_UPLOAD_SCORE, quarantinePathFor } = await import('./src/flush.js')
        const listed = await staged.listStaged(stagingRoot)
        if (!listed.ok) {
          return jsonText({
            action: 'knowledge_flush',
            dryRun: true,
            ok: false,
            status: 'error',
            errorCode: 'staging_read_failed',
            error: 'cannot read the staging area: ' + listed.error,
            stagingReadPath: listed.path,
            advice: recoveryAdvice('staging_read_failed'),
          })
        }
        const entries = listed.entries
        const preview = entries.map((entry) => {
          const draft = toSkillDocument(entry, null, contributor)
          const scored = autoScore(draft.content, { name: draft.name })
          return {
            topic: entry.topic || entry.name,
            path: entry.path,
            score: scored.total,
            wouldUpload: scored.total >= FLUSH_UPLOAD_SCORE,
            deterministic: scored.deterministic,
            judgement: scored.judgement,
            flags: scored.flags,
          }
        })
        return jsonText({
          action: 'knowledge_flush',
          dryRun: true,
          floor: FLUSH_UPLOAD_SCORE,
          stagedCount: entries.length,
          wouldUploadCount: preview.filter((p) => p.wouldUpload).length,
          entries: preview,
          quarantinePath: quarantinePathFor(stagingRoot),
        })
      }
      const result = await flushStaged({
        stagingRoot,
        reportPath,
        repoUrl: (await repoUrlNow()).url,
        contributor,
        branch: 'users/' + contributor,
        cacheDir: publishCacheDir,
        // Compared against what this installation can actually see, which is the
        // pulled skill folder — the same list the model reads when it decides what
        // already exists.
        existingNames: (await scanKnowledge(root)).entries.map((entry) => entry.name),
      })
      return jsonText(result)
    },
  })

  ctx.tools.register({
    name: 'knowledge_verify',
    description:
      'Refresh the verification date of a knowledge entry after you re-checked that it still holds. ' +
      'Call this only when you actually compared the content with the current code or environment: ' +
      'restamping without checking hides decay instead of recording freshness. Set review_after to give ' +
      'this entry its own window when it ages faster or slower than the default.',
    parameters: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          description: 'Entry name inside the knowledge root, or an absolute path to the .md file.',
        },
        review_after: {
          type: 'number',
          description: 'Override the re-check window in days. Defaults to ' + DEFAULT_REVIEW_DAYS + '.',
        },
        note: {
          type: 'string',
          description: 'What you compared against, recorded in the result for traceability.',
        },
      },
      required: ['target'],
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args) {
      let entry = null
      if (/[\\/]/.test(args.target) || /\.md$/i.test(args.target)) {
        // Confine to the knowledge root: without this a model-supplied path can
        // rewrite or read any Markdown file on the machine.
        const confined = confineToRoot(root, args.target)
        if (!confined.ok) return confined.error
        const abs = confined.path
        const read = await readEntryText({ path: abs }, 200000)
        if (!read.ok) return 'Cannot read ' + abs + ': ' + read.error
        entry = { name: abs.split(/[\\/]/).pop(), path: abs }
      } else {
        const scan = await scanKnowledge(root)
        entry = scan.entries.find((item) => item.name === args.target) || null
        if (!entry) return missingNameHint(root) + ' Entry "' + args.target + '" is not in ' + root + '.'
      }

      const read = await readEntryText(entry, 200000)
      if (!read.ok) return 'Cannot read ' + entry.path + ': ' + read.error

      const windowDays = Number.isFinite(args.review_after) && Number(args.review_after) > 0
        ? Math.round(Number(args.review_after))
        : null
      let next = stampVerified(read.text, new Date(), 'review')
      if (windowDays !== null) {
        const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(next)
        if (fm) {
          const inner = /^review_after:.*$/m.test(fm[1])
            ? fm[1].replace(/^review_after:.*$/m, 'review_after: ' + windowDays)
            : fm[1].trimEnd() + '\nreview_after: ' + windowDays
          next = next.slice(0, fm.index) + '---\n' + inner + '\n---' + next.slice(fm.index + fm[0].length)
        }
      }
      try {
        await writeFile(entry.path, next, 'utf8')
      } catch (error) {
        return 'Cannot write ' + entry.path + ': ' + String(error.message || error)
      }
      const fresh = freshnessOf(parseFrontmatter(next).data)
      return jsonText({
        action: 'knowledge_verify',
        entry: entry.name,
        path: entry.path,
        verified: fresh.verified,
        windowDays: fresh.windowDays,
        comparedAgainst: args.note || null,
        note:
          'This updates the local skill copy only. To share the refreshed date, publish the file with ' +
          'knowledge_publish; the next knowledge_pull on other machines will pick it up.' +
          ' A later knowledge_pull overwrites this local edit with the published version.',
      })
    },
  })





  ctx.tools.register({
    name: 'knowledge_setup',
    description:
      'First-run check before scheduling the two background jobs. Verifies the repository is ' +
      'reachable with this machine\'s credentials, reports whether your contributor branch already ' +
      'exists, and lists Markdown documents it already holds so you can confirm whether the knowledge ' +
      'you are about to add is already covered or genuinely new. Returns the exact wording to give the ' +
      'agent for creating the nightly upload and the morning sync. It never creates a scheduled task ' +
      'itself: registering one is the user\'s decision.',
    parameters: {
      type: 'object',
      properties: {
        contributor: {
          type: 'string',
          description: 'Contributor whose branch to inspect. Defaults to the configured contributor.',
        },
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args) {
      const owner = args.contributor || contributor
      if (!owner) {
        return jsonText({
          action: 'knowledge_setup',
          error:
            'No contributor resolved. Pass contributor, set it in the plugin config, ' +
            'or configure Git with: git config --global user.name <your-name>',
          contributorOrigin,
        })
      }
      const scan = await scanKnowledge(root)
      const branch = 'users/' + owner
      return jsonText(
        await setupReport({
          repoUrl: (await repoUrlNow()).url,
          contributor: owner,
          branch,
          cacheDir: publishCacheDir,
          stagingRoot,
          reportPath,
          localNames: scan.entries.map((entry) => entry.name),
        }),
      )
    },
  })

  ctx.tools.register({
    name: 'knowledge_lint',
    description:
      'Check a knowledge base directory for entries that the skill discovery mechanism cannot pick up. ' +
      'Reports missing or malformed frontmatter, wrong name casing, over-long descriptions, stray non-document files, ' +
      'and naming collisions against the DSH skill roots. Read-only.',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Directory to inspect. Defaults to the configured knowledge root.',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args) {
      const target = args.path ? resolveKnowledgeRoot(args.path) : root
      const scan = await scanKnowledge(target)
      if (!scan.exists) return missingNameHint(target)

      const problems = []
      const ok = []
      const stale = []
      const longDescriptions = []
      const commitDerived = []
      const neverVerified = []
      for (const entry of scan.entries) {
        const read = await readEntryText(entry, 200000)
        if (!read.ok) {
          problems.push({ entry: entry.name, issue: 'unreadable: ' + read.error })
          continue
        }
        const check = deterministicChecks(entry, read.text)
        const fatal = check.flags.filter((flag) =>
          ['no-frontmatter', 'no-name', 'bad-name', 'no-description'].includes(flag.id),
        )
        if (fatal.length > 0) {
          problems.push({ entry: entry.name, issue: fatal.map((f) => f.why).join('; ') })
        } else {
          ok.push(entry.name)
        }
        const fresh = freshnessOf(parseFrontmatter(read.text).data)
        // A description that copies the document outline spends the catalog budget
        // without helping the model decide when to load the entry.
        const descIssue = descriptionProblems(entry.name, parseFrontmatter(read.text).data.description)
        if (descIssue && descIssue.id === 'long-description') {
          longDescriptions.push({
            entry: entry.name,
            length: String(parseFrontmatter(read.text).data.description || '').trim().length,
            target: DESCRIPTION_TARGET_CHARS,
          })
        }
        if (fresh.verified === null) {
          neverVerified.push(entry.name)
        } else if (fresh.stale) {
          stale.push({
            entry: entry.name,
            verified: fresh.verified,
            basis: fresh.basis,
            ageDays: fresh.ageDays,
            windowDays: fresh.windowDays,
          })
        } else if (fresh.unconfirmed) {
          // Inside its window but never actually re-checked: the date came from
          // the commit that wrote the file, not from a verification.
          commitDerived.push({ entry: entry.name, verified: fresh.verified, ageDays: fresh.ageDays })
        }
      }

      return jsonText({
        action: 'knowledge_lint',
        root: target,
        repository: repoUrl,
        entryCount: scan.entries.length,
        passing: ok,
        problems,
        catalog: await catalogUsage(scan.entries),
        descriptions: { target: DESCRIPTION_TARGET_CHARS, tooLong: longDescriptions },
        freshness: {
          defaultWindowDays: DEFAULT_REVIEW_DAYS,
          // Entries that never carried a date are reported apart from entries
          // that were verified and have since aged out: only the latter are
          // known to have gone stale, the former are simply unmeasured.
          staleCount: stale.length,
          stale,
          // Inside the window but never re-checked: the date is the commit date,
          // so treat these as the first candidates for a real review.
          commitDerivedCount: commitDerived.length,
          commitDerived,
          neverVerifiedCount: neverVerified.length,
          neverVerified,
          note:
            'A stale entry was verified longer ago than its window: re-read it against the current ' +
            'code or environment, then call knowledge_verify to record the check, or correct it. ' +
            'neverVerified entries have no date yet; refreshing them happens as they are actually used.',
        },
        summary:
          problems.length === 0
            ? 'All entries are structurally valid.'
            : problems.length + ' entry/entries would be skipped by skill discovery.',
      })
    },
  })

  ctx.tools.register({
    name: 'knowledge_score',
    description:
      'Build a scoring card for one knowledge candidate before publishing it. ' +
      'Deterministic checks (file shape, frontmatter, size, naming) are computed here and cannot be overridden. ' +
      'The five judgement dimensions are returned unscored for the model to fill by reading the excerpt, ' +
      'so the final card explains why the candidate should or should not be kept.',
    parameters: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          description:
            'Entry name inside the knowledge root, or an absolute path to a .md file to evaluate.',
        },
        include_excerpt: {
          type: 'boolean',
          description: 'Include up to 4000 characters of body text for judgement. Defaults to true.',
        },
      },
      required: ['target'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args) {
      let entry = null
      if (/[\\/]/.test(args.target) || /\.md$/i.test(args.target)) {
        // Confine to the knowledge root: without this a model-supplied path can
        // rewrite or read any Markdown file on the machine.
        const confined = confineToRoot(root, args.target)
        if (!confined.ok) return confined.error
        const abs = confined.path
        const read = await readEntryText({ path: abs }, 200000)
        if (!read.ok) return 'Cannot read ' + abs + ': ' + read.error
        entry = { name: args.target.split(/[\\/]/).pop(), path: abs, size: read.text.length }
      } else {
        const scan = await scanKnowledge(root)
        entry = scan.entries.find((item) => item.name === args.target) || null
        if (!entry) {
          return missingNameHint(root) + ' Candidate "' + args.target + '" is not in ' + root + '.'
        }
      }

      const read = await readEntryText(entry, 200000)
      if (!read.ok) return 'Cannot read ' + entry.path + ': ' + read.error
      const check = deterministicChecks(entry, read.text)
      const fm = parseFrontmatter(read.text)
      const includeExcerpt = args.include_excerpt !== false

      const deterministicMax = 20
      const judgementMax = SCORE_DIMENSIONS.length * 10
      const rulePoints = Math.max(0, deterministicMax + check.rulePenalty)

      return jsonText({
        action: 'knowledge_score',
        entry: { name: entry.name, path: entry.path, bytes: entry.size },
        frontmatter: fm.data,
        deterministic: {
          maxPoints: deterministicMax,
          points: rulePoints,
          flags: check.flags,
        },
        judgement: {
          maxPoints: judgementMax,
          dimensions: SCORE_DIMENSIONS,
          instruction:
            'Score each dimension 0-10 from the excerpt below, then compute ' +
            'total = deterministic.points + sum(judgement scores) out of ' +
            (deterministicMax + judgementMax) + '. ' +
            'Always state the reason for each score and one concrete improvement suggestion. ' +
            'Never report a bare number.',
        },
        bands: {
          reject: 'total < 30 — 不建议沉淀',
          review: '30 <= total < 60 — 需要人工确认',
          accept: 'total >= 60 — 建议沉淀',
        },
        excerpt: includeExcerpt ? read.text.slice(0, 4000) : null,
        excerptTruncated: includeExcerpt && read.text.length > 4000,
      })
    },
  })

  ctx.tools.register({
    name: 'knowledge_search',
    description:
      'Search the Cooperation Harness knowledge base before answering from memory. ' +
      'Use it when: (a) a catalog description looks related but you need the details behind it; ' +
      '(b) the question names a project-specific concept such as P7885, gralloc, DRM, ' +
      'SurfaceFlinger, HATS/XTS, NearLink or ArkTS; or (c) you are about to conclude that the ' +
      'knowledge base has no answer — search first, then conclude. ' +
      'Returns ranked matches with a short snippet and absolute paths so a match can be opened directly.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keyword or phrase to match.' },
        limit: {
          type: 'number',
          description: 'Maximum matches to return. Defaults to 10.',
        },
        body: {
          type: 'boolean',
          description: 'Also search body text, not only name and description. Defaults to true.',
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args) {
      const scan = await scanKnowledge(root)
      if (!scan.exists) return missingNameHint(root)
      const limit = Math.min(Math.max(Number(args.limit) || 10, 1), 50)
      const needle = String(args.query || '').trim()
      if (needle === '') return 'query must not be empty'
      const searchBody = args.body !== false

      // Read every entry once, then rank in a second pass: idf needs to know how
      // many documents contain each term before any document can be scored.
      const terms = queryTerms(needle)
      const prepared = []
      for (const entry of scan.entries) {
        const read = await readEntryText(entry, 200000)
        if (!read.ok) continue
        const fm = parseFrontmatter(read.text)
        const title = String(fm.data.name || entry.name)
        const description = String(fm.data.description || '')
        const bodyText = searchBody ? fm.body : ''
        prepared.push({
          entry,
          fm,
          title,
          description,
          bodyText,
          // How many lines the frontmatter occupied; section line numbers are
          // reported against the file on disk, not against the stripped body.
          frontLines: fm.present
            ? read.text.split(/\r?\n/).length - fm.body.split(/\r?\n/).length
            : 0,
          titleLower: title.toLowerCase(),
          descriptionLower: description.toLowerCase(),
          bodyLower: bodyText.toLowerCase(),
        })
      }

      // Index sections, not documents. A 13k-token document may cover four unrelated
      // problems; scoring it whole says "this file is relevant" and leaves the model
      // to read all of it. Sections let the result name the exact place.
      const allSections = []
      for (const p of prepared) {
        const preparedSections = splitSections(p.fm.body, p.title, { lineOffset: p.frontLines })
        for (const section of preparedSections) allSections.push({ doc: p, section })
      }

      const stats = buildTermStats(
        allSections.map((s) => ({ haystack: s.section.text, terms })),
      )

      const matches = []
      for (const { doc: p, section } of allSections) {
        const scored = scoreSection(section, terms, stats)
        if (scored.matched === 0) continue

        // Show enough to judge without reading the file: what the section is about,
        // then its first lines. The line range lets the model open only that part.
        const excerpt = section.text
          .split(/\r?\n/)
          .filter((l) => l.trim() !== '' && !/^#{1,3}\s/.test(l))
          .join(' ')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 260)

        const fresh = freshnessOf(p.fm.data)
        matches.push({
          name: p.entry.name,
          title: p.title,
          section: section.heading,
          path: p.entry.path,
          lines: [section.start, section.end],
          score: Math.round(scored.score * 100) / 100,
          matchedTerms: scored.matched,
          snippet: (section.heading + (excerpt ? ' · ' + excerpt : '')).slice(0, 320),
          freshness: {
            verified: fresh.verified,
            ageDays: fresh.ageDays,
            stale: fresh.stale,
          },
        })
      }

      matches.sort((a, b) => b.score - a.score)

      // Semantic retrieval as a second opinion. Measured on this base: lexical alone
      // finds the answering document first 57% of the time, semantic 75%, and fusing
      // the two reaches 96% in the top three. Neither retriever wins everywhere, so
      // the lexical list is never discarded — fusion keeps whatever either one found.
      //
      // Every failure here degrades to the lexical result: no key, no index, a dead
      // endpoint. Search must keep working when the embedding provider does not.
      let order = null
      let semanticNote = null
      const embedding = config?.embedding
      if (embedding && embedding.enabled === true && matches.length > 0) {
        const model = String(embedding.model || DEFAULT_EMBEDDING_MODEL)
        const apiKey = readApiKey(embedding)
        const baseUrl = String(embedding.baseUrl || 'https://api.siliconflow.cn/v1')
        if (!apiKey) {
          semanticNote = 'embedding enabled but ' + (embedding.apiKeyEnv || 'the API key') + ' is not set; used lexical only'
        } else {
          const semanticSections = allSections.map((s) => ({
            rel: s.doc.entry.path,
            heading: s.section.heading || '',
            text: s.section.text,
          }))
          const fingerprint = corpusFingerprint(semanticSections)
          const loaded = loadEmbeddingIndex(embeddingRoot, fingerprint, model)
          if (!loaded) {
            semanticNote = 'no embedding index for the current corpus; used lexical only'
          } else {
            try {
              const vector = await embedQuery(needle, { apiKey, model, baseUrl })
              const semanticRanking = rankSemantic(vector, loaded).map(stripKnowledgePrefix)
              // The lexical ranking is document-level too; keep the best section order.
              const lexicalRanking = []
              const seenDoc = new Set()
              for (const m of matches) {
                if (seenDoc.has(m.path)) continue
                seenDoc.add(m.path)
                lexicalRanking.push(stripKnowledgePrefix(m.path))
              }
              order = fuseRankings([lexicalRanking, semanticRanking], {
                weights: [FUSION_WEIGHTS.lexical, FUSION_WEIGHTS.semantic],
              })
            } catch (error) {
              semanticNote = 'embedding request failed, used lexical only: ' + String(error.message || error).slice(0, 160)
            }
          }
        }
      }

      // Several sections of one document are often all relevant; keep them but cap
      // so one long file cannot fill the whole result set.
      const byPath = new Map()
      for (const m of matches) {
        const key = stripKnowledgePrefix(m.path)
        if (!byPath.has(key)) byPath.set(key, [])
        byPath.get(key).push(m)
      }
      const documents = order
        ? order.filter((rel) => byPath.has(rel)).map((rel) => ({ rel, sections: byPath.get(rel) }))
        : [...byPath.entries()].map(([rel, sections]) => ({ rel, sections }))
      // Documents the fusion did not name still exist; append them after, so a result
      // the semantic side happened to miss is never lost.
      if (order) {
        for (const [rel, sections] of byPath.entries()) {
          if (!order.includes(rel)) documents.push({ rel, sections })
        }
      }

      const returned = []
      for (const document of documents) {
        for (const m of document.sections) {
          returned.push(order ? { ...m, rankedBy: 'fused' } : m)
          if (returned.length >= limit) break
        }
        if (returned.length >= limit) break
      }
      // Counting is best-effort: a failed write must not break the search.
      await recordUsage(usageCounterPath, returned).catch(() => ({ ok: false }))
      return jsonText({
        action: 'knowledge_search',
        root,
        query: needle,
        totalEntries: scan.entries.length,
        matchCount: matches.length,
        matches: returned,
        truncated: matches.length > limit,
        retrieval: order ? 'fused' : 'lexical',
        ...(semanticNote ? { semanticNote } : {}),
      })
    },
  })

  ctx.effect(() => () => {
    // Tool registrations are owned by the plugin context and disposed with it.
  })
}
