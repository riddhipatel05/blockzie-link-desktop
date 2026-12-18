/* eslint-disable no-console */
const {app, BrowserWindow, nativeImage, dialog} = require('electron');
const electron = require('electron');

const path = require('path');
const os = require('os');
const {execFile} = require('child_process');
const fs = require('fs');
const compareVersions = require('compare-versions');
const del = require('del');
const WebSocket = require('ws');

const OpenBlockLink = require('openblock-link');
const OpenblockResourceServer = require('openblock-resource');
const {
    ensureExternalResources,
    reinstallExternalResources,
    checkExternalResourcesUpdate,
    upgradeExternalResources
} = require('./external-resources');
const LinkResources = require('./link-resources');
const ProgressBar = require('electron-progressbar');

const formatMessage = require('format-message');
const locales = require('openblock-l10n/locales/link-desktop-msgs');
const osLocale = require('os-locale');

const {productName, version} = require('../package.json');

const {JSONStorage} = require('node-localstorage');
const nodeStorage = new JSONStorage(app.getPath('userData'));

const Menu = electron.Menu;
const Tray = electron.Tray;

let mainWindow;
let appTray;
let locale = osLocale.sync();
let resourceServer;
let resourcePath;
let dataPath;
let linkResources;
let userResourcesPath;
let makeTrayMenu = () => {};

const showOperationFailedMessageBox = err => {
    dialog.showMessageBox({
        type: 'error',
        buttons: ['Ok'],
        message: formatMessage({
            id: 'index.messageBox.operationFailed',
            default: 'Operation failed',
            description: 'Prompt for operation failed'
        }),
        detail: err
    });
};

const handleClickLanguage = l => {
    locale = l;
    formatMessage.setup({
        locale: locale,
        translations: locales
    });

    appTray.setContextMenu(Menu.buildFromTemplate(makeTrayMenu(locale)));
};


const formatSize = bytes => `${(bytes / (1024 * 1024)).toFixed(0)} MB`;

/**
 * Download and install the accepted updates, then restart.
 * Tools and firmware are downloaded first: until they are complete nothing in use is changed,
 * so cancelling is safe. External resources, the smallest, are replaced last.
 * @param {?object} externalUpdate - update from checkExternalResourcesUpdate, or null.
 * @param {Array} linkUpdates - updates from linkResources.checkForUpdates.
 */
const installUpdates = (externalUpdate, linkUpdates) => {
    let cancelled = false;
    const total = linkUpdates.reduce((sum, u) => sum + u.size, 0) + (externalUpdate ? externalUpdate.size : 0);
    const progressBar = new ProgressBar({
        indeterminate: false,
        maxValue: 100,
        title: formatMessage({
            id: 'index.messageBox.upgrading',
            default: 'Upgrading',
            description: 'Tile for upgrade progress bar message box'
        }),
        text: formatMessage({
            id: 'index.messageBox.downloading',
            default: 'Downloading',
            description: 'Prompt for in downloading porgress'
        }),
        detail: formatMessage({
            id: 'index.messageBox.updatesUpgradingTip',
            default: 'Downloading the updates. Blockzie Link keeps working meanwhile ' +
                'and will restart when the download is complete.',
            description: 'Tips while updates are downloaded'
        }),
        browserWindow: {closable: true}
    });
    progressBar.on('aborted', () => {
        cancelled = true;
    });

    const show = (label, phase, received) => {
        if (cancelled || progressBar.isCompleted()) return;
        progressBar.value = Math.min(total ? Math.floor((received / total) * 100) : 0, 99);
        progressBar.detail = phase === 'downloading' ?
            `${label}: ${formatSize(received)} / ${formatSize(total)}` :
            `${label}: ${formatMessage({
                id: 'index.messageBox.extracting',
                default: 'Extracting',
                description: 'Prompt while downloaded files are extracted'
            })}...`;
    };

    let received = 0;
    const isCancelled = () => cancelled;
    const downloadLink = linkUpdates.length && linkResources ?
        linkResources.download(linkUpdates, state => {
            received = state.received;
            show(state.label, state.phase, state.received);
        }, isCancelled) :
        Promise.resolve();

    downloadLink
        .then(() => {
            if (!externalUpdate) return;
            const start = linkUpdates.reduce((sum, u) => sum + u.size, 0);
            received = start;
            return upgradeExternalResources(userResourcesPath, externalUpdate,
                state => show(externalUpdate.label, state.phase, received),
                bytes => {
                    received = start + bytes;
                    show(externalUpdate.label, 'downloading', received);
                },
                isCancelled);
        })
        .then(() => {
            if (!progressBar.isCompleted()) progressBar.setCompleted();
            app.relaunch();
            app.exit();
        })
        .catch(err => {
            if (!progressBar.isCompleted()) progressBar.close();
            if (!err.cancelled) showOperationFailedMessageBox(String(err.message || err));
        });
};

