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
})
