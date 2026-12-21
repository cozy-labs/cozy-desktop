/* eslint-env mocha */
/* @flow */

const path = require('path')

const fse = require('fs-extra')
// $FlowFixMe `original-fs` is provided by Electron
const originalFs = require('original-fs') // eslint-disable-line node/no-missing-require
const should = require('should')
const sinon = require('sinon')

const desktopTrash = require('../../../core/local/desktop_trash')
const configHelpers = require('../../support/helpers/config')
const { onPlatforms } = require('../../support/helpers/platform')

describe('core/local/desktop_trash', () => {
  let trashPath, outsidePath

  beforeEach('instanciate config', configHelpers.createConfig)
  beforeEach(function() {
    trashPath = this.config.trashPath
    outsidePath = path.join(this.syncPath, 'outside')
  })
  afterEach('clean config directory', configHelpers.cleanConfig)

  describe('empty', () => {
    it('deletes the whole content but keeps the trash itself', async () => {
      await fse.outputFile(path.join(trashPath, 'dated', 'dir', 'file'), 'a')
      await fse.outputFile(path.join(trashPath, 'dated', '.hidden'), 'b')
      await fse.outputFile(path.join(trashPath, 'other-file'), 'c')

      await desktopTrash.empty(trashPath)

      should(await fse.readdir(trashPath)).be.empty()
    })

    it('does nothing when the trash does not exist', async () => {
      await desktopTrash.empty(trashPath)

      should(await fse.pathExists(trashPath)).be.false()
    })

    it('deletes Electron archives', async () => {
      const archive = path.join(trashPath, 'dated', 'app', 'app.asar')
      await fse.ensureDir(path.dirname(archive))
      originalFs.copyFileSync(
        path.join(
          // $FlowFixMe `resourcesPath` is provided by Electron
          process.resourcesPath,
          'default_app.asar'
        ),
        archive
      )

      await desktopTrash.empty(trashPath)

      should(await fse.readdir(trashPath)).be.empty()
    })

    it('deletes what it can when a document cannot be deleted', async () => {
      await fse.outputFile(path.join(trashPath, 'a', 'file'), 'a')
      await fse.outputFile(path.join(trashPath, 'locked', 'file'), 'b')
      await fse.outputFile(path.join(trashPath, 'z', 'file'), 'c')
      const rm = originalFs.promises.rm
      const stub = sinon
        .stub(originalFs.promises, 'rm')
        .callsFake(async (fullpath, options) => {
          if (path.basename(fullpath) === 'locked') throw new Error('EBUSY')
          return rm(fullpath, options)
        })

      try {
        await should(desktopTrash.empty(trashPath)).be.rejectedWith('EBUSY')
      } finally {
        stub.restore()
      }

      should(await fse.readdir(trashPath)).deepEqual(['locked'])
    })

    onPlatforms(['linux', 'darwin'], () => {
      it('does not follow the links it contains', async () => {
        await fse.outputFile(path.join(outsidePath, 'file'), 'kept')
        await fse.ensureDir(path.join(trashPath, 'dated'))
        await fse.symlink(outsidePath, path.join(trashPath, 'dated', 'link'))

        await desktopTrash.empty(trashPath)

        should(await fse.readdir(trashPath)).be.empty()
        should(await fse.readdir(outsidePath)).deepEqual(['file'])
      })

      it('refuses to empty the target of a link', async () => {
        await fse.outputFile(path.join(outsidePath, 'file'), 'kept')
        await fse.symlink(outsidePath, trashPath)

        await should(desktopTrash.empty(trashPath)).be.rejectedWith(
          /not a directory/
        )

        should(await fse.readdir(outsidePath)).deepEqual(['file'])
      })
    })
  })

  const DAY = 24 * 60 * 60 * 1000
  const makeEntry = async date => {
    await fse.ensureDir(trashPath)
    const entry = await fse.mkdtemp(
      path.join(trashPath, desktopTrash.entryPrefix(date))
    )
    await fse.outputFile(path.join(entry, 'file'), 'content')
    return path.basename(entry)
  }

  describe('purge', () => {
    const now = new Date('2026-12-21T10:01:03.332Z')

    it('only deletes documents trashed more than 30 days ago', async () => {
      await makeEntry(new Date(now.getTime() - 30 * DAY - 1))
      const kept = [
        await makeEntry(new Date(now.getTime() - 30 * DAY)),
        await makeEntry(now),
        await makeEntry(new Date(now.getTime() + 60 * DAY))
      ]

      await desktopTrash.purge(trashPath, now)

      should((await fse.readdir(trashPath)).sort()).deepEqual(kept)
    })

    it('keeps entries we did not create', async () => {
      const names = [
        '2020-01-01',
        '2020-01-01T10_01_03.332Z-eU31xR.bak',
        '2020-99-99T10_01_03.332Z-eU31xR',
        'document'
      ]
      for (const name of names) await fse.ensureDir(path.join(trashPath, name))

      await desktopTrash.purge(trashPath, now)

      should((await fse.readdir(trashPath)).sort()).deepEqual(names)
    })
  })

  describe('autoPurge', () => {
    beforeEach(() => makeEntry(new Date(Date.now() - 31 * DAY)))

    it('does nothing when it is disabled', async function() {
      await desktopTrash.autoPurge(this.config)

      should(await fse.readdir(trashPath)).have.length(1)
    })

    it('deletes old documents when it is enabled', async function() {
      this.config.autoPurgeDesktopTrash = true

      await desktopTrash.autoPurge(this.config)

      should(await fse.readdir(trashPath)).be.empty()
    })

    it('never rejects', async function() {
      this.config.autoPurgeDesktopTrash = true
      await fse.remove(trashPath)
      await fse.outputFile(trashPath, 'not a directory')

      await should(desktopTrash.autoPurge(this.config)).be.fulfilled()
    })
  })
})
