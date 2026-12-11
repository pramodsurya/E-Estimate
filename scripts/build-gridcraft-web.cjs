const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { gunzipSync } = require('node:zlib')

const PATCH = path.join(__dirname, 'gridcraft-master-page.patch')
const REPO = 'storytold/gridcraft'
const isWindows = process.platform === 'win32'
const cache = path.join(process.env.LOCALAPPDATA || process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'e-estimate', 'gridcraft-build')
const target = path.join(cache, 'target')
const tar = isWindows ? 'tar.exe' : 'tar'

function sha256(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

function webBuildHash() {
  return createHash('sha256').update(fs.readFileSync(PATCH)).update(fs.readFileSync(__filename)).digest('hex')
}

function sourceCommit(tag) {
  const ref = `refs/tags/${tag}`
  const refs = execFileSync('git', ['ls-remote', `https://github.com/${REPO}`, ref, `${ref}^{}`], {
    encoding: 'utf8', windowsHide: true, timeout: 60_000
  }).trim().split(/\r?\n/)
  return (refs.find((entry) => entry.endsWith(`${ref}^{}`)) ?? refs[0]).split(/\s+/)[0]
}

function extract(file, directory, strip = false) {
  fs.mkdirSync(directory, { recursive: true })
  execFileSync(tar, ['-xzf', file, '-C', directory, ...(strip ? ['--strip-components=1'] : [])], { windowsHide: true, stdio: 'inherit' })
}

function resetSource(directory) {
  const relative = path.relative(fs.realpathSync(cache), fs.realpathSync(directory))
  assert(/^gridcraft-\d+\.\d+\.\d+$/.test(relative), 'Unexpected GridCraft source directory')
  fs.rmSync(directory, { recursive: true, force: true })
}

function patchedSource(pin, download) {
  const archive = path.join(cache, `${pin.tag}-source.tar.gz`)
  const commitInArchive = () => {
    try {
      const header = gunzipSync(fs.readFileSync(archive)).subarray(0, 1024)
      return execFileSync('git', ['get-tar-commit-id'], { input: header, encoding: 'utf8', windowsHide: true }).trim()
    } catch {
      return ''
    }
  }
  if (commitInArchive() !== pin.sourceCommit) download(`https://codeload.github.com/${REPO}/tar.gz/${pin.sourceCommit}`, archive)
  assert(commitInArchive() === pin.sourceCommit, `GridCraft source archive does not match ${pin.sourceCommit}`)
  const directory = path.join(cache, `gridcraft-${pin.tag.slice(1)}`)
  const sourceMarker = path.join(directory, '.eestimate-gridcraft-source')
  if (fs.existsSync(sourceMarker) && fs.readFileSync(sourceMarker, 'utf8') !== pin.sourceCommit) resetSource(directory)
  if (!fs.existsSync(path.join(directory, 'Cargo.lock'))) extract(archive, directory, true)

  const apply = (...args) => execFileSync('git', ['-c', 'core.autocrlf=false', 'apply', ...args, PATCH], {
    cwd: directory, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
  })
  try {
    apply('--check', '--reverse')
  } catch {
    try {
      apply('--check')
    } catch {
      resetSource(directory)
      extract(archive, directory, true)
    }
    apply()
  }
  fs.writeFileSync(sourceMarker, pin.sourceCommit)
  return directory
}

function bindgen(directory, download, fetchJson) {
  const lock = fs.readFileSync(path.join(directory, 'Cargo.lock'), 'utf8')
  const version = /\[\[package\]\]\s+name = "wasm-bindgen"\s+version = "(\d+\.\d+\.\d+)"/.exec(lock)?.[1]
  assert(version, 'GridCraft does not pin its wasm-bindgen version')
  const arch = { x64: 'x86_64', arm64: 'aarch64' }[process.arch]
  const platform = { win32: 'pc-windows-msvc', linux: 'unknown-linux-musl', darwin: 'apple-darwin' }[process.platform]
  assert(arch && platform, 'No packaged wasm-bindgen for this build platform')
  const asset = `wasm-bindgen-${version}-${arch}-${platform}`
  const command = path.join(cache, asset, isWindows ? 'wasm-bindgen.exe' : 'wasm-bindgen')
  if (!fs.existsSync(command)) {
    const archive = path.join(cache, `${asset}.tar.gz`)
    const release = fetchJson(`https://api.github.com/repos/wasm-bindgen/wasm-bindgen/releases/tags/${version}`)
    const digest = release.assets?.find(({ name }) => name === `${asset}.tar.gz`)?.digest?.replace(/^sha256:/, '')
    assert(/^[\da-f]{64}$/.test(digest), `Missing checksum for ${asset}`)
    if (!fs.existsSync(archive) || sha256(archive) !== digest) {
      download(`https://github.com/wasm-bindgen/wasm-bindgen/releases/download/${version}/${asset}.tar.gz`, archive)
    }
    assert(sha256(archive) === digest, `Checksum mismatch for ${asset}`)
    extract(archive, cache)
  }
  assert(fs.existsSync(command), `Missing executable for ${asset}`)
  return command
}

function buildGridCraftWeb(pin, officialWeb, output, { download, fetchJson }) {
  fs.mkdirSync(cache, { recursive: true })
  const directory = patchedSource(pin, download)
  const wasmBindgen = bindgen(directory, download, fetchJson)
  execFileSync('cargo', ['build', '--release', '--locked', '--target', 'wasm32-unknown-unknown', '--package', 'gridcraft-web'], {
    cwd: directory, windowsHide: true, stdio: 'inherit', env: {
      ...process.env,
      CARGO_TARGET_DIR: target,
      CARGO_NET_GIT_FETCH_WITH_CLI: 'true',
      CARGO_PROFILE_RELEASE_LTO: 'false',
      CARGO_PROFILE_RELEASE_OPT_LEVEL: '2'
    }
  })
  fs.mkdirSync(output, { recursive: true })
  const name = `gridcraft-web-${pin.sourceCommit.slice(0, 8)}-${webBuildHash().slice(0, 8)}`
  execFileSync(wasmBindgen, [path.join(target, 'wasm32-unknown-unknown', 'release', 'gridcraft-web.wasm'), '--target', 'web', '--no-typescript', '--remove-name-section', '--out-dir', output, '--out-name', name], {
    windowsHide: true, stdio: 'inherit'
  })
  for (const entry of fs.readdirSync(officialWeb, { withFileTypes: true })) {
    if (!entry.isFile() || /^(?:index\.html|gridcraft-web.*\.(?:wasm|js))$/.test(entry.name)) continue
    fs.copyFileSync(path.join(officialWeb, entry.name), path.join(output, entry.name))
  }
  const source = fs.readFileSync(path.join(directory, 'apps', 'gridcraft-web', 'index.html'), 'utf8')
  const icon = fs.readdirSync(output).find((name) => /^gridcraft-.*\.ico$/.test(name))
  const html = source.replace(/<link data-trunk rel="icon"[^>]*>/, icon ? `<link rel="icon" href="./${icon}">` : '')
    .replace(/<link data-trunk rel="rust"[^>]*>/, `<script type="module">import init, { stage_measurement, take_measurement } from "./${name}.js"; window.gridcraftWorkbook = { stage: stage_measurement, take: take_measurement }; await init();</script>`)
  assert(html.includes(`./${name}.js`), 'Could not install the GridCraft web loader')
  fs.writeFileSync(path.join(output, 'index.html'), html)
  fs.writeFileSync(path.join(output, 'E-Estimate.txt'), 'E-Estimate manages the measurement editor’s print settings and page breaks. The bundled headless engine is the upstream release.\n')
}

module.exports = { buildGridCraftWeb, sourceCommit, webBuildHash }
