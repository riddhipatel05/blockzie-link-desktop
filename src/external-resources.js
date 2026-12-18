/* eslint-disable no-console */
/**
 * Keeps the user copy of external-resources (<userData>/Data/external-resources) usable.
 *
 * openblock-resource copies the installer's external-resources into the user data folder only
 * when config.json is missing there. A copy interrupted half way (full disk, antivirus...)
 * keeps config.json but misses other files, and sensor extensions then never appear. Removing
 * such a copy makes openblock-resource copy everything again.
 */
const fs = require('fs');
const path = require('path');
const {promisify} = require('util');
const fetch = require('node-fetch');
const compareVersions = require('compare-versions');
const rimraf = require('rimraf');
const extractZip = promisify(require('extract-zip'));
const {downloadFile} = require('./link-resources');

const CONFIG_FILE = 'config.json';
// Only the entries the resource server needs: an upgraded copy from GitHub may legitimately
// differ from the installer's copy in anything else.
const ESSENTIAL_ENTRIES = ['extensions', 'devices', 'locales.js'];

const readConfig = dir => {
    try {
        return JSON.parse(fs.readFileSync(path.join(dir, CONFIG_FILE), 'utf8'));
    } catch (e) {
        return null;
    }
};

/**
 * Top level entries of the installer's copy that the user copy must also have.
 * @param {string} installedPath - the installer's external-resources folder.
 * @returns {Array<string>} entry names.
 */
const requiredEntries = installedPath => {
    try {
        const installed = fs.readdirSync(installedPath);
        return ESSENTIAL_ENTRIES.filter(name => installed.indexOf(name) >= 0);
    } catch (e) {
        return [];
    }
};

/**
 * Remove the user copy when it is incomplete, so that it is copied again.
 * @param {string} userPath - <userData>/Data/external-resources.
 * @param {string} installedPath - the installer's external-resources folder.
 * @returns {boolean} true when the user copy was removed.
 */
const ensureExternalResources = (userPath, installedPath) => {
    if (!fs.existsSync(userPath)) return false;

    const config = readConfig(userPath);
    let problem = null;
    if (!config || !config.version) {
        problem = `${CONFIG_FILE} is missing or invalid`;
    } else {
        const missing = requiredEntries(installedPath)
            .filter(name => !fs.existsSync(path.join(userPath, name)));
        if (missing.length) problem = `missing ${missing.join(', ')}`;
    }

    if (!problem) return false;
    console.warn(`External resources in ${userPath} are incomplete (${problem}), copying them again.`);
    rimraf.sync(userPath, {glob: false});
    return true;
};

/**
 * Remove the user copy unconditionally, so that it is copied again from the installer.
 * @param {string} userPath - <userData>/Data/external-resources.
 * @param {string} installedPath - the installer's external-resources folder.
 */
const reinstallExternalResources = (userPath, installedPath) => {
    if (!fs.existsSync(installedPath)) {
        throw new Error(`Installed external resources not found: ${installedPath}`);
    }
    rimraf.sync(userPath, {glob: false});
};

const selectZipAsset = assets => {
    const zips = assets.filter(asset => /\.zip$/i.test(asset.name));
    return zips.find(asset => asset.name === 'external-resources.zip') ||
        (zips.length === 1 ? zips[0] : null);
};

// The ZIP may hold the files at its root or inside one folder.
const findResourceRoot = dir => {
    const isRoot = d => fs.existsSync(path.join(d, 'devices')) && fs.existsSync(path.join(d, 'extensions'));
    if (isRoot(dir)) return dir;
    const entries = fs.readdirSync(dir);
    if (entries.length === 1 && isRoot(path.join(dir, entries[0]))) return path.join(dir, entries[0]);
    throw new Error('The downloaded external resources have no devices/ and extensions/ folders');
};

/**
 * Look for a newer external resources release than the user copy.
 * @param {string} userPath - <userData>/Data/external-resources.
 * @returns {Promise<?object>} the update (name, label, current, latest, notes, size, asset), or null.
 */
const checkExternalResourcesUpdate = async userPath => {
    const config = readConfig(userPath);
    if (!config || !config.repository) throw new Error(`No repository in ${path.join(userPath, CONFIG_FILE)}`);
    const response = await fetch(`https://api.github.com/repos/${config.repository}/releases/latest`,
        {headers: {'User-Agent': 'Blockzie-Link'}});
    if (!response.ok) throw new Error(`GitHub answered ${response.status} for ${config.repository}`);
    const release = await response.json();
    const latest = release.tag_name;
    if (!latest || !compareVersions.validate(latest)) {
        throw new Error(`Release tag "${latest}" is not a version number`);
    }
    if (config.version && compareVersions.validate(String(config.version)) &&
        !compareVersions.compare(latest, String(config.version), '>')) {
        return null;
    }
    const asset = selectZipAsset(release.assets || []);
    if (!asset) return null;
    return {
        name: 'externalResources',
        label: 'External resources',
        current: config.version || null,
        latest,
        notes: release.body || '',
        size: asset.size,
        asset: {name: asset.name, size: asset.size, url: asset.browser_download_url}
    };
};

/**
 * Upgrade the user copy from the release's external-resources.zip.
 *
 * Replaces openblock-resource's own upgrade, which clones the git repository: the files are
 * published as a release asset, and the repository itself may hold nothing but a README, in
 * which case that upgrade would wipe every extension.
 * @param {string} userPath - <userData>/Data/external-resources.
 * @param {object} update - update from checkExternalResourcesUpdate.
 * @param {Function} onPhase - called with {phase: 'downloading' | 'extracting' | 'covering'}.
 * @param {Function} onBytes - called with the bytes received so far.
 * @param {Function} isCancelled - returns true to stop before anything is replaced.
 * @returns {Promise} resolves once the new files are in place.
 */
const upgradeExternalResources = async (userPath, update, onPhase = () => {}, onBytes = () => {},
    isCancelled = () => false) => {
    const current = readConfig(userPath);
    if (!current || !current.repository) throw new Error(`No repository in ${path.join(userPath, CONFIG_FILE)}`);
    const repository = current.repository;
    const tag = update.latest;
    const asset = update.asset;

    onPhase({phase: 'downloading'});

    // Work next to userPath (same drive) so that the final rename works.
    const workDir = path.join(path.dirname(userPath), '.external-resources-upgrade');
    rimraf.sync(workDir, {glob: false});
    fs.mkdirSync(workDir, {recursive: true});
    const backup = `${userPath}.previous`;
    try {
        const zipPath = path.join(workDir, asset.name);
        await downloadFile(asset.url, zipPath, asset.size, onBytes, isCancelled);
        onPhase({phase: 'extracting'});
        const extractDir = path.join(workDir, 'extracted');
        await extractZip(zipPath, {dir: extractDir});
        const root = findResourceRoot(extractDir);

        const config = readConfig(root) || {};
        config.repository = repository;
        config.version = tag;
        fs.writeFileSync(path.join(root, CONFIG_FILE), JSON.stringify(config));

        if (isCancelled()) throw Object.assign(new Error('Update cancelled'), {cancelled: true});
        onPhase({phase: 'covering'});
        rimraf.sync(backup, {glob: false});
        fs.renameSync(userPath, backup);
        try {
            fs.renameSync(root, userPath);
        } catch (err) {
            fs.renameSync(backup, userPath);
            throw err;
        }
        rimraf.sync(backup, {glob: false});
    } finally {
        rimraf.sync(workDir, {glob: false});
    }
};

module.exports = {
    ensureExternalResources,
    reinstallExternalResources,
    checkExternalResourcesUpdate,
    upgradeExternalResources
};
