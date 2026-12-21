/* @flow */

'use strict'

const remote = require('@electron/remote')
const electron = require('electron')
const { ipcRenderer } = electron

/*::
import type { SyncStatus, UserAlert, SyncError } from '../core/syncstate'
*/

window.onerror = (message, url, line, column, err) => {
  ipcRenderer.send('renderer-error', { message, stack: err.stack })
}

const pkg = remote.require('../package.json')
const defaults = remote.require('./js/defaults')
const { SHOW_SYNCED_FOLDERS_FLAG } = remote.require('../core/utils/flags')

const container = document.getElementById('container')

const { Elm } = require('./elm')
const elmectron = Elm.Main.init({
  node: container,
  flags: {
    hash: window.location.hash,
    defaultSyncPath: defaults.syncPath,
    locale: remote.app.locale,
    locales: {
      en: remote.require('./locales/en.json'),
      es: remote.require('./locales/es.json'),
      fr: remote.require('./locales/fr.json')
    },
    platform: remote.process.platform,
    version: pkg.version
  }
})

const errMessage = err => {
  if (!err) {
    return null
  } else if (err.code === 'ENOTFOUND') {
    return "The host can't be found"
  } else if (typeof err.message === 'string') {
    return err.message
  } else {
    return `${err}`
  }
}

elmectron.ports.confirm.subscribe(confirmation => {
  ipcRenderer.send('confirm', confirmation)
})
ipcRenderer.on('confirmation', (event, { id, confirmed }) => {
  elmectron.ports.confirmations.send([id, confirmed])
})

ipcRenderer.on('update-downloading', (event, progressObj) => {
  elmectron.ports.updateDownloading.send(progressObj)
})

ipcRenderer.on('update-error', (event, err) => {
  elmectron.ports.updateError.send(err)
})

ipcRenderer.on('registration-error', (event, err) => {
  err = errMessage(err)
  elmectron.ports.registrationError.send(err)
})
elmectron.ports.registerWithURL.subscribe(url => {
  ipcRenderer.send('register-with-url', {
    cozyUrl: url,
    location: window.location.toString().replace('#', '')
  })
})
elmectron.ports.registerWithEmail.subscribe(email => {
  ipcRenderer.send('register-with-email', {
    email: email
  })
})
ipcRenderer.on('found-oidc-login-url', (event, url) => {
  elmectron.ports.oidcLoginURL.send(url)
})
elmectron.ports.startOAuth.subscribe(url => {
  ipcRenderer.send('start-oauth', url)
})

ipcRenderer.on('folder-chosen', (event, result) => {
  elmectron.ports.folder.send(result)
})
ipcRenderer.on('folder-error', (event, err) => {
  elmectron.ports.folderError.send(err)
})
elmectron.ports.chooseFolder.subscribe(() => {
  ipcRenderer.send('choose-folder')
})

ipcRenderer.on(
  'sync-config',
  (event, address, deviceName, deviceId, capabilities, flags) => {
    const partialSyncEnabled = flags[SHOW_SYNCED_FOLDERS_FLAG]
    const flatSubdomains = capabilities.flatSubdomains
    elmectron.ports.syncConfig.send({
      address,
      deviceName,
      deviceId,
      capabilities: {
        flatSubdomains: flatSubdomains != null ? flatSubdomains : true
      },
      flags: {
        partialSyncEnabled:
          partialSyncEnabled != null ? partialSyncEnabled : true
      }
    })
  }
)
elmectron.ports.startSync.subscribe(folder => {
  ipcRenderer.send('start-sync', folder)
})

elmectron.ports.manualStartSync.subscribe(() => {
  ipcRenderer.send('manual-start-sync')
})

ipcRenderer.on('new-release-available', (event, notes, name) => {
  elmectron.ports.newRelease.send([notes, name])
})
elmectron.ports.quitAndInstall.subscribe(() => {
  ipcRenderer.send('quit-and-install')
})
elmectron.ports.gototwake.subscribe(showInWeb => {
  ipcRenderer.send('go-to-twake', showInWeb)
})
elmectron.ports.gotofolder.subscribe(showInWeb => {
  ipcRenderer.send('go-to-folder', showInWeb)
})

