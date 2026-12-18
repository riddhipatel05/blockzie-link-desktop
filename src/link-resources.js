/* eslint-disable no-console */
/**
 * Update support for the "tools" (Arduino CLI, Python...) and "firmwares" folders.
 *
 * The installer ships both folders inside the app's resources directory, which normal users
 * cannot write to. Updates are therefore installed into a separate, writable folder
 * (`<userData>/LinkResources`) and the link server is pointed at that folder instead.
 *
 * openblock-link finds firmware relative to the tools folder (`<tools>/Arduino/../../firmwares`),
 * so tools and firmwares must always be siblings. When only one of them has been updated, the
 * other one is linked (a directory junction on Windows) to the copy shipped with the installer.
 *
 * Updates are downloaded into `<root>/.pending/<name>` while the app is running and only moved
 * into place at the next start, before the link server uses any file in them.
 */
const fs = require('fs');
const os = require('os');
const dns = require('dns');
const https = require('https');
const path = require('path');
const {execFile} = require('child_process');
const {promisify} = require('util');
const fetch = require('node-fetch');
const compareVersions = require('compare-versions');
const extractZip = promisify(require('extract-zip'));
const rimraf = require('rimraf');
const sevenZip = require('7zip-bin');
const {repositories, selectToolsAssets, selectDriverAssets} = require('./github-sources');

const VERSION_FILE = 'version.json';
const DOWNLOAD_ATTEMPTS = 5;

const COMPONENTS = [
    {
        name: 'tools',
        label: 'Tools',
        repository: repositories.tools,
        selectAssets: assets => selectToolsAssets(assets, os.platform(), process.arch),
        sibling: true
    },
    {
        name: 'firmwares',
        label: 'Firmware',
        repository: repositories.firmwares,
        selectAssets: assets => assets,
        sibling: true
    },
    {
        // Used by "install driver" in the tray menu; not by the link server.
        name: 'drivers',
        label: 'Drivers',
        repository: repositories.drivers,
        selectAssets: assets => selectDriverAssets(assets, os.platform(), process.arch)
    }
];

// Tools and firmwares must be siblings (see the top of this file).
const SIBLINGS = COMPONENTS.filter(component => component.sibling);

class CancelledError extends Error {
    constructor () {
        super('Update cancelled');
        this.cancelled = true;
    }
}

const normalizeVersion = version => String(version || '').trim()
    .replace(/^v/i, '');

const isValidVersion = version => {
    try {
        return compareVersions.validate(version);
    } catch (e) {
        return false;
    }
};

const lstatOrNull = p => {
    try {
        return fs.lstatSync(p);
    } catch (e) {
        return null;
    }
};

const isRealDirectory = p => {
    const stat = lstatOrNull(p);
    return Boolean(stat && stat.isDirectory() && !stat.isSymbolicLink());
};

const isLink = p => {
    const stat = lstatOrNull(p);
    return Boolean(stat && stat.isSymbolicLink());
};

/**
 * Remove a file, folder or link. A link (or junction) is removed on its own: the folder it
 * points to (the installer's copy) is never touched.
 * @param {string} p - path to remove.
 */
const removePath = p => {
    const stat = lstatOrNull(p);
    if (!stat) return;
    if (stat.isSymbolicLink()) {
        try {
            fs.unlinkSync(p);
        } catch (e) {
            fs.rmdirSync(p);
        }
        return;
    }
    rimraf.sync(p, {glob: false});
};

const readVersion = dir => {
    try {
        const info = JSON.parse(fs.readFileSync(path.join(dir, VERSION_FILE), 'utf8'));
        const version = normalizeVersion(info.version);
        return isValidVersion(version) ? version : null;
    } catch (e) {
        return null;
    }
};

const writeVersion = (dir, version) => {
    fs.writeFileSync(path.join(dir, VERSION_FILE), JSON.stringify({version}));
};