/**
 * Check external resources, tools and firmware together and offer every update in one popup.
 * @param {boolean} manual - true when the user asked for the check.
 * @returns {Promise} resolves when the check (not the download) is over.
 */
const checkUpdates = manual => {
    // External resources cannot be checked when their files could not be prepared at startup.
    const externalCheck = resourceServer && userResourcesPath ?
        checkExternalResourcesUpdate(userResourcesPath)
            .then(update => ({update, error: null}))
            .catch(err => ({update: null, error: `External resources: ${err.message || err}`})) :
        Promise.resolve({update: null, error: null});
    const linkCheck = linkResources ?
        linkResources.checkForUpdates()
            .catch(err => ({updates: [], errors: [`Tools/firmware: ${err.message || err}`]})) :
        Promise.resolve({updates: [], errors: []});

    return Promise.all([externalCheck, linkCheck]).then(([external, link]) => {
        const errors = (external.error ? [external.error] : []).concat(link.errors);
        if (errors.length) {
            console.warn(`Update check failed: ${errors.join('; ')}`);
            if (manual) showOperationFailedMessageBox(errors.join('\n'));
        }

        const updates = (external.update ? [external.update] : []).concat(link.updates);
        if (updates.length === 0) {
            if (manual && errors.length === 0) {
                dialog.showMessageBox({
                    type: 'info',
                    buttons: ['Ok'],
                    message: formatMessage({
                        id: 'index.messageBox.alreadyLatest',
                        default: 'Already latest',
                        description: 'Prompt for already latest'
                    }),
                    detail: formatMessage({
                        id: 'index.messageBox.allAlreadyLatestTips',
                        default: 'External resources, tools and firmware are already latest.',
                        description: 'Prompt for everything is already latest'
                    })
                });
            }
            return;
        }

        const lines = updates.map(u =>
            `${u.label}: ${u.current || '?'} → ${u.latest} (${formatSize(u.size)})`);
        const notes = updates.filter(u => u.notes.trim())
            .map(u => `\n${u.label} ${u.latest}:\n${u.notes.trim()}`);
        const rev = dialog.showMessageBoxSync({
            type: 'question',
            buttons: [
                formatMessage({
                    id: 'index.messageBox.upgradeLater',
                    default: 'Upgrade later',
                    description: 'Label in bottom to upgrade later'
                }),
                formatMessage({
                    id: 'index.messageBox.upgradeAndRestart',
                    default: 'Upgrade and restart',
                    description: 'Label in bottom to upgrade and restart'
                })
            ],
            defaultId: 1,
            message: formatMessage({
                id: 'index.messageBox.newVersionDetected',
                default: 'New version detected',
                description: 'Label for new external resources, tools or firmware detected'
            }),
            // Use 100 spaces to prevent the message box from being collapsed under windows.
            detail: `${' '.repeat(100)}\n${lines.join('\n')}\n${notes.join('\n')}`
        });
        if (rev === 1) installUpdates(external.update, link.updates);
    });
};

const handleClickCheckUpdate = () => {
    appTray.setContextMenu(Menu.buildFromTemplate(makeTrayMenu(locale, true)));
    checkUpdates(true).then(() => {
        appTray.setContextMenu(Menu.buildFromTemplate(makeTrayMenu(locale, false)));
    });
};

