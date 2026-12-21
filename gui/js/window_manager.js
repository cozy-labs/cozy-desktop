/** Base implementation for all windows.
 *
 * @module gui/js/window_manager
 */

const path = require('path')

const { app, BrowserWindow, ipcMain, shell } = require('electron')
const _ = require('lodash')

const capabilities = require('../../core/utils/capabilities')
const flags = require('../../core/utils/flags')
const { logger } = require('../../core/utils/logger')

const ELMSTARTUP = 400

/*::
export type WindowBanner = {
  level: string,
  title: string,
  details: string
}
*/

module.exports = class WindowManager {
  constructor(desktop) {
    this.win = null
    this.desktop = desktop
    this.log = logger({
      component: 'GUI/' + this.windowOptions().title
    })

    let handlers = this.ipcEvents()
    Object.keys(handlers).forEach(name => {
      if (!handlers[name]) {
        throw new Error('undefined handler for event ' + name)
      }
      ipcMain.on(name, handlers[name].bind(this))
    })
    ipcMain.on('renderer-error', (event, err) => {
      // Sender can be a WebContents instance not yet attached to this.win, so
      // we compare the title from browserWindowOptions:
      if (
        _.get(event, 'sender.browserWindowOptions.title') ===
        this.windowOptions().title
      ) {
        this.log.error(err.message, { err, sentry: true })
      }
    })
  }

  /* abtract */
  windowOptions() {
    throw new Error('extend WindowManager before using')
  }

  /* abtract */
  ipcEvents() {
    throw new Error('extend WindowManager before using')
  }

  makesAppVisible() {
    return true
  }

  async show() {
    if (!this.win) await this.create()
    this.log.trace('show')

    // devTools
    if (process.env.WATCH === 'true' || process.env.DEBUG === 'true') {
      this.showDevTools()
    }

    this.win.show()

    return Promise.resolve(this.win)
  }

  showDevTools() {
    if (!this.win || this.win.webContents.isDestroyed()) return

    if (!this.devtools) {
      this.devtools = new BrowserWindow({ show: false })
      this.devtools.on('closed', () => {
        this.win.webContents.closeDevTools()
        this.devtools = null
      })
      this.win.webContents.setDevToolsWebContents(this.devtools.webContents)
    }

    this.win.on('hide', () => this.hideDevTools())
    this.win.on('closed', () => this.hideDevTools())

    this.win.webContents.openDevTools({ mode: 'detach' })
    this.devtools.show()
  }

  hideDevTools() {
    if (this.devtools) {
      this.devtools.hide()

      if (this.win) this.win.webContents.closeDevTools()
    }
  }

  hide() {
    if (this.win) {
      this.log.trace('hide')
      this.win.close()
    }
    this.win = null
  }

  shown() {
    return this.win != null
  }

  focus() {
    if (!this.win) return

    if (this.win.isMinimized()) this.win.restore()

    return this.win.focus()
  }

  // Bring the window to the front when another application (typically the
  // browser during the OAuth flow) currently owns the focus.
  //
  // `BrowserWindow#focus()` never steals the focus from another application,
  // and the OS doesn't activate us when the login completes in the browser,
  // so we have to ask for the focus explicitly.
  //
  // XXX: on Wayland (e.g. GNOME), no application can take the focus by
  // itself: activating a window requires an activation token handed over by
  // the focused application or a launcher, which a background callback
  // cannot provide. All we can do there is ask politely and hope the user
  // comes back to us; on macOS and Windows this actually does the job.
  stealFocus() {
    if (!this.win) return

    if (this.win.isMinimized()) this.win.restore()

    app.focus({ steal: true })
    this.win.show()
    return this.win.focus()
  }

  reload() {
    if (this.win) {
      this.log.trace('reload')
      this.win.reload()
    }
  }

  send(...args) {
    this.win && this.win.webContents && this.win.webContents.send(...args)
  }

  on(event, handler) {
    this.win && this.win.on(event, handler)
  }

  once(event, handler) {
    this.win && this.win.once(event, handler)
  }

  async sendSyncConfig() {
    if (this.desktop) {
      const { cozyUrl, deviceName, deviceId } = this.desktop.config
      this.send(
        'sync-config',
        cozyUrl,
        deviceName,
        deviceId,
        await capabilities(this.desktop.config),
        await flags.all(this.desktop.config)
      )
    } else {
      this.log.warn(
        'could not send sync config data to window as `desktop` attribute is missing'
      )
    }
  }

  hash() {
    return ''
  }

  centerOnScreen(wantedWidth, wantedHeight) {
    try {
      this.win.setSize(wantedWidth, wantedHeight, true)
      this.win.center()
    } catch (err) {
      this.log.warn('Failed to centerOnScreen', {
        err,
        wantedWidth,
        wantedHeight
      })
    }
  }

  create() {
    this.log.trace('create')
    const opts = {
      indexPath: path.resolve(__dirname, '..', 'index.html'),
      ...this.windowOptions()
    }
    opts.webPreferences = {
      ...opts.webPreferences,
      nodeIntegration: true,
      contextIsolation: false,
      enableRemoteModule: true
    }
    // https://github.com/AppImage/AppImageKit/wiki/Bundling-Electron-apps
    if (process.platform === 'linux') {
      opts.icon = path.join(__dirname, '../images/icon.png')
    }
    this.win = new BrowserWindow({
      autoHideMenuBar: true,
      show: false,
      ...opts
    })
    this.win.on('unresponsive', () => {
      this.log.warn('Web page is unresponsive')
    })
    this.win.on('responsive', () => {
      this.log.warn('Web page is responsive again')
    })
    this.win.webContents.on(
      'did-fail-load',
      (event, errorCode, errorDescription, url, isMainFrame) => {
        const err = new Error(errorDescription)
        err.code = errorCode
        this.log.error(
          { err, url, isMainFrame, sentry: true },
          'failed loading window content'
        )
      }
    )
    this.centerOnScreen(opts.width, opts.height)

    // openExternalLinks
    this.win.webContents.on('will-navigate', (event, url) => {
      if (
        url.startsWith('http') &&
        !url.match('/auth/authorize') &&
        !url.match('/auth/twofactor')
      ) {
        event.preventDefault()
        shell.openExternal(url)
      }
    })

    // noMenu
    this.win.setMenu(null)
    this.win.setAutoHideMenuBar(true)

    // Most windows (e.g. onboarding, help...) make the app visible in macOS
    // dock (and cmd+tab) by default. App is hidden when windows is closed to
    // allow per-window visibility.
    if (process.platform === 'darwin' && this.makesAppVisible()) {
      app.dock.show()
      const showTime = Date.now()
      this.win.on('closed', () => {
        const hideTime = Date.now()
        setTimeout(() => {
          app.dock.hide()
        }, 1000 - (hideTime - showTime))
      })
    }

    // dont keep  hidden windows objects
    this.win.on('closed', () => {
      this.win = null
    })

    const windowCreated = new Promise(resolve => {
      if (opts.show === false) {
        resolve(this.win)
      } else {
        this.win.webContents.on('dom-ready', () => {
          setTimeout(() => {
            this.win.show()
            resolve(this.win)
          }, ELMSTARTUP)
        })
      }
    }).catch(err =>
      this.log.error('failed showing window', { err, sentry: true })
    )

    this.loaded = this.win.loadURL(`file://${opts.indexPath}${this.hash()}`)

    return windowCreated
  }
}