// Some networks cannot reach one of GitHub's CDN addresses. Node always uses the first DNS
// answer, so every retry would hit the same dead address: use a different one per attempt.
// The answers are sorted because DNS servers rotate their order between lookups.
const agentForAttempt = attempt => new https.Agent({
    lookup (hostname, options, callback) {
        dns.lookup(hostname, {all: true, family: 4}, (err, addresses) => {
            if (err) return callback(err);
            const sorted = addresses.slice().sort((a, b) => a.address.localeCompare(b.address));
            const picked = sorted[attempt % sorted.length];
            if (options && options.all) return callback(null, [picked]);
            callback(null, picked.address, picked.family);
        });
    }
});

const sevenZipPath = () => {
    // 7za must be run from app.asar.unpacked: executables inside app.asar cannot be started.
    const bin = sevenZip.path7za;
    return bin.replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
};

const extract7z = (archive, dest) => new Promise((resolve, reject) => {
    execFile(sevenZipPath(), ['x', archive, `-o${dest}`, '-y'], {maxBuffer: 64 * 1024 * 1024}, err => {
        if (err) return reject(new Error(`Could not extract ${path.basename(archive)}: ${err.message}`));
        resolve();
    });
});

class LinkResources {
    /**
     * @param {string} resourcePath - folder holding the installer's tools and firmwares.
     * @param {string} root - writable folder for updated copies.
     */
    constructor (resourcePath, root) {
        this._resourcePath = resourcePath;
        this._root = root;
        this._pendingRoot = path.join(root, '.pending');
        this._stagingRoot = path.join(root, '.staging');
    }

    bundledDir (name) {
        return path.join(this._resourcePath, name);
    }

    updatedDir (name) {
        return path.join(this._root, name);
    }

    /**
     * The version currently in use for a component.
     * @param {string} name - component name.
     * @returns {?string} version, or null when it is unknown.
     */
    currentVersion (name) {
        if (isRealDirectory(this.updatedDir(name))) {
            const version = readVersion(this.updatedDir(name));
            if (version) return version;
        }
        return readVersion(this.bundledDir(name));
    }

    /**
     * Apply downloaded updates, drop updates that the installed app has caught up with, and
     * return the tools path the link server must use. Call it before starting the link server.
     * @returns {string} tools path.
     */
    prepare () {
        const bundledTools = this.bundledDir('tools');
        fs.mkdirSync(this._root, {recursive: true});
        removePath(this._stagingRoot);

        for (const {name} of COMPONENTS) {
            this._applyPending(name);
            this._dropOutdatedUpdate(name);
        }

        for (const {name} of COMPONENTS.filter(component => !component.sibling)) {
            if (isLink(this.updatedDir(name))) removePath(this.updatedDir(name));
        }

        const updated = SIBLINGS.filter(({name}) => isRealDirectory(this.updatedDir(name)));
        if (updated.length === 0) {
            for (const {name} of SIBLINGS) {
                if (isLink(this.updatedDir(name))) removePath(this.updatedDir(name));
            }
            return bundledTools;
        }

        try {
            for (const {name} of SIBLINGS) {
                if (!isRealDirectory(this.updatedDir(name))) this._linkToBundled(name);
            }
        } catch (err) {
            console.error(`Could not link the installed tools/firmwares, ignoring updates: ${err}`);
            return bundledTools;
        }

        console.log(`Using updated link resources from ${this._root} ` +
            `(${updated.map(({name}) => `${name} ${this.currentVersion(name)}`).join(', ')})`);
        return this.updatedDir('tools');
    }

    /**
     * The drivers folder to install from: the updated one when there is one.
     * @returns {string} drivers path.
     */
    driversPath () {
        return isRealDirectory(this.updatedDir('drivers')) ? this.updatedDir('drivers') : this.bundledDir('drivers');
    }

    _applyPending (name) {
        const pending = path.join(this._pendingRoot, name);
        if (!isRealDirectory(pending)) return;
        if (!readVersion(pending)) {
            // Incomplete download: throw it away.
            removePath(pending);
            return;
        }
        const target = this.updatedDir(name);
        const old = `${target}.old`;
        try {
            removePath(old);
            if (isLink(target)) {
                removePath(target);
            } else if (lstatOrNull(target)) {
                fs.renameSync(target, old);
            }
            fs.renameSync(pending, target);
            removePath(old);
            console.log(`Installed ${name} ${readVersion(target)}`);
        } catch (err) {
            console.error(`Could not install the downloaded ${name} update: ${err}`);
            // Put the previous copy back if it was moved away.
            if (!lstatOrNull(target) && isRealDirectory(old)) {
                try {
                    fs.renameSync(old, target);
                } catch (e) {
                    console.error(`Could not restore ${name}: ${e}`);
                }
            }
        }
    }

