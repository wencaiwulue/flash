import { afterEach, expect, mock, test } from 'bun:test'

const defaultDispatcher = { name: 'host-default' }
const assigned: unknown[] = []
class FakeProxyAgent {
  constructor(readonly options: unknown) {}
}

mock.module('undici', () => ({
  EnvHttpProxyAgent: FakeProxyAgent,
  getGlobalDispatcher: () => defaultDispatcher,
  setGlobalDispatcher: (dispatcher: unknown) => {
    assigned.push(dispatcher)
  },
}))
mock.module('../src/utils/mtls.ts', () => ({
  getMTLSAgent: () => undefined,
  getMTLSConfig: () => undefined,
  getTLSFetchOptions: () => ({}),
}))
mock.module('../src/utils/caCerts.ts', () => ({
  getCACertificates: () => undefined,
}))

const { clearProxyCache, configureGlobalAgents } = await import(
  '../src/utils/proxy.ts'
)
const originalProxy = process.env.HTTPS_PROXY

afterEach(() => {
  if (originalProxy === undefined) delete process.env.HTTPS_PROXY
  else process.env.HTTPS_PROXY = originalProxy
  clearProxyCache()
})

test('restores the host dispatcher after a query-specific proxy is removed', () => {
  process.env.HTTPS_PROXY = 'http://127.0.0.1:8080'
  configureGlobalAgents()
  expect(assigned.at(-1)).toBeInstanceOf(FakeProxyAgent)

  delete process.env.HTTPS_PROXY
  configureGlobalAgents()
  expect(assigned.at(-1)).toBe(defaultDispatcher)
})
