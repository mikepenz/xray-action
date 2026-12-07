import * as core from '@actions/core'
import * as path from 'path'
import * as fs from 'fs'
import FormData from 'form-data'
import {tmpdir} from 'os'
import {randomBytes} from 'crypto'
import {join} from 'path'
import * as glob from '@actions/glob'
import {mergeFiles} from 'junit-report-merger'

/**
 * Constructs a temporary file, with the given extension
 */
export function tmpFile(ext: string): string {
  return join(
    tmpdir(),
    `tmp.${randomBytes(6).readUIntLE(0, 6).toString(36)}.${ext}`
  )
}

/**
 * Resolves the repository path, relatively to the GITHUB_WORKSPACE
 */
export function retrieveRepositoryPath(providedPath: string): string {
  let githubWorkspacePath = process.env['GITHUB_WORKSPACE']
  if (!githubWorkspacePath) {
    throw new Error('GITHUB_WORKSPACE not defined')
  }
  githubWorkspacePath = path.resolve(githubWorkspacePath)
  core.debug(`GITHUB_WORKSPACE = '${githubWorkspacePath}'`)

  let repositoryPath = providedPath || '.'
  repositoryPath = path.resolve(githubWorkspacePath, repositoryPath)
  core.debug(`repositoryPath = '${repositoryPath}'`)
  return repositoryPath
}

/**
 * Returns the workspace root used to confine file reads.
 * Falls back to the current working directory when GITHUB_WORKSPACE is not set (e.g. local runs/tests).
 */
function workspaceRoot(): string {
  return fs.realpathSync(path.resolve(process.env['GITHUB_WORKSPACE'] || '.'))
}

/**
 * Returns true if `target` is the same as, or located within, `root`.
 */
