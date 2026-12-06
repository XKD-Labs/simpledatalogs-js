/** `npx simpledatalogs init`: detects the framework, writes the snippet and key with minimal changes after showing a diff, starts a project when there is no key yet, and sends a test event. */

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'

/** The production ingest host and app, overridable with --endpoint and --app-url (or the exact page with --dashboard-url). */
export const DEFAULT_ENDPOINT = 'https://edge.simpledatalogs.com'
export const DEFAULT_APP_URL = 'https://simpledatalogs.com'

// Each framework's display name, whether it runs in a browser (public keys only), how the package is installed, where the key lives, and what a new project calls it.
const WEBSITE = { name: 'Website', platform: 'web' }
const FRAMEWORKS = {
  nextjs: { name: 'Next.js', isBrowser: true, install: 'npm', envFile: '.env.local', envVariable: 'NEXT_PUBLIC_SIMPLEDATALOGS_KEY', deployment: WEBSITE },
  nuxt: { name: 'Nuxt', isBrowser: true, install: 'npm', deployment: WEBSITE },
  sveltekit: { name: 'SvelteKit', isBrowser: true, install: 'npm', envFile: '.env', envVariable: 'PUBLIC_SIMPLEDATALOGS_KEY', deployment: WEBSITE },
  'vite-react': { name: 'React (Vite)', isBrowser: true, install: 'npm', envFile: '.env.local', envVariable: 'VITE_SIMPLEDATALOGS_KEY', deployment: WEBSITE },
  'vite-vue': { name: 'Vue (Vite)', isBrowser: true, install: 'npm', envFile: '.env.local', envVariable: 'VITE_SIMPLEDATALOGS_KEY', deployment: WEBSITE },
  expo: { name: 'React Native / Expo', isBrowser: true, install: 'npm', envFile: '.env', envVariable: 'EXPO_PUBLIC_SIMPLEDATALOGS_KEY', deployment: { name: 'App', platform: 'other' } },
  html: { name: 'Plain HTML', isBrowser: true, install: 'none', deployment: WEBSITE },
  node: { name: 'Node', isBrowser: false, install: 'npm', envFile: '.env', envVariable: 'SIMPLEDATALOGS_KEY', deployment: { name: 'Server', platform: 'server' } },
  laravel: { name: 'Laravel', isBrowser: false, install: 'composer', envFile: '.env', envVariable: 'SIMPLEDATALOGS_KEY', deployment: { name: 'Server', platform: 'server' } },
}

// Stands in for the key of a project not started yet, in a diff shown before asking.
const PENDING_PUBLIC_KEY = 'sdl_pub_(new key)'
const PENDING_SECRET_KEY = 'sdl_sec_(new key)'

// A brand-new key reaches the ingest servers within about 30 seconds; the test event retries meanwhile.
const NEW_KEY_RETRIES = 3
const NEW_KEY_RETRY_DELAY_MS = 10_000

// The script tag URL, pinned to this package's version.
const SCRIPT_TAG_VERSION = '0.6.0'

/** Detects the framework of the project in `projectDir`, or null when none is recognized. */
export function detectFramework(projectDir) {
  // Laravel apps also have a package.json (for Vite), so composer.json goes first.
  const composerJson = readJson(join(projectDir, 'composer.json'))
  if (composerJson?.require?.['laravel/framework']) return 'laravel'

  const packageJson = readJson(join(projectDir, 'package.json'))

  if (packageJson) {
    const dependencyNames = new Set([...Object.keys(packageJson.dependencies ?? {}), ...Object.keys(packageJson.devDependencies ?? {})])

    if (dependencyNames.has('next')) return 'nextjs'
    if (dependencyNames.has('nuxt')) return 'nuxt'
    if (dependencyNames.has('@sveltejs/kit')) return 'sveltekit'
    if (dependencyNames.has('expo') || dependencyNames.has('react-native')) return 'expo'
    if (dependencyNames.has('vite') && dependencyNames.has('react')) return 'vite-react'
    if (dependencyNames.has('vite') && dependencyNames.has('vue')) return 'vite-vue'

    // A package.json with none of the browser frameworks is a Node app, unless it is only a static page's tooling.
    if (!existsSync(join(projectDir, 'index.html'))) return 'node'
  }

  return existsSync(join(projectDir, 'index.html')) ? 'html' : null
}

