/* eslint-env mocha */

const path = require('path')

const fse = require('fs-extra')
const LevelDOWN = require('leveldown')
const should = require('should')
const sinon = require('sinon')

const { Pouch } = require('../../../core/pouch')
const { RETRY_DELAYS } = require('../../../core/pouch/leveldown')
const configHelpers = require('../../support/helpers/config')
const pouchHelpers = require('../../support/helpers/pouch')

const renameError = reason =>
  new Error(`IO error: RenameFile db/000002.dbtmp db/CURRENT: ${reason}\r\n`)

describe('retryingLevelDOWN', function() {
  let open, realOpen, realSetTimeout

  beforeEach('instanciate config', configHelpers.createConfig)
  beforeEach('stub LevelDB and skip retry delays', () => {
    realOpen = LevelDOWN.prototype._open
    open = sinon.stub(LevelDOWN.prototype, '_open').callsFake(realOpen)
    realSetTimeout = global.setTimeout
    sinon
      .stub(global, 'setTimeout')
      .callsFake((fn, delay, ...args) =>
        realSetTimeout(fn, RETRY_DELAYS.includes(delay) ? 0 : delay, ...args)
      )
  })
  afterEach('restore stubs', () => sinon.restore())
  afterEach('clean pouch', pouchHelpers.cleanDatabase)
  afterEach('clean config directory', configHelpers.cleanConfig)

  const failOpening = (err, { times = Infinity, only = () => true } = {}) => {
    let failures = 0
    open.callsFake(function(options, callback) {
      if (failures < times && only(this.location)) {
        failures++
        process.nextTick(callback, err)
      } else {
        realOpen.call(this, options, callback)
      }
    })
  }

  for (const reason of ['Access is denied.', 'Accès refusé.']) {
    it(`retries when a rename fails with "${reason}"`, async function() {
      failOpening(renameError(reason), { times: 2 })

      this.pouch = new Pouch(this.config)
      await this.pouch.addAllViews()

      should(open.callCount).equal(3)
      should(await this.pouch.db.get('_design/byPath')).have.property('views')
    })
  }

  it('gives up after the last retry', async function() {
    failOpening(renameError('Access is denied.'))

    this.pouch = new Pouch(this.config)
    await should(this.pouch.addAllViews()).be.rejectedWith(/RenameFile/)

    should(open.callCount).equal(RETRY_DELAYS.length + 1)
  })

  const failOpeningInSequence = errors => {
    open.callsFake(function(options, callback) {
      const err = errors.shift()
      if (err) process.nextTick(callback, err)
      else realOpen.call(this, options, callback)
    })
  }

  it('retries when any file is locked', async function() {
    failOpeningInSequence([
      new Error('IO error: LockFile db/LOCK: Access is denied.\r\n'),
      renameError('Access is denied.'),
      new Error('IO error: db/000002.dbtmp: Access is denied.\r\n')
    ])

    this.pouch = new Pouch(this.config)
    await this.pouch.addAllViews()

    should(open.callCount).equal(4)
  })

  it('stops retrying when the database is corrupt', async function() {
    failOpeningInSequence([
      renameError('Access is denied.'),
      new Error('Corruption: missing files')
    ])

    this.pouch = new Pouch(this.config)
    await should(this.pouch.addAllViews()).be.rejectedWith(/Corruption/)

    should(open.callCount).equal(2)
  })

  it('does not retry when the database is corrupt', async function() {
    failOpening(new Error('Corruption: missing files'))

    this.pouch = new Pouch(this.config)
    await should(this.pouch.addAllViews()).be.rejectedWith(/Corruption/)

    should(open.callCount).equal(1)
  })

  it('retries to open the databases of views', async function() {
    const isView = location => location.includes('-mrview-')
    failOpening(renameError('Access is denied.'), { times: 1, only: isView })

    this.pouch = new Pouch(this.config)
    await this.pouch.addAllViews()
    should(await this.pouch.byRemoteIdMaybe('missing')).be.undefined()

    const viewOpenings = open.thisValues.filter(db => isView(db.location))
    should(viewOpenings).have.length(2)
  })

  it('deletes the files of destroyed databases', async function() {
    const currentFile = path.join(this.config.dbPath, 'CURRENT')
    this.pouch = new Pouch(this.config)
    await this.pouch.addAllViews()
    should(fse.existsSync(currentFile)).be.true()

    await this.pouch.db.destroy()

    should(fse.existsSync(currentFile)).be.false()
    this.pouch = null
  })

  it('retries to destroy databases with locked files', async function() {
    const currentFile = path.join(this.config.dbPath, 'CURRENT')
    const lockError = new Error(
      'IO error: LockFile db/LOCK: Access is denied.\r\n'
    )
    const destroy = sinon.stub(LevelDOWN, 'destroy').callThrough()
    destroy.onFirstCall().yieldsAsync(lockError)
    destroy.onSecondCall().yieldsAsync(lockError)

    // No views so that only one database is destroyed
    this.pouch = new Pouch(this.config)
    await this.pouch.db.info()
    await this.pouch.db.destroy()

    should(destroy.callCount).equal(3)
    should(fse.existsSync(currentFile)).be.false()
    this.pouch = null
  })

  it('gives up destroying databases after the last retry', async function() {
    this.pouch = new Pouch(this.config)
    await this.pouch.db.info()

    const destroy = sinon
      .stub(LevelDOWN, 'destroy')
      .yieldsAsync(new Error('IO error: LockFile db/LOCK: Access is denied.'))
    await should(this.pouch.db.destroy()).be.rejectedWith(/LockFile/)

    should(destroy.callCount).equal(RETRY_DELAYS.length + 1)
    // PouchDB never answers when destroying the same instance again. The files
    // are deleted with the config directory.
    this.pouch = null
  })

  it('opens databases created with the default backend', async function() {
    const PouchDB = require('pouchdb')
    fse.ensureDirSync(path.dirname(this.config.dbPath))
    const db = new PouchDB(this.config.dbPath)
    await db.put({ _id: 'existing' })
    await db.close()

    this.pouch = new Pouch(this.config)

    should(await this.pouch.db.get('existing')).have.property('_id', 'existing')
  })
})
