// The electron-builder configuration of the QA environment (build.sh): the release one, unpacked (target dir),
// unsigned, not published. QA_PLATFORM=windows packages the Windows app from Linux: the native modules are those
// build.sh compiled in the Windows VM (natives.ps1), put in node_modules before packaging; nothing is rebuilt and
// the executable is not edited (rcedit would need wine).
const base = require('../../electron-builder-config.js')

const windows = process.env.QA_PLATFORM === 'windows'
const exclusions = windows
  ? [
      '!node_modules/**/prebuilds/darwin-*/**',
      '!node_modules/**/prebuilds/linux-*/**',
      '!node_modules/**/prebuilds/android-*/**'
    ]
  : [
      '!node_modules/**/prebuilds/darwin-*/**',
      '!node_modules/**/prebuilds/android-*/**',
      '!node_modules/@gyselroth/windows-fsstat/**'
    ]

module.exports = {
  ...base,
  files: [...base.files.filter(f => !f.startsWith('!')), ...exclusions],
  forceCodeSigning: false,
  npmRebuild: false,
  publish: null,
  // the afterPack hook swaps the Linux launcher, by the platform it runs on: not for the Windows package
  afterPack: windows ? null : base.afterPack,
  afterSign: null,
  win: {
    ...base.win,
    target: [{ target: 'dir', arch: ['x64'] }],
    sign: null,
    signAndEditExecutable: false
  },
  linux: { ...base.linux, target: [{ target: 'dir', arch: ['x64'] }] }
}