elmectron.ports.closeApp.subscribe(() => {
  ipcRenderer.send('close-app')
})

ipcRenderer.on('auto-launch', (event, enabled) => {
  elmectron.ports.autolaunch.send(enabled)
})
elmectron.ports.autoLauncher.subscribe(enabled => {
  ipcRenderer.send('auto-launcher', enabled)
})

ipcRenderer.on('go-to-tab', (event, tab) => {
  elmectron.ports.gototab.send(tab)
})

elmectron.ports.unlinkTwake.subscribe(() => {
  ipcRenderer.send('unlink-twake')
})

elmectron.ports.reinitializeSynchronization.subscribe(() => {
  ipcRenderer.send('reinitialize-synchronization')
})
ipcRenderer.on('reinitialization', (event, status) => {
  elmectron.ports.reinitialization.send(status)
})

elmectron.ports.openDesktopTrash.subscribe(() => {
  ipcRenderer.send('open-desktop-trash')
})
elmectron.ports.emptyDesktopTrash.subscribe(() => {
  ipcRenderer.send('empty-desktop-trash')
})
ipcRenderer.on('desktop-trash-emptied', (event, success) => {
  elmectron.ports.desktopTrashEmptied.send(success)
})
ipcRenderer.on('auto-purge', (event, enabled) => {
  elmectron.ports.autoPurge.send(enabled)
})
elmectron.ports.setAutoPurge.subscribe(enabled => {
  ipcRenderer.send('set-auto-purge', enabled)
})

ipcRenderer.on('mail-sent', (event, err) => {
  err = errMessage(err)
  elmectron.ports.mail.send(err)
})
elmectron.ports.sendMail.subscribe(body => {
  ipcRenderer.send('send-mail', body)
})

elmectron.ports.openFile.subscribe(([path, showInWeb]) => {
  ipcRenderer.send('open-file', path, showInWeb)
})

elmectron.ports.showInParent.subscribe(([path, showInWeb]) => {
  ipcRenderer.send('show-in-parent', path, showInWeb)
})

elmectron.ports.userAlertDetails.subscribe(action => {
  ipcRenderer.send('userAlertDetails', action)
})

elmectron.ports.userActionCommand.subscribe(([cmd, action]) => {
  ipcRenderer.send('userActionCommand', cmd, action)
})

ipcRenderer.on('sync-state', (
  event,
  newState /*: { status: SyncStatus, remaining: number, userAlerts: UserAlert[], errors: SyncError[] } */
) => {
  elmectron.ports.syncState.send(newState)
})

ipcRenderer.on('transfer', (event, info) => {
  elmectron.ports.transfer.send(info)
})
ipcRenderer.on('delete-file', (event, info) => {
  elmectron.ports.remove.send(info)
})

ipcRenderer.on('disk-space', (event, info) => {
  elmectron.ports.diskSpace.send(info)
})

ipcRenderer.on('show-alerts-panel', (event, visible) => {
  elmectron.ports.showAlertsPanel.send(visible)
})

// Give focus to DOM nodes
elmectron.ports.focus.subscribe(selector => {
  // We wait that the CSS transition has finished before focusing the node
  setTimeout(() => {
    const nodes = document.querySelectorAll(selector)
    if (nodes && nodes.length > 0) {
      nodes[0].focus()
    }
  }, 300)
})

elmectron.ports.showHelp.subscribe(() => {
  ipcRenderer.send('show-help')
})

elmectron.ports.selectClientCertificate.subscribe(serialNumber => {
  ipcRenderer.send('selected-client-certificate', { serialNumber })
})

ipcRenderer.on(
  'load-client-certificates',
  (event, { siteUrl, certificates }) => {
    elmectron.ports.clientCertificates.send({ siteUrl, certificates })
  }
)

// Chrome-like "inspect element" for Electron
if (process.env.WATCH === 'true' || process.env.DEBUG === 'true') {
  // eslint-disable-next-line node/no-unpublished-require
  const debugMenu = require('debug-menu')
  debugMenu.install()
  window.elmectron = elmectron
}