/** The changes for a framework: files to create or edit (each with before and after text), plus steps to print. */
export function planChanges(projectDir, framework, ingestKey) {
  const planners = {
    nextjs: planNextJs,
    nuxt: planNuxt,
    sveltekit: planSvelteKit,
    'vite-react': planVite,
    'vite-vue': planVite,
    expo: planExpo,
    html: planHtml,
    node: planNode,
    laravel: planLaravel,
  }

  const plan = { changes: [], notes: [] }
  planners[framework](projectDir, ingestKey, plan)

  // Drop changes that would leave a file as it is.
  plan.changes = plan.changes.filter((change) => change.before !== change.after)
  return plan
}

// Next.js: the key in .env.local and instrumentation-client, which runs in the browser before the app (Next 15.3+).
function planNextJs(projectDir, ingestKey, plan) {
  addEnvChange(projectDir, '.env.local', 'NEXT_PUBLIC_SIMPLEDATALOGS_KEY', ingestKey, plan)

  const baseDir = existsSync(join(projectDir, 'src')) ? 'src' : '.'
  const extension = existsSync(join(projectDir, 'tsconfig.json')) ? 'ts' : 'js'
  const snippet = `import { init } from 'simpledatalogs'\n\ninit({ key: process.env.NEXT_PUBLIC_SIMPLEDATALOGS_KEY, autocapture: true })\n`

  addModuleInit(projectDir, join(baseDir, `instrumentation-client.${extension}`), snippet, `init({ key: process.env.NEXT_PUBLIC_SIMPLEDATALOGS_KEY, autocapture: true })`, plan)
  plan.notes.push('instrumentation-client needs Next.js 15.3 or later; on older versions, call init() in a client component in your root layout.')
}

// Nuxt: a client-only plugin; the public key is inlined, since Nuxt only exposes env vars declared in nuxt.config.
function planNuxt(projectDir, ingestKey, plan) {
  const pluginsDir = existsSync(join(projectDir, 'app', 'app.vue')) ? join('app', 'plugins') : 'plugins'
  const extension = existsSync(join(projectDir, 'tsconfig.json')) ? 'ts' : 'js'
  const snippet = `import { init } from 'simpledatalogs'\n\nexport default defineNuxtPlugin(() => {\n  init({ key: '${ingestKey}', autocapture: true })\n})\n`

  addNewFile(projectDir, join(pluginsDir, `simpledatalogs.client.${extension}`), snippet, plan)
}

// SvelteKit: the key as a public env var and init in hooks.client, which runs once in the browser.
function planSvelteKit(projectDir, ingestKey, plan) {
  addEnvChange(projectDir, '.env', 'PUBLIC_SIMPLEDATALOGS_KEY', ingestKey, plan)

  const extension = existsSync(join(projectDir, 'tsconfig.json')) ? 'ts' : 'js'
  const importLines = [`import { init } from 'simpledatalogs'`, `import { PUBLIC_SIMPLEDATALOGS_KEY } from '$env/static/public'`]
  const initLine = 'init({ key: PUBLIC_SIMPLEDATALOGS_KEY, autocapture: true })'

  addModuleInit(projectDir, join('src', `hooks.client.${extension}`), `${importLines.join('\n')}\n\n${initLine}\n`, initLine, plan, importLines)
}