makeTrayMenu = (l, checkingUpdate = false) => [
    {
        label: formatMessage({
            id: 'index.menu.setLanguage',
            default: 'set language',
            description: 'Lable in menu item to set language'
        }),
        submenu: [
            {
                label: 'English',
                type: 'radio',
                click: () => handleClickLanguage('en'),
                checked: l === 'en'
            },
            {
                label: '简体中文',
                type: 'radio',
                click: () => handleClickLanguage('zh-cn'),
                checked: l === 'zh-cn'
            }
        ]
    },
    {
        type: 'separator'
    },
    {
        label: checkingUpdate ? formatMessage({
            id: 'index.menu.checkingUpdate',
            default: 'checking for update...',
            description: 'Menu item to prompt checking for update'
        }) : formatMessage({
            id: 'index.menu.checkUpdate',
            default: 'check update',
            description: 'Menu item to check update'
        }),
        enabled: !checkingUpdate,
        click: () => handleClickCheckUpdate()
    },
    {
        label: formatMessage({
            id: 'index.menu.learCacheAndRestart',
            default: 'clear cache and restart',
            description: 'Menu item to clear cache and restart'
        }),
        click: () => {
            del.sync(dataPath, {force: true});
            app.relaunch();
            app.exit();
        }
    },
    {
        type: 'separator'
    },
    {
        label: formatMessage({
            id: 'index.menu.installDiver',
            default: 'install driver',
            description: 'Menu item to install driver'
        }),
        click: () => {
            const driverPath = linkResources ? linkResources.driversPath() : path.join(resourcePath, 'drivers');
            if ((os.platform() === 'win32') && (os.arch() === 'x64')) {
                execFile('install_x64.bat', [], {cwd: driverPath});
            } else if ((os.platform() === 'win32') && (os.arch() === 'ia32')) {
                execFile('install_x86.bat', [], {cwd: driverPath});
            }
        }
    },
    {
        type: 'separator'
    },
    {
        label: formatMessage({
            id: 'index.menu.exit',
            default: 'exit',
            description: 'Menu item to exit'
        }),
        click: () => {
            appTray.destroy();
            mainWindow.destroy();
        }
    }
];

const devToolKey = ((process.platform === 'darwin') ?
    { // macOS: command+option+i
        alt: true, // option
        control: false,
        meta: true, // command
        shift: false,
        code: 'KeyI'
    } : { // Windows: control+shift+i
        alt: false,
        control: true,
        meta: false, // Windows key
        shift: true,
        code: 'KeyI'
    }
);

