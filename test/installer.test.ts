/**
 * The installer through the framework's real installer kit (staged, transactional writes), on a
 * skeleton-shaped app, plus the text patcher on every shape it must (and must not) edit.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkIdempotent, runInstaller } from '@strutvane/framework/devkit'
import { afterEach, describe, expect, test } from 'vitest'
import { addConfigKey, addProvider, removeConfigKey, removeProvider } from '../src/install/patch.ts'
import installerDefault, {
  CONFIG_TEMPLATE,
  EMPTY_METRICS_TEMPLATE,
  INSTALL_PATHS,
  installer,
  METRICS_TEMPLATE,
  PROVIDER_TEMPLATE,
} from '../src/installer.ts'

const PROVIDERS = `// The service providers that run at boot.
import type { AnyProvider } from '@strutvane/framework'
import { AppServiceProvider } from '../app/providers/app.provider.ts'

const providers: readonly AnyProvider[] = [AppServiceProvider]

export default providers
`

const CONFIG_INDEX = `import type { ConfigFiles } from '@strutvane/framework'
import app from './app.ts'
import cache from './cache.ts'

export default { app, cache } satisfies ConfigFiles
`

const temps: string[] = []
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function skeleton(options: { readonly user?: boolean } = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'charts-install-'))
  temps.push(root)
  mkdirSync(join(root, 'bootstrap'), { recursive: true })
  mkdirSync(join(root, 'config'), { recursive: true })
  mkdirSync(join(root, 'app', 'models'), { recursive: true })
  writeFileSync(join(root, 'bootstrap', 'providers.ts'), PROVIDERS)
  writeFileSync(join(root, 'config', 'index.ts'), CONFIG_INDEX)
  if (options.user !== false) writeFileSync(join(root, INSTALL_PATHS.userModel), '// user\n')
  writeFileSync(join(root, '.env'), 'APP_NAME=Blog\n')
  writeFileSync(join(root, '.env.example'), 'APP_NAME=\n')
  writeFileSync(join(root, 'package.json'), '{ "name": "blog", "private": true }\n')
  return root
}

const read = (root: string, path: string) => readFileSync(join(root, path), 'utf8')

describe('installer', () => {
  test('writes config, metrics, provider and env, and registers provider and config', async () => {
    const root = skeleton()
    const result = await runInstaller(installer, { projectRoot: root })
    expect(result.committed).toBe(true)
    expect(read(root, INSTALL_PATHS.config)).toBe(CONFIG_TEMPLATE)
    expect(CONFIG_TEMPLATE).toContain("env.integer('CHARTS_CACHE_TTL', 60)")
    expect(CONFIG_TEMPLATE).toContain('maxGroups: 10_000')
    expect(CONFIG_TEMPLATE).toContain('maxRows: 20_000')
    expect(CONFIG_TEMPLATE).toContain('rateLimit: 60')
    expect(read(root, INSTALL_PATHS.metrics)).toBe(METRICS_TEMPLATE)
    expect(read(root, INSTALL_PATHS.provider)).toBe(PROVIDER_TEMPLATE)
    expect(read(root, '.env')).toMatch(/^CHARTS_CACHE_TTL=60$/m)
    expect(read(root, '.env.example')).toMatch(/^CHARTS_CACHE_TTL=/m)
    expect(read(root, 'bootstrap/providers.ts')).toContain(
      "import chartsProvider from '../app/providers/charts.provider.ts'",
    )
    expect(read(root, 'bootstrap/providers.ts')).toContain('[AppServiceProvider, chartsProvider]')
    expect(read(root, 'config/index.ts')).toContain("import charts from './charts.ts'")
    expect(read(root, 'config/index.ts')).toContain('{ app, cache, charts }')
    expect(installerDefault).toBe(installer)
  })

  test('an app without a User model gets an empty metrics file', async () => {
    const root = skeleton({ user: false })
    await runInstaller(installer, { projectRoot: root })
    expect(read(root, INSTALL_PATHS.metrics)).toBe(EMPTY_METRICS_TEMPLATE)
  })

  test('is idempotent and keeps the app-owned files', async () => {
    const root = skeleton()
    await checkIdempotent(installer, { projectRoot: root })
    writeFileSync(join(root, INSTALL_PATHS.config), '// mine\n')
    await runInstaller(installer, { projectRoot: root })
    expect(read(root, INSTALL_PATHS.config)).toBe('// mine\n')
  })

  test('leaves unrecognised files alone and says what to add', async () => {
    const root = skeleton()
    writeFileSync(join(root, 'bootstrap', 'providers.ts'), 'export default loadProviders()\n')
    writeFileSync(join(root, 'config', 'index.ts'), 'export default loadConfig()\n')
    const result = await runInstaller(installer, { projectRoot: root })
    expect(read(root, 'bootstrap/providers.ts')).toBe('export default loadProviders()\n')
    expect(read(root, 'config/index.ts')).toBe('export default loadConfig()\n')
    const warnings = result.messages
      .filter((message) => message.level === 'warn')
      .map((message) => message.message)
      .join('\n')
    expect(warnings).toContain('bootstrap/providers.ts has an unexpected shape')
    expect(warnings).toContain('config/index.ts has an unexpected shape')
  })

  test('missing files: a warning, never a guess', async () => {
    const root = skeleton()
    rmSync(join(root, 'bootstrap', 'providers.ts'))
    rmSync(join(root, 'config', 'index.ts'))
    const result = await runInstaller(installer, { projectRoot: root })
    const warnings = result.messages
      .filter((message) => message.level === 'warn')
      .map((message) => message.message)
      .join('\n')
    expect(warnings).toContain('config/index.ts was not found')
    expect(warnings).toContain('Neither bootstrap/providers.ts nor strutvane.config.ts')
    // Uninstall on the same app is a no-op for the missing files.
    const undone = await runInstaller(installer, { projectRoot: root, mode: 'uninstall' })
    expect(undone.committed).toBe(true)
  })

  test('uninstall restores provider and config byte for byte and keeps the app files', async () => {
    const root = skeleton()
    await runInstaller(installer, { projectRoot: root })
    await runInstaller(installer, { projectRoot: root, mode: 'uninstall' })
    expect(read(root, 'bootstrap/providers.ts')).toBe(PROVIDERS)
    expect(read(root, 'config/index.ts')).toBe(CONFIG_INDEX)
    expect(read(root, '.env')).not.toContain('CHARTS_CACHE_TTL')
    expect(existsSync(join(root, INSTALL_PATHS.config))).toBe(true)
    expect(existsSync(join(root, INSTALL_PATHS.metrics))).toBe(true)
    expect(existsSync(join(root, INSTALL_PATHS.provider))).toBe(true)
  })

  test('a dry run writes nothing', async () => {
    const root = skeleton()
    const result = await runInstaller(installer, { projectRoot: root, dryRun: true })
    expect(result.committed).toBe(false)
    expect(existsSync(join(root, INSTALL_PATHS.config))).toBe(false)
    expect(read(root, 'bootstrap/providers.ts')).toBe(PROVIDERS)
  })
})

describe('patch', () => {
  test('adds to one-line, empty and multi-line lists, following their layout', () => {
    expect(addProvider('const providers = [ A ]\n')).toBe(
      "import chartsProvider from '../app/providers/charts.provider.ts'\nconst providers = [ A, chartsProvider ]\n",
    )
    expect(addProvider("import x from 'x'\nconst providers = []\n")).toBe(
      "import x from 'x'\nimport chartsProvider from '../app/providers/charts.provider.ts'\nconst providers = [chartsProvider]\n",
    )
    expect(addProvider('const providers = [A,]\n')).toContain('[A, chartsProvider,]')
    expect(addProvider('const providers = [\n    A,\n    B,\n]\n')).toContain(
      '[\n    A,\n    B,\n    chartsProvider,\n]',
    )
    expect(addProvider('const providers = [\n  A\n]\n')).toContain('[\n  A,\n  chartsProvider\n]')
    expect(addProvider('const providers = [\n]\n')).toContain('[\n  chartsProvider,\n]')
  })

  test('is idempotent and refuses unknown shapes', () => {
    const once = addProvider(PROVIDERS) ?? ''
    expect(addProvider(once)).toBe(once)
    expect(addProvider('export default []\n')).toBeUndefined()
    expect(addProvider('const providers = [A]\nconst providers = [B]\n')).toBeUndefined()
    const config = addConfigKey(CONFIG_INDEX) ?? ''
    expect(addConfigKey(config)).toBe(config)
    expect(addConfigKey('export default config\n')).toBeUndefined()
  })

  test('removal restores the original byte for byte, in every list shape', () => {
    for (const source of [
      PROVIDERS,
      "import x from 'x'\nconst providers = [\n  A,\n  B,\n]\n",
      "import x from 'x'\nconst providers = [\n  A\n]\n",
      "import x from 'x'\nconst providers = []\n",
      "import x from 'x'\nconst providers = [A,]\n",
    ]) {
      const added = addProvider(source) ?? ''
      expect(removeProvider(added), source).toBe(source)
    }
    const config = addConfigKey(CONFIG_INDEX) ?? ''
    expect(removeConfigKey(config)).toBe(CONFIG_INDEX)
    expect(removeConfigKey(CONFIG_INDEX)).toBe(CONFIG_INDEX)
    expect(removeProvider(PROVIDERS)).toBe(PROVIDERS)
    // Our import without a recognisable list: the import goes, the rest stays.
    expect(
      removeProvider(
        "import chartsProvider from '../app/providers/charts.provider.ts'\nexport default x\n",
      ),
    ).toBe('export default x\n')
  })
})
