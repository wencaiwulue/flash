import { afterEach, beforeEach, expect, mock, test } from 'bun:test'
import axios from 'axios'

const defaultDispatcher = { name: 'host-default' }
let currentDispatcher: unknown = defaultDispatcher
const assigned: unknown[] = []
let mtlsAgent: { name: string } | undefined
const getMTLSConfig = mock(() => undefined)
const configureGlobalMTLS = mock(() => {
  getMTLSConfig()
})

class FakeProxyAgent {
  constructor(readonly options: unknown) {}
}

mock.module('undici', () => ({
  EnvHttpProxyAgent: FakeProxyAgent,
  getGlobalDispatcher: () => currentDispatcher,
  setGlobalDispatcher: (dispatcher: unknown) => {
    currentDispatcher = dispatcher
    assigned.push(dispatcher)
  },
}))
mock.module('../src/utils/mtls.ts', () => ({
  getMTLSAgent: () => mtlsAgent,
  getMTLSConfig,
  configureGlobalMTLS,
  // Bun exposes tls options without an undici dispatcher in this branch.
  getTLSFetchOptions: () => ({}),
  getWebSocketTLSOptions: () => ({}),
  clearMTLSCache: () => {},
}))
mock.module('../src/utils/caCerts.ts', () => ({
  getCACertificates: () => undefined,
  clearCACertsCache: () => {},
}))

const {
  captureEnvironmentNetworkState,
  clearProxyCache,
  configureGlobalAgents,
  restoreEnvironmentNetworkState,
} = await import('../src/utils/proxy.ts')
const { releaseSettingsEnvironment } = await import('../src/utils/managedEnv.ts')
const { setGlobalDispatcher } = await import('undici')
const originalProxy = process.env.HTTPS_PROXY
const originalAxios = {
  proxy: axios.defaults.proxy,
  httpAgent: axios.defaults.httpAgent,
  httpsAgent: axios.defaults.httpsAgent,
}

beforeEach(() => {
  currentDispatcher = defaultDispatcher
  assigned.length = 0
  mtlsAgent = undefined
  delete process.env.HTTPS_PROXY
})

afterEach(() => {
  if (originalProxy === undefined) delete process.env.HTTPS_PROXY
  else process.env.HTTPS_PROXY = originalProxy
  axios.defaults.proxy = originalAxios.proxy
  axios.defaults.httpAgent = originalAxios.httpAgent
  axios.defaults.httpsAgent = originalAxios.httpsAgent
  currentDispatcher = defaultDispatcher
  mtlsAgent = undefined
  clearProxyCache()
})

test('restores the host dispatcher after a query-specific proxy is removed', () => {
  process.env.HTTPS_PROXY = 'http://127.0.0.1:8080'
  configureGlobalAgents()
  expect(currentDispatcher).toBeInstanceOf(FakeProxyAgent)

  delete process.env.HTTPS_PROXY
  configureGlobalAgents()
  expect(currentDispatcher).toBe(defaultDispatcher)
})

test('restores the dispatcher when host mTLS has no Bun dispatcher', () => {
  mtlsAgent = { name: 'host-mtls' }
  process.env.HTTPS_PROXY = 'http://127.0.0.1:8080'
  configureGlobalAgents()
  expect(currentDispatcher).toBeInstanceOf(FakeProxyAgent)

  delete process.env.HTTPS_PROXY
  configureGlobalAgents()
  expect(currentDispatcher).toBe(defaultDispatcher)
  expect(axios.defaults.httpsAgent).toBe(mtlsAgent)
})

test('does not overwrite a newer host dispatcher with an old saved default', () => {
  process.env.HTTPS_PROXY = 'http://127.0.0.1:8080'
  configureGlobalAgents()
  delete process.env.HTTPS_PROXY
  configureGlobalAgents()

  const newerHostDispatcher = { name: 'newer-host' }
  setGlobalDispatcher(newerHostDispatcher)
  configureGlobalAgents()
  expect(currentDispatcher).toBe(newerHostDispatcher)
})