    _dropOutdatedUpdate (name) {
        const target = this.updatedDir(name);
        if (!isRealDirectory(target)) return;
        const updatedVersion = readVersion(target);
        const bundledVersion = readVersion(this.bundledDir(name));
        // After a new installer is installed its own copy may be as new as the update.
        if (!updatedVersion ||
            (bundledVersion && compareVersions.compare(bundledVersion, updatedVersion, '>='))) {
            console.log(`Removing ${name} update ${updatedVersion} (installed: ${bundledVersion})`);
            removePath(target);
        }
    }

    _linkToBundled (name) {
        const target = this.updatedDir(name);
        const bundled = this.bundledDir(name);
        if (isLink(target)) {
            try {
                if (path.resolve(fs.readlinkSync(target)) === path.resolve(bundled)) return;
            } catch (e) {
                // Unreadable link: recreate it below.
            }
            removePath(target);
        } else if (lstatOrNull(target)) {
            removePath(target);
        }
        // A junction needs no administrator rights on Windows.
        fs.symlinkSync(bundled, target, os.platform() === 'win32' ? 'junction' : 'dir');
    }

    /**
     * Look up newer tools and firmware releases on GitHub.
     * @returns {Promise<{updates: Array, errors: Array<string>}>} available updates and errors.
     */
    checkForUpdates () {
        const updates = [];
        const errors = [];
        return Promise.all(COMPONENTS.map(component => this._checkComponent(component)
            .then(update => {
                if (update) updates.push(update);
            })
            .catch(err => {
                errors.push(`${component.label}: ${err.message || err}`);
            })))
            .then(() => ({
                updates: COMPONENTS.map(({name}) => updates.find(u => u.name === name)).filter(Boolean),
                errors
            }));
    }

    _checkComponent (component) {
        const url = `https://api.github.com/repos/${component.repository}/releases?per_page=10`;
        return fetch(url, {headers: {'User-Agent': 'Blockzie-Link', 'Accept': 'application/vnd.github+json'}})
            .then(response => {
                if (!response.ok) {
                    throw new Error(`GitHub answered ${response.status} for ${component.repository}`);
                }
                return response.json();
            })
            .then(releases => {
                const release = releases.find(r => !r.prerelease && !r.draft);
                if (!release) return null;
                const latest = normalizeVersion(release.tag_name);
                if (!isValidVersion(latest)) {
                    throw new Error(`Release tag "${release.tag_name}" is not a version number`);
                }
                const current = this.currentVersion(component.name);
                if (current && !compareVersions.compare(latest, current, '>')) return null;
                const assets = component.selectAssets(release.assets);
                if (assets.length === 0) return null;
                return {
                    name: component.name,
                    label: component.label,
                    current,
                    latest,
                    notes: release.body || '',
                    assets: assets.map(a => ({name: a.name, size: a.size, url: a.browser_download_url})),
                    size: assets.reduce((sum, a) => sum + a.size, 0)
                };
            });
    }