// React or Vue on Vite: the key as a VITE_ env var and two lines in the entry file.
function planVite(projectDir, ingestKey, plan) {
  addEnvChange(projectDir, '.env.local', 'VITE_SIMPLEDATALOGS_KEY', ingestKey, plan)

  const entryPath = ['src/main.tsx', 'src/main.ts', 'src/main.jsx', 'src/main.js'].find((candidate) => existsSync(join(projectDir, candidate)))
  const initLine = 'init({ key: import.meta.env.VITE_SIMPLEDATALOGS_KEY, autocapture: true })'

  if (!entryPath) {
    plan.notes.push(`No src/main.* entry found; add to your entry file:\n  import { init } from 'simpledatalogs'\n  ${initLine}`)
    return
  }

  addModuleInit(projectDir, entryPath, null, initLine, plan)
}

// React Native / Expo: an EXPO_PUBLIC_ env var and a module exporting the client; AppState flushes on background and drives sessions.
function planExpo(projectDir, ingestKey, plan) {
  addEnvChange(projectDir, '.env', 'EXPO_PUBLIC_SIMPLEDATALOGS_KEY', ingestKey, plan)

  const extension = existsSync(join(projectDir, 'tsconfig.json')) ? 'ts' : 'js'
  const snippet = `import { AppState } from 'react-native'\nimport { init } from 'simpledatalogs'\n\n// Import this module once at startup, then sdl.track('signup') anywhere; AppState flushes on background and starts sessions.\nexport const sdl = init({ key: process.env.EXPO_PUBLIC_SIMPLEDATALOGS_KEY, appState: AppState, autocapture: true })\n`

  addNewFile(projectDir, `simpledatalogs.${extension}`, snippet, plan)
  plan.notes.push(`Import ./simpledatalogs once in your root layout or App.${extension === 'ts' ? 'tsx' : 'js'}. React Native has no page views; track screens with sdl.track('screen_view', { screen }).`)
}

// Plain HTML: one script tag in the head of index.html.
function planHtml(projectDir, ingestKey, plan) {
  const scriptTag = `<script src="https://cdn.jsdelivr.net/npm/simpledatalogs@${SCRIPT_TAG_VERSION}/dist/simpledatalogs.min.js" data-key="${ingestKey}" defer></script>`
  const pagePath = 'index.html'
  const before = readFileSync(join(projectDir, pagePath), 'utf8')

  if (before.includes('simpledatalogs')) return

  // Before </head>, or before </body> when the page has no head.
  const closingTagMatch = before.match(/^([ \t]*)<\/head>/im) ?? before.match(/^([ \t]*)<\/body>/im)
  const after = closingTagMatch
    ? `${before.slice(0, closingTagMatch.index)}${closingTagMatch[1]}  ${scriptTag}\n${before.slice(closingTagMatch.index)}`
    : `${scriptTag}\n${before}`

  plan.changes.push({ path: pagePath, before, after })
}

// Node: the key in .env and a module exporting the client, with crash capture on.
function planNode(projectDir, ingestKey, plan) {
  addEnvChange(projectDir, '.env', 'SIMPLEDATALOGS_KEY', ingestKey, plan)

  // The package is ESM; a CommonJS project gets an .mjs module.
  const isModuleProject = readJson(join(projectDir, 'package.json'))?.type === 'module'
  const modulePath = isModuleProject ? 'simpledatalogs.js' : 'simpledatalogs.mjs'
  const snippet = `import { init } from 'simpledatalogs'\n\n// Also logs uncaught exceptions; call \`await sdl.shutdown()\` before the process exits.\nexport const sdl = init({ key: process.env.SIMPLEDATALOGS_KEY, autocapture: true })\n`

  addNewFile(projectDir, modulePath, snippet, plan)
  plan.notes.push(`Import ./${modulePath} at the top of your entry file, and load .env (node --env-file=.env, or dotenv).`)
}