function isWithin(root: string, target: string): boolean {
  const rel = path.relative(root, target)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/**
 * Ensures the given (existing) file resolves, after following symlinks, to a location inside GITHUB_WORKSPACE.
 * Returns the resolved real path, or throws if the file is outside of the workspace.
 */
export function assertInWorkspace(file: string): string {
  const root = workspaceRoot()
  const real = fs.realpathSync(path.resolve(root, file))
  if (!isWithin(root, real)) {
    throw new Error(
      `Refusing to read '${file}': the file is located outside of GITHUB_WORKSPACE`
    )
  }
  return real
}

/**
 * Retrieves the json configuration specified
 */
export function resolveJson(
  githubWorkspacePath: string,
  file: string
): Object | undefined {
  if (file) {
    let real: string
    try {
      real = fs.realpathSync(path.resolve(githubWorkspacePath, file))
    } catch (error: any /* eslint-disable-line @typescript-eslint/no-explicit-any */) {
      core.error(
        `🔥 The provided json file (${file}) could not be parsed: ${error.message}`
      )
      return undefined
    }
    // throws (not caught) if the file escapes the workspace
    assertInWorkspace(real)
    try {
      return JSON.parse(fs.readFileSync(real, 'utf8'))
    } catch (error: any /* eslint-disable-line @typescript-eslint/no-explicit-any */) {
      core.error(
        `🔥 The provided json file (${file}) could not be parsed: ${error.message}`
      )
      return undefined
    }
  } else {
    return undefined
  }
}

/**
 * Describes an error without leaking request headers or bodies (as got errors contain them).
 * Only the message, code and response status code are included.
 */
export function describeError(error: unknown): string {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const e = error as any
  if (!e || typeof e !== 'object') {
    return String(e)
  }
  const parts: string[] = [String(e.message ?? 'unknown error')]
  if (e.code) parts.push(`code: ${e.code}`)
  const status = e.response?.statusCode
  if (status !== undefined) parts.push(`status: ${status}`)
  return parts.join(', ')
}

/**
 * Ensures the Xray base URL uses https, unless insecure http was explicitly allowed.
 */
export function assertSecureUrl(url: URL, allowInsecureHttp: boolean): void {
  if (url.protocol === 'https:') return
  if (url.protocol === 'http:' && allowInsecureHttp) {
    core.warning(
      '⚠️ Using insecure http for xrayBaseUrl; credentials are sent unencrypted'
    )
    return
  }
  throw new Error(
    `xrayBaseUrl must use https (got '${url.protocol}'). Set 'allowInsecureHttp: true' to explicitly allow http.`
  )
}

/**
 * Do a request with options provided.
 *
 * @param {FormData} formData - The form data to submit
 * @param {string | FormData.SubmitOptions} params - The request parameters
 * @param {number} retryLimit - Maximum number of retries (default: 2)
 * @return {Promise} a promise of request
 */
export async function doFormDataRequest(
  formData: FormData,
  params: string | FormData.SubmitOptions,
  retryLimit = 2
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<any> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const attemptRequest = async (attempt: number): Promise<any> => {
    return new Promise((resolve, reject) => {
      formData.submit(params, (err, res) => {
        if (err) {
          if (attempt < retryLimit) {
            core.warning(
              `🔄 Request failed (attempt ${attempt + 1}/${retryLimit + 1}): ${err.message}. Retrying...`
            )
            // Wait a bit before retrying (exponential backoff)
            setTimeout(
              async () => {
                try {
                  const result = await attemptRequest(attempt + 1)
                  resolve(result)
                } catch (retryError) {
                  reject(retryError)
                }
              },
              Math.pow(2, attempt) * 1000
            )
          } else {
            core.warning(
              `🔥 Request failed after ${retryLimit + 1} attempts: ${err.message}`
            )
            reject(err)
          }
        } else {
          res.setEncoding('utf8')
          let responseBody = ''

          res.on('data', chunk => {
            responseBody += chunk
          })

          res.on('end', () => {
            try {
              core.debug(`Server response: ${responseBody}`)
              resolve(JSON.parse(responseBody))
            } catch (error: any /* eslint-disable-line @typescript-eslint/no-explicit-any */) {
              if (attempt < retryLimit) {
                core.warning(
                  `🔄 Response parsing failed (attempt ${attempt + 1}/${retryLimit + 1}): ${error.message}. Retrying...`
                )
                // Wait a bit before retrying
                setTimeout(
                  async () => {
                    try {
                      const result = await attemptRequest(attempt + 1)
                      resolve(result)
                    } catch (retryError) {
                      reject(retryError)
                    }
                  },
                  Math.pow(2, attempt) * 1000
                )
              } else {
                core.warning(
                  `🔥 Server responded with error after ${retryLimit + 1} attempts (${error.message}): ${responseBody}`
                )
                reject(error)
              }
            }
          })

          res.on('error', error => {
            if (attempt < retryLimit) {
              core.warning(
                `🔄 Response error (attempt ${attempt + 1}/${retryLimit + 1}): ${error.message}. Retrying...`
              )
              setTimeout(
                async () => {
                  try {
                    const result = await attemptRequest(attempt + 1)
                    resolve(result)
                  } catch (retryError) {
                    reject(retryError)
                  }
                },
                Math.pow(2, attempt) * 1000
              )
            } else {
              core.warning(
                `🔥 Response error after ${retryLimit + 1} attempts: ${error.message}`
              )
              reject(error)
            }
          })
        }
      })
    })
  }

  return attemptRequest(0)
}

/**
 * Retrieves the test result files given the provided globber.
 * Automatically merges supported test result formats into a single file.
 */
export async function retrieveTestFiles(
  testMerge: boolean,
  testFormat: string,
  testPaths: string
): Promise<string[]> {
  // match find the test files via the globber
  const globber = await glob.create(testPaths, {
    followSymbolicLinks: false
  })
  const globbed = await globber.glob()

  // confine the matched files to the workspace (resolving symlinks)
  const files = globbed.map(f => assertInWorkspace(f))

  // merge together the test result files if requested, and more than 1 file is found
  if (files.length > 1 && testMerge) {
    // supported for junit
    if (testFormat === 'junit') {
      try {
        const tmp = tmpFile('xml')
        await mergeFiles(tmp, files)
        core.info(
          `ℹ️ Merged ${files.length} junit test reports into a single file: ${tmp}`
        )
        return [tmp]
      } catch (error: any /* eslint-disable-line @typescript-eslint/no-explicit-any */) {
        core.warning(
          `🔥 Failed to merge junit test report files: ${error.message}`
        )
      }
    } else if (testFormat === 'cucumber') {
      try {
        const tmp = tmpFile('json')
        fs.writeFileSync(tmp, mergeJsonFiles(files))
        core.info(
          `ℹ️ Merged ${files.length} cucumber test reports into a single file: ${tmp}`
        )
        return [tmp]
      } catch (error: any /* eslint-disable-line @typescript-eslint/no-explicit-any */) {
        core.warning(
          `🔥 Failed to merge cucumber test report files: ${error.message}`
        )
      }
    } else {
      core.info(
        `ℹ️ ${testFormat} does currently not support test result merging`
      )
    }
  }

  return files
}

/**
 * Merges multiple json report files together.
 * This works for `cucumber` test reports.
 *
 * Credits to:
 * https://github.com/bitcoder/cucumber-json-merge/blob/master/lib/index.js#L41-L57
 *
 * Licensed as: Apache 2.0
 * https://github.com/bitcoder/cucumber-json-merge/blob/master/LICENSE
 */
function mergeJsonFiles(files: string[]): string {
  const mergedResults: string[] = []
  for (const file of files) {
    try {
      const rawdata: string = fs.readFileSync(file, 'utf8')
      const partialResults = JSON.parse(rawdata)
      mergedResults.push(partialResults)
    } catch (err) {
      if (err instanceof SyntaxError) {
        throw new Error('Invalid JSON content')
      } else {
        throw err
      }
    }
  }
  return JSON.stringify(mergedResults.concat.apply([], mergedResults))
}

/**
 * Ensures a URL ends with a trailing slash
 *
 * @param {string} rawUrl - The URL string to process
 * @returns {URL} A URL object with a trailing slash in its pathname
 */
export function addTrailingSlash(rawUrl: string): URL {
  const url = new URL(rawUrl)
  url.pathname += url.pathname.endsWith('/') ? '' : '/'
  return new URL(url)
}
