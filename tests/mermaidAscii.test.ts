import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  mermaidAsciiAsset,
  renderMermaidToText,
  verifyMermaidAsciiChecksum,
} from '../scripts/mermaidAscii.ts'

test('maps all supported release assets', () => {
  expect(mermaidAsciiAsset('darwin', 'arm64')).toBe('mermaid-ascii_Darwin_arm64.tar.gz')
  expect(mermaidAsciiAsset('linux', 'x64')).toBe('mermaid-ascii_Linux_x86_64.tar.gz')
  expect(mermaidAsciiAsset('win32', 'x64')).toBe('mermaid-ascii_Windows_x86_64.zip')
  expect(() => mermaidAsciiAsset('freebsd', 'x64')).toThrow('unsupported platform')
})

test('accepts only the official checksum for the selected asset', () => {
  const root = mkdtempSync(join(tmpdir(), 'mermaid-ascii-checksum-'))
  try {
    const file = join(root, 'asset')
    writeFileSync(file, 'binary')
    const sha = createHash('sha256').update('binary').digest('hex')
    expect(() => verifyMermaidAsciiChecksum(file, `${sha}  mermaid-ascii_Darwin_arm64.tar.gz`, 'mermaid-ascii_Darwin_arm64.tar.gz')).not.toThrow()
    expect(() => verifyMermaidAsciiChecksum(file, `${'0'.repeat(64)}  mermaid-ascii_Darwin_arm64.tar.gz`, 'mermaid-ascii_Darwin_arm64.tar.gz')).toThrow('checksum mismatch')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('renders through stdin and rejects renderer failures', async () => {
  const script = `#!/bin/sh\ncat >/dev/null\nprintf '┌─┐   \\n│A│  \\n└─┘\\n'\n`
  const root = mkdtempSync(join(tmpdir(), 'mermaid-ascii-render-'))
  try {
    const binary = join(root, 'renderer')
    writeFileSync(binary, script, { mode: 0o755 })
    expect(await renderMermaidToText('flowchart TD\nA --> B', binary)).toBe('┌─┐\n│A│\n└─┘')
    const failing = join(root, 'failing')
    writeFileSync(failing, '#!/bin/sh\necho broken >&2\nexit 9\n', { mode: 0o755 })
    await expect(renderMermaidToText('flowchart TD\nA --> B', failing)).rejects.toThrow('renderer exited 9')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