// Laravel: the key in .env; the package itself comes from Composer.
function planLaravel(projectDir, ingestKey, plan) {
  addEnvChange(projectDir, '.env', 'SIMPLEDATALOGS_KEY', ingestKey, plan)
  plan.notes.push("Then SimpleDataLogs::track('signup') anywhere; add the TracksModelEvents trait to models, and SIMPLEDATALOGS_TRACK_AUTH=true for sign-ins.")
}

// Sets one variable in an env file: replaces its line, or appends it.
function addEnvChange(projectDir, envPath, variableName, value, plan) {
  const before = readText(join(projectDir, envPath))
  const variableLine = `${variableName}=${value}`
  const linePattern = new RegExp(`^${variableName}=.*$`, 'm')

  let after
  if (before === null) after = `${variableLine}\n`
  else if (linePattern.test(before)) after = before.replace(linePattern, variableLine)
  else after = `${before}${before === '' || before.endsWith('\n') ? '' : '\n'}${variableLine}\n`

  plan.changes.push({ path: envPath, before, after })
  addGitIgnoreChange(projectDir, envPath, plan)
}

// Adds the env file to an existing .gitignore that doesn't already cover it, so the key is never committed.
function addGitIgnoreChange(projectDir, envPath, plan) {
  const before = readText(join(projectDir, '.gitignore'))
  if (before === null || isIgnored(before, envPath)) return

  const after = `${before}${before === '' || before.endsWith('\n') ? '' : '\n'}${envPath}\n`
  plan.changes.push({ path: '.gitignore', before, after })
}

// True when a .gitignore line (a name, or a pattern with * wildcards) matches the file at the project's root.
function isIgnored(gitIgnoreText, filePath) {
  return gitIgnoreText.split('\n').some((rawLine) => {
    const pattern = rawLine.trim().replace(/^\//, '')
    if (pattern === '' || pattern.startsWith('#') || pattern.startsWith('!')) return false

    const patternRegex = new RegExp(`^${pattern.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')}$`)
    return patternRegex.test(filePath)
  })
}

// A new file with the snippet; an existing one is left alone, with a note.
function addNewFile(projectDir, filePath, snippet, plan) {
  const before = readText(join(projectDir, filePath))

  if (before === null) {
    plan.changes.push({ path: filePath, before: null, after: snippet })
    return
  }

  if (!before.includes('simpledatalogs')) plan.notes.push(`${filePath} already exists; add this to it:\n${indent(snippet)}`)
}

// Creates the file with the snippet, or adds the import and the init line after an existing file's imports.
function addModuleInit(projectDir, filePath, snippet, initLine, plan, importLines = [`import { init } from 'simpledatalogs'`]) {
  const before = readText(join(projectDir, filePath))

  if (before === null) {
    if (snippet !== null) plan.changes.push({ path: filePath, before: null, after: snippet })
    return
  }

  if (before.includes('simpledatalogs')) return

  // The imports go after the last import statement, and the init line after them.
  const lines = before.split('\n')
  const lastImportIndex = lines.reduce((lastIndex, line, lineIndex) => (/^import\s/.test(line) || /^\s*}\s*from\s/.test(line) ? lineIndex : lastIndex), -1)
  const insertedLines = [...importLines, '', initLine]

  lines.splice(lastImportIndex + 1, 0, ...(lastImportIndex === -1 ? [...insertedLines, ''] : insertedLines))
  plan.changes.push({ path: filePath, before, after: lines.join('\n') })
}

