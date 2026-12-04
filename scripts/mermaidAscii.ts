import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

export const MERMAID_ASCII_VERSION = '1.6.2'
const RELEASE_ROOT = `https://github.com/AlexanderGrooff/mermaid-ascii/releases/download/${MERMAID_ASCII_VERSION}`

export function mermaidAsciiAsset(platform: string, arch: string): string {
  const names: Record<string, string> = {
    darwin: 'Darwin', linux: 'Linux', win32: 'Windows',
  }
  const architectures: Record<string, string> = {
    arm64: 'arm64', x64: 'x86_64', ia32: 'i386',
  }
  const os = names[platform]
  const cpu = architectures[arch]
  if (!os || !cpu) throw new Error(`unsupported platform: ${platform}/${arch}`)
  return `mermaid-ascii_${os}_${cpu}.${platform === 'win32' ? 'zip' : 'tar.gz'}`
}

export function verifyMermaidAsciiChecksum(
  assetPath: string,
  checksums: string,
  assetName: string,
): void {
  const expected = checksums.split('\n')
    .map(line => line.trim().split(/\s+/))
    .find(parts => parts.at(-1)?.replace(/^\.\//, '') === assetName)?.[0]
  if (!expected) throw new Error(`checksum not found for ${assetName}`)
  const actual = createHash('sha256').update(readFileSync(assetPath)).digest('hex')
  if (actual !== expected) throw new Error(`checksum mismatch for ${assetName}`)
}

async function download(url: string): Promise<Uint8Array> {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`download failed ${response.status}: ${url}`)
  return new Uint8Array(await response.arrayBuffer())
}

export async function resolveMermaidAscii(cwd = process.cwd()): Promise<string> {
  if (process.env.MERMAID_ASCII_BIN) return resolve(process.env.MERMAID_ASCII_BIN)
  const assetName = mermaidAsciiAsset(process.platform, process.arch)
  const directory = join(cwd, 'node_modules', '.cache', 'flash', 'mermaid-ascii', MERMAID_ASCII_VERSION, `${process.platform}-${process.arch}`)
  const executable = join(directory, process.platform === 'win32' ? 'mermaid-ascii.exe' : 'mermaid-ascii')
  if (existsSync(executable)) return executable
  mkdirSync(directory, { recursive: true })
  const [asset, checksumBytes] = await Promise.all([
    download(`${RELEASE_ROOT}/${assetName}`),
    download(`${RELEASE_ROOT}/mermaid-ascii_${MERMAID_ASCII_VERSION}_checksums.txt`),
  ])
  const checksums = new TextDecoder().decode(checksumBytes)
  const archive = join(directory, assetName)
  await Bun.write(archive, asset)
  verifyMermaidAsciiChecksum(archive, checksums, assetName)
  const result = Bun.spawnSync({
    cmd: assetName.endsWith('.zip')
      ? ['powershell', '-NoProfile', '-Command', `Expand-Archive -Force -LiteralPath '${archive}' -DestinationPath '${directory}'`]
      : ['tar', '-xzf', archive, '-C', directory],
    stdout: 'pipe', stderr: 'pipe',
  })
  if (result.exitCode !== 0) throw new Error(`extract failed: ${result.stderr}`)
  if (!existsSync(executable)) throw new Error(`release did not contain ${executable}`)
  if (process.platform !== 'win32') chmodSync(executable, 0o755)
  return executable
}

// 紧凑布局参数：默认 paddingY=5/paddingX=5 会在节点间留 5 行/列空白，
// 与手写文本图的密度差距过大；2 行/4 列接近原有纯文本排版。
const COMPACT_PADDING = ['-y', '2', '-x', '4']

export async function renderMermaidToText(source: string, binary?: string): Promise<string> {
  const executable = binary ?? await resolveMermaidAscii()
  const child = Bun.spawn({
    cmd: [executable, ...COMPACT_PADDING], stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
  })
  child.stdin.write(source)
  child.stdin.end()
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ])
  if (exitCode !== 0) throw new Error(`renderer exited ${exitCode}: ${stderr.trim()}`)
  const output = stdout.replace(/\r\n/g, '\n')
    .split('\n').map(line => line.trimEnd()).join('\n').trim()
  if (!output) throw new Error('renderer produced empty output')
  return output
}