const createWindow = () => {
    mainWindow = new BrowserWindow({
        icon: path.join(__dirname, './icon/BlockzieDesktop.ico'),
        width: 400,
        height: 400,
        center: true,
        resizable: false,
        fullscreenable: false,
        webPreferences: {
            nodeIntegration: true,
            enableRemoteModule: true
        }
    });

    mainWindow.loadFile('./src/index.html');
    mainWindow.setMenu(null);

    if (locale === 'zh-CN') {
        locale = 'zh-cn';
    } else if (locale === 'zh-TW') {
        locale = 'zh-tw';
    }
    formatMessage.setup({
        locale: locale,
        translations: locales
    });

    const webContents = mainWindow.webContents;
    webContents.on('before-input-event', (event, input) => {
        if (input.code === devToolKey.code &&
            input.alt === devToolKey.alt &&
            input.control === devToolKey.control &&
            input.meta === devToolKey.meta &&
            input.shift === devToolKey.shift &&
            input.type === 'keyDown' &&
            !input.isAutoRepeat &&
            !input.isComposing) {
            event.preventDefault();
            webContents.openDevTools({mode: 'detach', activate: true});
        }
    });

    // generate product information.
    webContents.once('dom-ready', () => {
        const electronVersion = process.versions['electron'.toLowerCase()];
        const chromeVersion = process.versions['chrome'.toLowerCase()];
        mainWindow.webContents.executeJavaScript(
            `document.getElementById("product-name").innerHTML = "${productName}";
            document.getElementById("product-version").innerHTML = "Version ${version}";
            document.getElementById("electron-version").innerHTML = "Electron ${electronVersion}";
            document.getElementById("chrome-version").innerHTML = "Chrome ${chromeVersion}";`
        );
    });

    const userDataPath = electron.app.getPath('userData');
    dataPath = path.join(userDataPath, 'Data');
    const appPath = app.getAppPath();
    const appVersion = app.getVersion();

    // if current version is newer then cache log, delet the data cache dir and write the
    // new version into the cache file.
    const oldVersion = nodeStorage.getItem('version');
    if (oldVersion) {
        if (compareVersions.compare(appVersion, oldVersion, '>')) {
            if (fs.existsSync(dataPath)) {
                del.sync([dataPath], {force: true});
            }
            nodeStorage.setItem('version', appVersion);
        }
    } else {
        nodeStorage.setItem('version', appVersion);
    }

    if (appPath.search(/app.asar/g) === -1) {
        resourcePath = path.join(appPath);
    } else {
        resourcePath = path.join(appPath, '../');
    }

    // start link server
    // Updated tools/firmware live outside Data, which is wiped by "clear cache" and app upgrades.
    let toolsPath = path.join(resourcePath, 'tools');
    try {
        linkResources = new LinkResources(resourcePath, path.join(userDataPath, 'LinkResources'));
        toolsPath = linkResources.prepare();
    } catch (err) {
        console.error(`Could not prepare tools/firmware updates, using the installed ones: ${err}`);
    }
    const link = new OpenBlockLink(dataPath, toolsPath);
    link.listen();

    // start resource server
    // Make sure the user copy of external-resources is complete before the resource server
    // reads it (see external-resources.js), and rebuild it if the server still fails.
    userResourcesPath = path.join(dataPath, 'external-resources');
    const installedResourcesPath = path.join(resourcePath, 'external-resources');
    try {
        ensureExternalResources(userResourcesPath, installedResourcesPath);
    } catch (err) {
        console.error(`Could not check external resources: ${err}`);
    }

    const startResourceServer = () => {
        const server = new OpenblockResourceServer(dataPath, installedResourcesPath);
        server.listen();
        return server;
    };
    try {
        resourceServer = startResourceServer();
    } catch (err) {
        console.error(`Resource server failed to start, reinstalling external resources: ${err}`);
        try {
            reinstallExternalResources(userResourcesPath, installedResourcesPath);
            resourceServer = startResourceServer();
        } catch (retryErr) {
            // Keep the serial link running and tell the user what to do instead of a raw JS error.
            resourceServer = null;
            console.error(`Resource server still failed: ${retryErr}`);
            dialog.showErrorBox('Blockzie Link',
                'Blockzie Link could not prepare its extension files, so sensor extensions ' +
                'will not appear.\n\nPlease check that the disk is not full, allow Blockzie Link ' +
                'in your antivirus, and then restart Blockzie Link.\n\n' +
                `Details: ${retryErr.message}`);
        }
    }

    const wss = new WebSocket.Server({ port: 8765 });

    wss.on('connection', function connection(ws) {
        const version = app.getVersion();
        console.log(`React connected to Blockzie Link ${version}`);

        ws.send(JSON.stringify({
            type: "VERSION",
            version: version
        }));
    });

    appTray = new Tray(nativeImage.createFromPath(path.join(__dirname, './icon/BlockzieDesktop.ico')));
    appTray.setToolTip('Blockzie Link');
    appTray.setContextMenu(Menu.buildFromTemplate(makeTrayMenu(locale)));

    appTray.on('click', () => {
        mainWindow.show();
    });

    mainWindow.on('close', event => {
        mainWindow.hide();
        event.preventDefault();
    });

    mainWindow.on('closed', () => {
        mainWindow = null;
    });
};

const gotTheLock = app.requestSingleInstanceLock();
if (gotTheLock) {
    app.on('second-instance', () => {
        // Someone tried to run a second instance, we should focus our window.
        if (mainWindow) {
            if (mainWindow.isMinimized()) mainWindow.restore();
            mainWindow.focus();
            mainWindow.show();
        }
    });
    app.on('ready', () => {
        createWindow();
        checkUpdates(false);
    });
} else {
    app.quit();
}

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
        app.quit();
    }
});

app.on('activate', () => {
    if (mainWindow === null) {
        createWindow();
    }
});