/** A readable diff of one change: every line of a new file, or the changed lines of an edit with two lines of context. */
export function renderDiff(change) {
  const header = change.before === null ? `+++ ${change.path} (new file)` : `--- ${change.path}\n+++ ${change.path}`
  const diffLines = diffByLines(change.before === null ? [] : change.before.split('\n'), change.after.split('\n'))

  // Keep the changed lines and two lines around each.
  const keptIndexes = new Set()
  diffLines.forEach((diffLine, lineIndex) => {
    if (diffLine.kind === ' ') return
    for (let nearIndex = lineIndex - 2; nearIndex <= lineIndex + 2; nearIndex++) keptIndexes.add(nearIndex)
  })

  const bodyLines = []
  diffLines.forEach((diffLine, lineIndex) => {
    if (!keptIndexes.has(lineIndex)) return
    if (bodyLines.length > 0 && !keptIndexes.has(lineIndex - 1)) bodyLines.push('@@')
    bodyLines.push(`${diffLine.kind}${diffLine.text}`)
  })

  return `${header}\n${bodyLines.join('\n')}`
}

// A line diff by longest common subsequence; the files here are small.
function diffByLines(beforeLines, afterLines) {
  const commonLengths = Array.from({ length: beforeLines.length + 1 }, () => new Array(afterLines.length + 1).fill(0))

  for (let beforeIndex = beforeLines.length - 1; beforeIndex >= 0; beforeIndex--) {
    for (let afterIndex = afterLines.length - 1; afterIndex >= 0; afterIndex--) {
      commonLengths[beforeIndex][afterIndex] = beforeLines[beforeIndex] === afterLines[afterIndex]
        ? commonLengths[beforeIndex + 1][afterIndex + 1] + 1
        : Math.max(commonLengths[beforeIndex + 1][afterIndex], commonLengths[beforeIndex][afterIndex + 1])
    }
  }

  // Walk the table: equal lines are context, the rest removals and additions.
  const diffLines = []
  let beforeIndex = 0
  let afterIndex = 0

  while (beforeIndex < beforeLines.length || afterIndex < afterLines.length) {
    if (beforeIndex < beforeLines.length && afterIndex < afterLines.length && beforeLines[beforeIndex] === afterLines[afterIndex]) {
      diffLines.push({ kind: ' ', text: beforeLines[beforeIndex] })
      beforeIndex++
      afterIndex++
    } else if (afterIndex < afterLines.length && (beforeIndex >= beforeLines.length || commonLengths[beforeIndex][afterIndex + 1] >= commonLengths[beforeIndex + 1][afterIndex])) {
      diffLines.push({ kind: '+', text: afterLines[afterIndex] })
      afterIndex++
    } else {
      diffLines.push({ kind: '-', text: beforeLines[beforeIndex] })
      beforeIndex++
    }
  }

  return diffLines
}

/** Writes every change, creating folders as needed. */
export function applyChanges(projectDir, changes) {
  for (const change of changes) {
    const absolutePath = join(projectDir, change.path)
    mkdirSync(dirname(absolutePath), { recursive: true })
    writeFileSync(absolutePath, change.after)
  }
}

/** Sends one `setup_test` event; returns the HTTP status, or null when the request failed. */
export async function sendTestEvent({ endpoint, ingestKey, framework, fetchFunction = globalThis.fetch }) {
  const testEvent = { event: 'setup_test', event_id: randomUUID(), ts: new Date().toISOString(), props: { framework, source: 'simpledatalogs init' } }

  try {
    const response = await fetchFunction(`${endpoint.replace(/\/+$/, '')}/v1/ingest`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ingestKey}`, 'Content-Type': 'application/json', 'User-Agent': 'simpledatalogs-cli/0.6.0' },
      body: JSON.stringify([testEvent]),
      signal: AbortSignal.timeout(10_000),
    })

    return response.status
  } catch {
    return null
  }
}

/** Starts a project with no account through the app's claim API: one key for the framework's deployment and a link for the person to keep it. */
export async function startProject({ appUrl, projectName, deployment, fetchFunction = globalThis.fetch }) {
  try {
    const response = await fetchFunction(`${appUrl.replace(/\/+$/, '')}/api/claims`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'simpledatalogs-cli/0.6.0' },
      body: JSON.stringify({ project_name: projectName, deployments: [deployment] }),
      signal: AbortSignal.timeout(15_000),
    })

    const answer = await response.json().catch(() => ({}))

    if (response.status === 201) return { ok: true, key: answer.keys?.[0]?.key, claimUrl: answer.claim_url, expiresAt: answer.expires_at }
    if (response.status === 404) return { ok: false, message: `Starting a project without an account isn't open yet. Sign up at ${appUrl}, make a key, and run again with --key.` }

    return { ok: false, message: answer.error ?? `The project could not be started (${response.status}).` }
  } catch {
    return { ok: false, message: 'Could not reach simpledatalogs to start a project; check the connection, or pass --key.' }
  }
}

