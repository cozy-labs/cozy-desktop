/* eslint-env mocha */

const { execFileSync } = require('child_process')
const os = require('os')
const path = require('path')

const fse = require('fs-extra')
const should = require('should')

const { onPlatform } = require('../support/helpers/platform')

const LAUNCHER_SCRIPT = path.join(__dirname, '../../build/launcher-script.sh')
const USERNS_CLONE = '/proc/sys/kernel/unprivileged_userns_clone'
const APPARMOR_RESTRICTION =
  '/proc/sys/kernel/apparmor_restrict_unprivileged_userns'
const APPARMOR_LABEL = '/proc/self/attr/current'

const writeExecutable = (filePath, content) =>
  fse.outputFileSync(filePath, `#!/usr/bin/env bash\n${content}\n`, {
    mode: 0o755
  })

onPlatform('linux', () => {
  describe('build/launcher-script.sh', () => {
    let dir

    beforeEach(() => {
      dir = fse.mkdtempSync(path.join(os.tmpdir(), 'launcher-script-'))

      fse.copySync(LAUNCHER_SCRIPT, path.join(dir, 'app/twakedesktop'))
      writeExecutable(
        path.join(dir, 'app/twakedesktop-bin'),
        'printf "%s\\n" "sandbox=$TWAKE_DESKTOP_SANDBOX" "$@"'
      )
      // Skip the declaration of the Cozy Note MIME type
      fse.outputFileSync(
        path.join(
          dir,
          'home/.local/share/mime/packages/vnd.cozy.note+markdown.xml'
        ),
        ''
      )
    })

    afterEach(() => {
      fse.removeSync(dir)
    })

    // Run the launcher with a fake `cat`, which only knows the given files
    const launch = (files, { args = [], env = {} } = {}) => {
      const cases = Object.entries(files).map(
        ([file, content]) => `'${file}') echo '${content}' ;;`
      )
      writeExecutable(
        path.join(dir, 'bin/cat'),
        `case "$1" in\n${cases.join('\n')}\n*) exit 1 ;;\nesac`
      )

      const output = execFileSync(
        'bash',
        [path.join(dir, 'app/twakedesktop'), ...args],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            ...env,
            HOME: path.join(dir, 'home'),
            PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`
          }
        }
      )
      const [sandbox, ...appArgs] = output.replace(/\n$/, '').split('\n')
      return { sandbox: sandbox.replace('sandbox=', ''), args: appArgs }
    }

    it('keeps the sandbox when user namespaces are not restricted', () => {
      should(launch({})).deepEqual({ sandbox: '', args: [''] })
      should(
        launch({
          [USERNS_CLONE]: '1',
          [APPARMOR_RESTRICTION]: '0',
          [APPARMOR_LABEL]: 'unconfined'
        })
      ).deepEqual({ sandbox: '', args: [''] })
    })

    it('disables the sandbox when the kernel disables user namespaces', () => {
      should(launch({ [USERNS_CLONE]: '0' })).deepEqual({
        sandbox: '',
        args: ['--no-sandbox']
      })
    })

    it('disables the sandbox and tells the app when AppArmor blocks it', () => {
      should(
        launch({
          [USERNS_CLONE]: '1',
          [APPARMOR_RESTRICTION]: '1',
          [APPARMOR_LABEL]: 'unconfined'
        })
      ).deepEqual({ sandbox: 'blocked', args: ['--no-sandbox'] })
    })

    it('keeps the sandbox when the AppImage has an AppArmor profile', () => {
      should(
        launch(
          {
            [APPARMOR_RESTRICTION]: '1',
            [APPARMOR_LABEL]: 'twake-desktop (unconfined)'
          },
          { env: { TWAKE_DESKTOP_SANDBOX: 'blocked' } }
        )
      ).deepEqual({ sandbox: '', args: [''] })
    })

    it('passes its arguments to the app after the sandbox one', () => {
      const args = ['--isHidden', '/tmp/my note.cozy-note']

      should(launch({}, { args }).args).deepEqual(['', ...args])
      should(launch({ [USERNS_CLONE]: '0' }, { args }).args).deepEqual([
        '--no-sandbox',
        ...args
      ])
    })
  })
})
