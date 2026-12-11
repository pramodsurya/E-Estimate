const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { buildGridCraftWeb, sourceCommit, webBuildHash } = require('./build-gridcraft-web.cjs')

const root = path.resolve(__dirname, '..')
const upstream = 'storytold/gridcraft'
const appRepo = 'pramodsurya/E-Estimate'
const webDir = path.join(root, 'src', 'renderer', 'public', 'gridcraft')
const nativeDir = path.join(root, 'vendor', 'gridcraft')
const cacheDir = path.join(root, 'vendor', '.downloads', 'gridcraft')
const stageRoot = path.join(root, 'vendor', '.extract')
const cliName = 'gridcraft-cli.exe'
const isWindows = process.platform === 'win32' && process.arch === 'x64'
const tagFormat = /^v\d+\.\d+\.\d+$/
const shaFormat = /^[\da-f]{64}$/

function validatePin(pin) {
  assert(tagFormat.test(pin?.tag) && shaFormat.test(pin?.webSha256) && shaFormat.test(pin?.windowsSha256), 'Invalid GridCraft release pin')
  const commit = pin.sourceCommit ?? sourceCommit(pin.tag)
  assert(/^[\da-f]{40}$/.test(commit), 'Invalid GridCraft source commit')
  return { tag: pin.tag, webSha256: pin.webSha256, windowsSha256: pin.windowsSha256, sourceCommit: commit }
}

function curl(args, headers = []) {
  return execFileSync(isWindows ? 'curl.exe' : 'curl', [
    '--fail', '--silent', '--show-error', '--location', '--retry', '2', '--max-time', '120',
    ...headers, ...args
  ], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
}

function fetchJson(url, headers) {
  return JSON.parse(curl([url], headers))
}

function assetNames(version) {
  return { web: `gridcraft-web-${version}.zip`, windows: `gridcraft-${version}-windows-x64-portable.zip` }
}

function latestUpstreamPin() {
  const release = fetchJson(`https://api.github.com/repos/${upstream}/releases/latest`)
  assert(!release.draft && !release.prerelease && tagFormat.test(release.tag_name), 'Upstream has no published stable GridCraft version')
  const names = assetNames(release.tag_name.slice(1))
  const digest = (name) => release.assets.find((asset) => asset.name === name && asset.state === 'uploaded')?.digest?.replace(/^sha256:/, '')
  return validatePin({ tag: release.tag_name, webSha256: digest(names.web), windowsSha256: digest(names.windows) })
}

function lastAppPin() {
  const releases = fetchJson(`https://api.github.com/repos/${appRepo}/releases?per_page=10`, [
    ...(process.env.GH_TOKEN ? ['--header', `Authorization: Bearer ${process.env.GH_TOKEN}`] : [])
  ])
  for (const release of releases) {
    if (release.draft || release.prerelease || !tagFormat.test(release.tag_name)) continue
    if (!release.assets.some(({ name }) => name === 'gridcraft-release.json')) continue
    return validatePin(fetchJson(`https://github.com/${appRepo}/releases/download/${release.tag_name}/gridcraft-release.json`))
  }
}

function newer(left, right) {
  const a = left.tag.slice(1).split('.').map(Number)
  const b = right.tag.slice(1).split('.').map(Number)
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] > b[i]
  return false
}

function archive(pin, name, sha256) {
  fs.mkdirSync(cacheDir, { recursive: true })
  const file = path.join(cacheDir, `${sha256}-${name}`)
  const matches = () => fs.existsSync(file) && createHash('sha256').update(fs.readFileSync(file)).digest('hex') === sha256
  if (!matches()) {
    console.log(`Downloading GridCraft ${name}`)
    curl(['--output', file, `https://github.com/${upstream}/releases/download/${pin.tag}/${name}`])
  }
  assert(matches(), `GridCraft asset checksum mismatch for ${name}`)
  return file
}

function extract(file, directory) {
  fs.mkdirSync(directory, { recursive: true })
  const command = process.platform === 'win32' ? 'tar.exe' : 'unzip'
  const args = process.platform === 'win32' ? ['-xf', file, '-C', directory] : ['-q', file, '-d', directory]
  execFileSync(command, args, { windowsHide: true, stdio: 'inherit' })
}

function containingDirectory(dir, name) {
  if (fs.statSync(path.join(dir, name), { throwIfNoEntry: false })?.isFile()) return dir
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const found = containingDirectory(path.join(dir, entry.name), name)
    if (found) return found
  }
}

function removeOwnedDirectory(dir, owner) {
  if (!fs.existsSync(dir)) return
  const relative = path.relative(fs.realpathSync(owner), fs.realpathSync(dir))
  assert(relative && !relative.startsWith('..') && !path.isAbsolute(relative), `GridCraft directory is outside ${owner}`)
  fs.rmSync(dir, { recursive: true, force: true })
}

function readPin(file) {
  return validatePin(JSON.parse(fs.readFileSync(file, 'utf8')))
}