/** Runs the whole flow; `io` carries the prompt, the output, fetch, sleep and whether a person is at the terminal, so tests can drive it. Returns the exit code. */
export async function runInit(cliArguments, io) {
  const options = parseArguments(cliArguments)
  const projectDir = options.dir ?? io.cwd
  const appUrl = options.appUrl ?? DEFAULT_APP_URL
  const isInteractive = (io.isInteractive ?? true) && !options.json

  // With --json, everything goes into one object printed at the end.
  const result = { framework: null, key_source: null, changes: [], written: false, notes: [] }
  const print = options.json ? () => {} : io.print
  const finish = (exitCode, extra = {}) => {
    if (options.json) io.print(JSON.stringify({ ...result, ...extra, exit_code: exitCode }, null, 2))
    return exitCode
  }

  // 1. Detect the framework.
  const framework = options.framework ?? detectFramework(projectDir)

  if (framework === null || !FRAMEWORKS[framework]) {
    const message = 'Could not tell which framework this is. Run it in your project folder, or pass --framework (nextjs, nuxt, sveltekit, vite-react, vite-vue, expo, html, node, laravel).'
    print(message)
    return finish(1, { error: message })
  }

  const frameworkInfo = FRAMEWORKS[framework]
  result.framework = framework
  print(`Detected ${frameworkInfo.name}.`)

  // 2. The key: a flag, the environment, the project's own env file, a typed one, or a new project after the yes.
  let { key: ingestKey, source: keySource } = findKey(options, io.env, projectDir, frameworkInfo)

  if (ingestKey === null && isInteractive && !options.yes && !options.dryRun) {
    const typedKey = (await io.ask(`${frameworkInfo.isBrowser ? 'Public ingest key (sdl_pub_…)' : 'Ingest key (sdl_sec_… for servers)'}, or Enter to start a new project without an account: `)).trim()
    if (typedKey !== '') [ingestKey, keySource] = [typedKey, 'typed']
  }

  let isStartingProject = ingestKey === null

  if (!isStartingProject) {
    if (!/^sdl_(pub|sec)_\S+$/.test(ingestKey)) {
      const message = 'That does not look like an ingest key (sdl_pub_… or sdl_sec_…). Copy one from your environment\'s Keys page.'
      print(message)
      return finish(1, { error: message })
    }

    if (frameworkInfo.isBrowser && ingestKey.startsWith('sdl_sec_')) {
      const message = 'A secret key would ship to every visitor. Use a public key (sdl_pub_…) here.'
      print(message)
      return finish(1, { error: message })
    }
  }

  // 3. Plan with the key (a placeholder until a new project starts), and show the diff.
  const pendingKey = frameworkInfo.isBrowser ? PENDING_PUBLIC_KEY : PENDING_SECRET_KEY
  let plan = planChanges(projectDir, framework, ingestKey ?? pendingKey)
  result.changes = plan.changes.map((change) => ({ path: change.path, is_new_file: change.before === null, diff: renderDiff(change) }))
  result.notes = plan.notes

  if (plan.changes.length === 0) {
    // Already set up (a key inline in Nuxt or HTML, say): never start a second project.
    isStartingProject = false
    print('Nothing to change: simpledatalogs is already set up here.')
  } else {
    print('')
    plan.changes.forEach((change) => print(`${renderDiff(change)}\n`))
    if (isStartingProject) print(`A new project "${projectName(options, projectDir)}" starts only if you go ahead; (new key) is filled in then.\n`)
  }

  result.key_source = isStartingProject ? 'new_project' : keySource

  if (options.dryRun) {
    print('Dry run: nothing was written and no project was started.')
    return finish(0, { dry_run: true })
  }

  // 4. Ask before writing; with nobody at the terminal, only --yes goes ahead.
  if (plan.changes.length > 0 || isStartingProject) {
    const shouldWrite = options.yes || (isInteractive && /^y(es)?$/i.test((await io.ask('Write these changes? [y/N] ')).trim()))

    if (!shouldWrite) {
      print(isInteractive ? 'Nothing was written.' : 'Nothing was written: run again with --yes to write these changes, or --dry-run to only see them.')
      return finish(isInteractive ? 1 : 2, { needs_confirmation: !isInteractive })
    }
  }

  // 5. Start the project now that the answer is yes, then plan again with its real key.
  if (isStartingProject) {
    const started = await startProject({ appUrl, projectName: projectName(options, projectDir), deployment: frameworkInfo.deployment, fetchFunction: io.fetch })

    if (!started.ok || typeof started.key !== 'string') {
      print(started.message ?? 'The project could not be started.')
      return finish(1, { error: started.message })
    }

    ingestKey = started.key
    result.claim_url = started.claimUrl
    result.claim_expires_at = started.expiresAt
    plan = planChanges(projectDir, framework, ingestKey)
  }

  if (plan.changes.length > 0) {
    applyChanges(projectDir, plan.changes)
    result.written = true
    print(`Wrote ${plan.changes.map((change) => change.path).join(', ')}.`)
  }

  // 6. What is left to do by hand.
  result.install_command = frameworkInfo.install === 'npm' ? installCommand(projectDir) : frameworkInfo.install === 'composer' ? 'composer require simpledatalogs/laravel' : null
  if (result.install_command) print(`\nInstall the package: ${result.install_command}`)
  plan.notes.forEach((note) => print(`- ${note}`))

  // 7. A test event, so the dashboard shows something now; a new key gets a few tries while it reaches the ingest servers.
  if (!options.noTest && ingestKey !== null) {
    const retries = isStartingProject ? NEW_KEY_RETRIES : 0
    const status = await sendTestEventWithRetries({ endpoint: options.endpoint ?? DEFAULT_ENDPOINT, ingestKey, framework, fetchFunction: io.fetch, sleep: io.sleep, retries })
    result.test_status = status

    if (status === 202) print('\nTest event sent: look for "setup_test" in your environment.')
    else if (status === 401) print('\nThe key was refused (401). A brand-new key can take a few seconds to work; check it and run again.')
    else print(`\nThe test event did not go through (${status ?? 'network error'}); your setup is written, try again later.`)
  }

  // 8. Where to look next: the claim link for a new project, else the dashboard; and the MCP line for the agent.
  result.mcp_command = `claude mcp add --transport http simpledatalogs ${appUrl.replace(/\/+$/, '')}/mcp`

  if (result.claim_url) {
    print(`\nKeep this project: open ${result.claim_url} within 72 hours, then sign up or log in. Until then nobody can see its data, and after that its key stops working.`)
  } else {
    result.dashboard_url = dashboardLink(options)
    print(`Dashboard: ${result.dashboard_url}`)
  }

  print(`Ask your agent about the data: ${result.mcp_command} (then /mcp to sign in).`)
  return finish(0)
}