    /**
     * Download and unpack updates. They are installed at the next start (see prepare).
     * @param {Array} updates - updates from checkForUpdates.
     * @param {Function} onProgress - called with {label, phase, received, total}.
     * @param {Function} isCancelled - returns true when the user cancelled.
     * @returns {Promise} resolves when every update is ready.
     */
    async download (updates, onProgress = () => {}, isCancelled = () => false) {
        const total = updates.reduce((sum, u) => sum + u.size, 0);
        let received = 0;

        for (const update of updates) {
            const staging = path.join(this._stagingRoot, update.name);
            const archives = path.join(this._stagingRoot, `${update.name}-download`);
            removePath(staging);
            removePath(archives);
            fs.mkdirSync(staging, {recursive: true});
            fs.mkdirSync(archives, {recursive: true});

            try {
                for (const asset of update.assets) {
                    const file = path.join(archives, asset.name);
                    const start = received;
                    const label = update.label;
                    // eslint-disable-next-line no-loop-func
                    await this._downloadAsset(asset, file, bytes => {
                        received = start + bytes;
                        onProgress({label, phase: 'downloading', received, total});
                    }, isCancelled);
                    received = start + asset.size;

                    if (isCancelled()) throw new CancelledError();
                    onProgress({label: update.label, phase: 'extracting', received, total});
                    if (/\.7z$/i.test(asset.name)) {
                        await extract7z(file, staging);
                    } else if (/\.zip$/i.test(asset.name)) {
                        await extractZip(file, {dir: staging});
                    } else {
                        fs.copyFileSync(file, path.join(staging, asset.name));
                    }
                    removePath(file);
                }

                writeVersion(staging, update.latest);
                const pending = path.join(this._pendingRoot, update.name);
                fs.mkdirSync(this._pendingRoot, {recursive: true});
                removePath(pending);
                fs.renameSync(staging, pending);
            } finally {
                removePath(archives);
                removePath(staging);
            }
        }
    }

    async _downloadAsset (asset, file, onBytes, isCancelled) {
        let lastError;
        for (let attempt = 0; attempt < DOWNLOAD_ATTEMPTS; attempt++) {
            if (isCancelled()) throw new CancelledError();
            try {
                await this._downloadOnce(asset, file, attempt, onBytes, isCancelled);
                return;
            } catch (err) {
                if (err.cancelled) throw err;
                lastError = err;
                console.warn(`Download of ${asset.name} failed (attempt ${attempt + 1}/` +
                    `${DOWNLOAD_ATTEMPTS}): ${err.message}`);
            }
        }
        throw lastError;
    }

    _downloadOnce (asset, file, attempt, onBytes, isCancelled) {
        // Resume a partial download: a tools archive is close to 1 GB.
        const stat = lstatOrNull(file);
        const offset = (attempt > 0 && stat && stat.isFile() && stat.size < asset.size) ? stat.size : 0;
        const headers = {'User-Agent': 'Blockzie-Link'};
        if (offset) headers.Range = `bytes=${offset}-`;

        return fetch(asset.url, {headers, agent: agentForAttempt(attempt)})
            .then(response => {
                if (!response.ok) throw new Error(`Download failed (${response.status})`);
                const resumed = offset > 0 && response.status === 206;
                return new Promise((resolve, reject) => {
                    const out = fs.createWriteStream(file, {flags: resumed ? 'a' : 'w'});
                    let bytes = resumed ? offset : 0;
                    let failed = false;
                    const fail = err => {
                        if (failed) return;
                        failed = true;
                        response.body.destroy();
                        out.destroy();
                        reject(err);
                    };
                    onBytes(bytes);
                    response.body.on('data', chunk => {
                        if (isCancelled()) return fail(new CancelledError());
                        bytes += chunk.length;
                        onBytes(bytes);
                    });
                    response.body.on('error', fail);
                    out.on('error', fail);
                    out.on('finish', () => {
                        if (failed) return;
                        if (asset.size && bytes !== asset.size) {
                            return reject(new Error(`Incomplete download (${bytes} of ${asset.size} bytes)`));
                        }
                        resolve();
                    });
                    response.body.pipe(out);
                });
            });
    }
}

/**
 * Download a file with the same retries, address rotation and resume as the updates.
 * @param {string} url - file URL.
 * @param {string} file - destination path.
 * @param {number} size - expected size in bytes, or 0 when unknown.
 * @param {Function} onBytes - called with the bytes received so far.
 * @param {Function} isCancelled - returns true to stop the download.
 * @returns {Promise} resolves when the file is complete.
 */
const downloadFile = (url, file, size = 0, onBytes = () => {}, isCancelled = () => false) =>
    LinkResources.prototype._downloadAsset(
        {name: path.basename(file), url, size}, file, onBytes, isCancelled);

module.exports = LinkResources;
module.exports.downloadFile = downloadFile;
