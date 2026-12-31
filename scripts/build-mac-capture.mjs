// 在 macOS (Apple Silicon) 上将 scripts/mac-capture.m 编译为 resources/mac/liblavacapture.dylib。
// Windows / Linux 下传入 --if-mac 时静默跳过。
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

export function buildMacCapture({ ifMac = false, arch = 'arm64' } = {}) {
  if (process.platform !== 'darwin') {
    if (ifMac) return null
    throw new Error('build-mac-capture 只能在 macOS 上运行')
  }
  const srcFile = join(root, 'scripts', 'mac-capture.m')
  const outDir = join(root, 'resources', 'mac')
  const outFile = join(outDir, 'liblavacapture.dylib')
  const scratchDir = join(root, '.scratch')
  const stampFile = join(scratchDir, `liblavacapture-${arch}.sha256`)

  const args = [
    '-dynamiclib',
    '-O3',
    '-fobjc-arc',
    '-Wall',
    '-Wextra',
    '-arch',
    arch,
    '-mmacosx-version-min=13.0',
    '-weak_framework',
    'ScreenCaptureKit',
    '-framework',
    'CoreGraphics',
    '-framework',
    'CoreFoundation',
    '-framework',
    'CoreVideo',
    '-framework',
    'Foundation',
    '-framework',
    'Accelerate',
    '-install_name',
    '@rpath/liblavacapture.dylib',
    srcFile
  ]
  const digest = createHash('sha256')
    .update(readFileSync(srcFile))
    .update('\0')
    .update(args.join(' '))
    .digest('hex')

  if (existsSync(outFile) && existsSync(stampFile) && readFileSync(stampFile, 'utf8').trim() === digest) {
    console.log('✓ macOS 原生无光标截图库 liblavacapture.dylib 已是最新')
    return outFile
  }

  mkdirSync(outDir, { recursive: true })
  mkdirSync(scratchDir, { recursive: true })
  const tmpFile = `${outFile}.tmp-${process.pid}`
  rmSync(tmpFile, { force: true })
  try {
    const useXcrun = existsSync('/usr/bin/xcrun')
    execFileSync(useXcrun ? '/usr/bin/xcrun' : 'clang', useXcrun ? ['clang', ...args, '-o', tmpFile] : [...args, '-o', tmpFile], {
      stdio: 'inherit'
    })
    chmodSync(tmpFile, 0o755)
    renameSync(tmpFile, outFile)
    writeFileSync(stampFile, `${digest}\n`)
    console.log(`✓ 已编译 macOS 原生无光标截图库 (${arch}) -> resources/mac/liblavacapture.dylib`)
    return outFile
  } catch (err) {
    rmSync(tmpFile, { force: true })
    throw err
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const ifMac = process.argv.includes('--if-mac')
  const archArg = process.argv.slice(2).find((a) => !a.startsWith('-')) || 'arm64'
  buildMacCapture({ ifMac, arch: archArg })
}
