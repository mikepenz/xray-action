import {afterEach, beforeEach, describe, expect, test} from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
  addTrailingSlash,
  assertSecureUrl,
  describeError,
  resolveJson,
  retrieveTestFiles
} from '../src/utils.js'

describe('workspace confinement', () => {
  let root: string
  let outside: string
  const oldWorkspace = process.env['GITHUB_WORKSPACE']

  beforeEach(() => {
    const base = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'xray-test-'))
    )
    root = path.join(base, 'ws')
    outside = path.join(base, 'outside')
    fs.mkdirSync(root)
    fs.mkdirSync(outside)
    fs.writeFileSync(path.join(root, 'a.json'), '{"a":1}')
    fs.writeFileSync(path.join(outside, 'secret.json'), '{"s":1}')
    fs.writeFileSync(path.join(outside, 'r.xml'), '<testsuite/>')
    process.env['GITHUB_WORKSPACE'] = root
  })

  afterEach(() => {
    if (oldWorkspace === undefined) delete process.env['GITHUB_WORKSPACE']
    else process.env['GITHUB_WORKSPACE'] = oldWorkspace
  })

  test('resolveJson reads files within the workspace', () => {
    expect(resolveJson(root, 'a.json')).toEqual({a: 1})
  })

  test('resolveJson rejects paths escaping the workspace', () => {
    expect(() => resolveJson(root, '../outside/secret.json')).toThrow(
      /outside of GITHUB_WORKSPACE/
    )
  })

  test('resolveJson rejects symlinks escaping the workspace', () => {
    fs.symlinkSync(
      path.join(outside, 'secret.json'),
      path.join(root, 'link.json')
    )
    expect(() => resolveJson(root, 'link.json')).toThrow(
      /outside of GITHUB_WORKSPACE/
    )
  })

  test('retrieveTestFiles rejects globs matching outside the workspace', async () => {
    await expect(
      retrieveTestFiles(false, 'junit', path.join(outside, '*.xml'))
    ).rejects.toThrow(/outside of GITHUB_WORKSPACE/)
  })
})

describe('url and error helpers', () => {
  test('assertSecureUrl enforces https unless opted in', () => {
    expect(() =>
      assertSecureUrl(addTrailingSlash('http://x.example.com'), false)
    ).toThrow(/https/)
    expect(() =>
      assertSecureUrl(addTrailingSlash('http://x.example.com'), true)
    ).not.toThrow()
    expect(() =>
      assertSecureUrl(addTrailingSlash('https://x.example.com'), false)
    ).not.toThrow()
  })

  test('describeError does not leak headers or body', () => {
    const msg = describeError({
      message: 'Request failed',
      code: 'ERR_NON_2XX_3XX_RESPONSE',
      options: {headers: {authorization: 'Bearer SECRET'}},
      response: {statusCode: 401, body: 'SECRET'}
    })
    expect(msg).toBe(
      'Request failed, code: ERR_NON_2XX_3XX_RESPONSE, status: 401'
    )
    expect(msg).not.toContain('SECRET')
  })
})