function matchesInstalled(dir, expected, entry, buildHash) {
  try {
    const installed = JSON.parse(fs.readFileSync(path.join(dir, 'release.json'), 'utf8'))
    return installed.sourceCommit === expected.sourceCommit &&
      JSON.stringify(validatePin(installed)) === JSON.stringify(expected) &&
      (!buildHash || installed.webBuildSha256 === buildHash) && fs.statSync(path.join(dir, entry)).isFile()
  } catch {
    return false
  }
}

function testRelease(web, native) {
  execFileSync(process.execPath, [path.join(__dirname, 'test-gridcraft-release.cjs'), web, path.join(native, cliName)], {
    cwd: root, windowsHide: true, stdio: 'inherit'
  })
}

function install(pin, { webOnly = false, smoke = false } = {}) {
  const buildHash = webBuildHash()
  const hasWeb = matchesInstalled(webDir, pin, 'index.html', buildHash)
  const hasNative = webOnly || matchesInstalled(nativeDir, pin, cliName)
  if (hasWeb && hasNative) {
    if (smoke) testRelease(webDir, nativeDir)
    console.log(`GridCraft ${pin.tag} ready`)
    return
  }
  const version = pin.tag.slice(1)
  const names = assetNames(version)
  fs.mkdirSync(stageRoot, { recursive: true })
  const stage = fs.mkdtempSync(path.join(stageRoot, 'gridcraft-'))
  try {
    const webExtract = path.join(stage, 'web')
    extract(archive(pin, names.web, pin.webSha256), webExtract)
    const officialWeb = containingDirectory(webExtract, 'index.html')
    assert(officialWeb && fs.readdirSync(officialWeb).some((name) => /\.wasm$/.test(name)), 'GridCraft web archive lacks its editor')
    const web = path.join(stage, 'web-preview')
    buildGridCraftWeb(pin, officialWeb, web, {
      download: (url, file) => curl(['--output', file, url]), fetchJson
    })

    let native
    if (!webOnly) {
      const nativeExtract = path.join(stage, 'native')
      extract(archive(pin, names.windows, pin.windowsSha256), nativeExtract)
      const portable = containingDirectory(nativeExtract, cliName)
      assert(portable, 'GridCraft Windows archive lacks the headless engine')
      native = path.join(stage, 'resource')
      fs.mkdirSync(native)
      for (const entry of fs.readdirSync(portable, { withFileTypes: true })) {
        if (entry.name !== cliName && !/^(?:licenses?|notice|attribution|fonts|ofl)(?:[._-]|$)|\.dll$/i.test(entry.name)) continue
        fs.cpSync(path.join(portable, entry.name), path.join(native, entry.name), { recursive: entry.isDirectory() })
      }
      assert(fs.readdirSync(native).some((name) => /^license/i.test(name)), 'GridCraft Windows archive lacks license notices')
    }
    if (smoke) testRelease(web, native)
    for (const [source, destination] of [[web, webDir], ...(native ? [[native, nativeDir]] : [])]) {
      const owner = path.dirname(destination)
      fs.mkdirSync(owner, { recursive: true })
      removeOwnedDirectory(destination, owner)
      fs.cpSync(source, destination, { recursive: true })
      const installed = source === web ? { ...pin, webBuildSha256: buildHash } : pin
      fs.writeFileSync(path.join(destination, 'release.json'), JSON.stringify(installed, null, 2) + '\n')
    }
    console.log(`GridCraft ${pin.tag} ready`)
  } finally {
    removeOwnedDirectory(stage, stageRoot)
  }
}

function main() {
  const upgrade = process.argv.includes('--upgrade')
  const webOnly = process.argv.includes('--web-only')
  assert(webOnly || isWindows, 'The E-Estimate GridCraft desktop bundle targets Windows x64. Use --web-only for the static editor.')
  const pinned = readPin(process.env.GRIDCRAFT_RELEASE_LOCK || path.join(__dirname, 'gridcraft-release.json'))
  if (!upgrade) {
    install(pinned, { webOnly })
    return
  }
  assert(!webOnly, 'Release upgrades require both GridCraft engines')

  let fallback = pinned
  try {
    const previous = lastAppPin()
    if (previous && newer(previous, pinned)) fallback = previous
  } catch {
    console.warn('Previous E-Estimate GridCraft pin is unavailable. Using the repository pin as fallback.')
  }
  try {
    const candidate = latestUpstreamPin()
    if (newer(candidate, fallback)) {
      install(candidate, { smoke: true })
      return
    }
  } catch (error) {
    console.warn(`GridCraft upgrade rejected. Keeping ${fallback.tag}. ${error instanceof Error ? error.message : error}`)
  }
  install(fallback, { smoke: true })
}

try {
  main()
} catch (error) {
  const detail = error.stderr?.toString().trim()
  console.error(detail || error.message)
  process.exitCode = 1
}
