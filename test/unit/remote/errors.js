/* eslint-env mocha */
/* @flow */

const should = require('should')

const { LocalFsError } = require('../../../core/local/errors')
const { FetchError } = require('../../../core/remote/cozy')
const remoteErrors = require('../../../core/remote/errors')

const makeError = (message /*: string */, code /*: ?string */) => {
  const err = (new Error(message) /*: Error & { code?: string } */)
  if (code) err.code = code
  return err
}

describe('Remote.wrapError', () => {
  it('returns an UnreachableCozy error for net::ERR_NETWORKD_CHANGED errors', () => {
    should(
      remoteErrors.wrapError(
        makeError('Failed request, reason: net::ERR_NETWORKD_CHANGED')
      )
    ).have.property('code', remoteErrors.UNREACHABLE_COZY_CODE)
  })

  it('returns an UnreachableCozy error for mid-transfer network errors', () => {
    const interruptedErrors = [
      makeError('read ECONNRESET', 'ECONNRESET'),
      makeError(
        'request to https://instance.twake.app failed, reason: read ECONNRESET'
      ),
      makeError('request timed out', 'ETIMEDOUT'),
      makeError('HTTP/2 stream failure', 'ERR_HTTP2_PROTOCOL_ERROR'),
      makeError('mojo result is not ok')
    ]

    for (const interruptedError of interruptedErrors) {
      should(remoteErrors.wrapError(interruptedError)).have.property(
        'code',
        remoteErrors.UNREACHABLE_COZY_CODE
      )
    }
  })

  it('keeps non-network errors as UnknownRemoteError', () => {
    should(
      remoteErrors.wrapError(makeError('Cannot read property of undefined'))
    ).have.property('code', remoteErrors.UNKNOWN_REMOTE_ERROR_CODE)
  })

  it('keeps local file system errors as UnknownRemoteError', () => {
    should(
      remoteErrors.wrapError(
        new LocalFsError(makeError('read ECONNRESET', 'ECONNRESET'))
      )
    ).have.property('code', remoteErrors.UNKNOWN_REMOTE_ERROR_CODE)
  })

  it('returns an already classified RemoteError as-is', () => {
    const err = new remoteErrors.RemoteError({
      code: remoteErrors.USER_ACTION_REQUIRED_CODE,
      message: 'Payment required',
      err: makeError('read ECONNRESET', 'ECONNRESET')
    })

    should(remoteErrors.wrapError(err)).be.equal(err)
  })

  describe('with a 451 response', () => {
    const blockedErr = (code /*: string */, detail /*: string */) =>
      new FetchError(
        { status: 451 },
        {
          errors: [
            {
              status: '451',
              title: 'Unavailable For Legal Reasons',
              code,
              detail
            }
          ]
        }
      )

    it('returns an AntivirusBlocked error with the virus of an infected file', () => {
      should(
        remoteErrors.wrapError(
          blockedErr(
            'antivirus_blocked',
            "Action 'download' is blocked for files with antivirus status 'infected' (detected: Eicar-Test-Signature)"
          )
        )
      ).have.properties({
        code: remoteErrors.ANTIVIRUS_BLOCKED_CODE,
        antivirus: {
          action: 'download',
          status: 'infected',
          virusName: 'Eicar-Test-Signature'
        }
      })
    })

    it('returns an AntivirusBlocked error for a file being scanned', () => {
      should(
        remoteErrors.wrapError(
          blockedErr(
            'antivirus_blocked',
            "Action 'download' is blocked for files with antivirus status 'pending'"
          )
        )
      ).have.properties({
        code: remoteErrors.ANTIVIRUS_BLOCKED_CODE,
        antivirus: { action: 'download', status: 'pending', virusName: null }
      })
    })

    it('returns an AntivirusBlocked error for a blocked deletion', () => {
      should(
        remoteErrors.wrapError(
          blockedErr(
            'antivirus_blocked',
            "Action 'delete' is blocked for files with antivirus status 'infected'"
          )
        )
      ).have.properties({
        code: remoteErrors.ANTIVIRUS_BLOCKED_CODE,
        antivirus: { action: 'delete', status: 'infected', virusName: null }
      })
    })

    it('returns an AntivirusBlocked error without details when they cannot be read', () => {
      should(
        remoteErrors.wrapError(
          blockedErr('antivirus_blocked', 'Blocked by the antivirus')
        )
      ).have.properties({
        code: remoteErrors.ANTIVIRUS_BLOCKED_CODE,
        antivirus: { action: null, status: null, virusName: null }
      })
    })

    it('returns an UnknownInvalidDataError for another 451 error', () => {
      should(
        remoteErrors.wrapError(blockedErr('other_reason', 'Blocked'))
      ).have.property('code', remoteErrors.UNKNOWN_INVALID_DATA_ERROR_CODE)
    })
  })
})

describe('Remote.isRetryableNetworkError', () => {
  it('returns true for transient network errors', () => {
    const transientErrors = [
      makeError('Failed request, reason: net::ERR_NETWORK_CHANGED'),
      makeError('read ECONNRESET', 'ECONNRESET'),
      makeError('request failed, reason: read ECONNRESET'),
      makeError('HTTP/2 stream failure', 'ERR_HTTP2_PROTOCOL_ERROR'),
      makeError('mojo result is not ok')
    ]

    for (const transientError of transientErrors) {
      should(remoteErrors.isRetryableNetworkError(transientError)).be.true()
    }
  })

  it('matches interruption signatures as whole words only', () => {
    should(
      remoteErrors.isRetryableNetworkError(
        makeError('read ECONNRESET from peer')
      )
    ).be.true()
    should(
      remoteErrors.isRetryableNetworkError(makeError('failure: EPIPE (socket)'))
    ).be.true()

    should(
      remoteErrors.isRetryableNetworkError(
        makeError('cannot resolve EPIPEFILE')
      )
    ).be.false()
    should(
      remoteErrors.isRetryableNetworkError(makeError('some unrelated failure'))
    ).be.false()
  })

  it('returns false for disconnection and non-network errors', () => {
    const nonRetryableErrors = [
      makeError('Failed request, reason: net::ERR_INTERNET_DISCONNECTED'),
      makeError('Failed request, reason: net::ERR_PROXY_CONNECTION_FAILED'),
      makeError('Cannot read property of undefined')
    ]

    for (const nonRetryableError of nonRetryableErrors) {
      should(remoteErrors.isRetryableNetworkError(nonRetryableError)).be.false()
    }
  })

  it('returns false for local file system errors', () => {
    const localErrors = [
      new LocalFsError(makeError('read ECONNRESET', 'ECONNRESET')),
      new LocalFsError(makeError('failed to copy file', 'EPERM'))
    ]

    for (const localError of localErrors) {
      should(remoteErrors.isRetryableNetworkError(localError)).be.false()
    }
  })
})