test('captures and restores host axios defaults and dispatcher together', () => {
  const hostAgent = { name: 'host-axios-agent' }
  axios.defaults.httpsAgent = hostAgent as typeof axios.defaults.httpsAgent
  const snapshot = captureEnvironmentNetworkState()

  process.env.HTTPS_PROXY = 'http://127.0.0.1:8080'
  configureGlobalAgents()
  expect(axios.defaults.httpsAgent).not.toBe(hostAgent)
  delete process.env.HTTPS_PROXY
  configureGlobalAgents()
  restoreEnvironmentNetworkState(snapshot)

  expect(axios.defaults.httpsAgent).toBe(hostAgent)
  expect(currentDispatcher).toBe(defaultDispatcher)
})

test('preserves a dispatcher installed by the host during the lease', () => {
  const snapshot = captureEnvironmentNetworkState()
  process.env.HTTPS_PROXY = 'http://127.0.0.1:8080'
  configureGlobalAgents()
  expect(currentDispatcher).toBeInstanceOf(FakeProxyAgent)

  const hostReplacement = { name: 'host-installed-during-lease' }
  setGlobalDispatcher(hostReplacement)
  restoreEnvironmentNetworkState(snapshot)
  expect(currentDispatcher).toBe(hostReplacement)
})

test('refreshes the dispatcher baseline when reinstalling after host replacement', () => {
  const snapshot = captureEnvironmentNetworkState()
  process.env.HTTPS_PROXY = 'http://127.0.0.1:8080'
  configureGlobalAgents()
  const hostReplacement = { name: 'host-d1' }
  setGlobalDispatcher(hostReplacement)

  process.env.HTTPS_PROXY = 'http://127.0.0.1:8081'
  configureGlobalAgents()
  restoreEnvironmentNetworkState(snapshot)
  expect(currentDispatcher).toBe(hostReplacement)
})

test('preserves a host Axios agent installed during the lease', () => {
  const snapshot = captureEnvironmentNetworkState()
  process.env.HTTPS_PROXY = 'http://127.0.0.1:8080'
  configureGlobalAgents()
  const hostAgent = { name: 'host-axios-d1' }
  axios.defaults.httpsAgent = hostAgent as typeof axios.defaults.httpsAgent

  restoreEnvironmentNetworkState(snapshot)
  expect(axios.defaults.httpsAgent).toBe(hostAgent)
})

test('refreshes the Axios baseline on reconfiguration after host replacement', () => {
  const snapshot = captureEnvironmentNetworkState()
  process.env.HTTPS_PROXY = 'http://127.0.0.1:8080'
  configureGlobalAgents()
  const hostAgent = { name: 'host-axios-d1' }
  axios.defaults.httpsAgent = hostAgent as typeof axios.defaults.httpsAgent

  process.env.HTTPS_PROXY = 'http://127.0.0.1:8081'
  configureGlobalAgents()
  restoreEnvironmentNetworkState(snapshot)
  expect(axios.defaults.httpsAgent).toBe(hostAgent)
})

test('refreshes each Axios baseline field independently through release', () => {
  const originalProxyValue = { host: 'proxy-config' }
  const originalHttpAgent = { name: 'http-a0' }
  const originalHttpsAgent = { name: 'https-h0' }
  axios.defaults.proxy = originalProxyValue as typeof axios.defaults.proxy
  axios.defaults.httpAgent = originalHttpAgent as typeof axios.defaults.httpAgent
  axios.defaults.httpsAgent = originalHttpsAgent as typeof axios.defaults.httpsAgent
  const snapshot = captureEnvironmentNetworkState()

  process.env.HTTPS_PROXY = 'http://127.0.0.1:8080'
  configureGlobalAgents()
  const hostReplacement = { name: 'https-h1' }
  axios.defaults.httpsAgent = hostReplacement as typeof axios.defaults.httpsAgent
  delete process.env.HTTPS_PROXY
  releaseSettingsEnvironment(snapshot)

  expect(axios.defaults.proxy).toBe(originalProxyValue)
  expect(axios.defaults.httpAgent).toBe(originalHttpAgent)
  expect(axios.defaults.httpsAgent).toBe(hostReplacement)
})