// The key and where it came from: --key, SIMPLEDATALOGS_KEY in the environment, or the framework's env file; nulls when there is none.
function findKey(options, env, projectDir, frameworkInfo) {
  if (options.key) return { key: options.key.trim(), source: 'flag' }
  if (env.SIMPLEDATALOGS_KEY) return { key: env.SIMPLEDATALOGS_KEY.trim(), source: 'environment' }

  // A key init wrote before, so running it again changes nothing.
  if (frameworkInfo.envFile) {
    const envText = readText(join(projectDir, frameworkInfo.envFile)) ?? ''
    const keyMatch = envText.match(new RegExp(`^${frameworkInfo.envVariable}=(sdl_(?:pub|sec)_\\S+)\\s*$`, 'm'))
    if (keyMatch) return { key: keyMatch[1], source: 'env_file' }
  }

  return { key: null, source: null }
}

// The new project's name: --name, else package.json's name without its scope, else the folder's name.
function projectName(options, projectDir) {
  const packageName = readJson(join(projectDir, 'package.json'))?.name
  const name = options.name ?? (typeof packageName === 'string' ? packageName.replace(/^@[^/]+\//, '') : basename(projectDir))

  return name.slice(0, 60)
}

// Sends the test event, trying again on 401 while a new key is still on its way to the ingest servers.
async function sendTestEventWithRetries({ retries, sleep = (delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs)), ...eventOptions }) {
  let status = await sendTestEvent(eventOptions)

  for (let retryIndex = 0; retryIndex < retries && status === 401; retryIndex++) {
    await sleep(NEW_KEY_RETRY_DELAY_MS)
    status = await sendTestEvent(eventOptions)
  }

  return status
}

// Reads --key, --name, --endpoint, --app-url, --dashboard-url, --framework, --dir, --yes, --dry-run, --json and --no-test.
function parseArguments(cliArguments) {
  const options = {}

  for (let argumentIndex = 0; argumentIndex < cliArguments.length; argumentIndex++) {
    const argumentText = cliArguments[argumentIndex]
    const [flagName, inlineValue] = argumentText.split(/=(.*)/s)
    const takeValue = () => inlineValue ?? cliArguments[++argumentIndex]

    if (flagName === '--key') options.key = takeValue()
    else if (flagName === '--name') options.name = takeValue()
    else if (flagName === '--endpoint') options.endpoint = takeValue()
    else if (flagName === '--app-url') options.appUrl = takeValue()
    else if (flagName === '--dashboard-url') options.dashboardUrl = takeValue()
    else if (flagName === '--framework') options.framework = takeValue()
    else if (flagName === '--dir') options.dir = takeValue()
    else if (flagName === '--yes' || flagName === '-y') options.yes = true
    else if (flagName === '--dry-run') options.dryRun = true
    else if (flagName === '--json') options.json = true
    else if (flagName === '--no-test') options.noTest = true
  }

  return options
}

// The link printed at the end: an http(s) --dashboard-url as given, else --app-url, else the production app.
export function dashboardLink(options) {
  if (typeof options.dashboardUrl === 'string' && /^https?:\/\/\S+$/.test(options.dashboardUrl)) return options.dashboardUrl

  return options.appUrl ?? DEFAULT_APP_URL
}

// The install command for the project's package manager, from its lock file.
function installCommand(projectDir) {
  if (existsSync(join(projectDir, 'pnpm-lock.yaml'))) return 'pnpm add simpledatalogs'
  if (existsSync(join(projectDir, 'yarn.lock'))) return 'yarn add simpledatalogs'
  if (existsSync(join(projectDir, 'bun.lockb')) || existsSync(join(projectDir, 'bun.lock'))) return 'bun add simpledatalogs'

  return 'npm install simpledatalogs'
}

// A file's text, or null when it doesn't exist.
function readText(filePath) {
  return existsSync(filePath) ? readFileSync(filePath, 'utf8') : null
}

// A JSON file's value, or null when it is missing or unreadable.
function readJson(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'))
  } catch {
    return null
  }
}

// Text indented by two spaces, for notes.
function indent(text) {
  return text.trimEnd().split('\n').map((line) => `  ${line}`).join('\n')
}

