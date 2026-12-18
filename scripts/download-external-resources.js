/* eslint-disable no-console */
const fs = require('fs');
const dns = require('dns');
const https = require('https');
const path = require('path');
const {promisify} = require('util');
const {pipeline} = require('stream');
const fetch = require('node-fetch');
// extract-zip v1 is callback-based; promisify it so `await` actually waits.
const extractZip = promisify(require('extract-zip'));
const rimraf = require('rimraf');

// The GitHub account is set in package.json ("blockzie.githubOwner").
const repository = process.env.EXTERNAL_RESOURCES_REPOSITORY ||
    require('../src/github-sources').repositories.externalResources;
const assetOverride = process.env.EXTERNAL_RESOURCES_ASSET;
const outputDir = path.resolve(__dirname, '../external-resources');
const pipelineAsync = promisify(pipeline);

const MAX_ATTEMPTS = 4;

// Some networks cannot reach one of GitHub's CDN IPs (e.g. 185.199.109.133).
// Node always uses the first DNS answer, so every retry would hit the same dead IP.
// This agent picks a different resolved address on each attempt.
function agentForAttempt (attempt) {
    return new https.Agent({
        lookup (hostname, options, callback) {
            dns.lookup(hostname, {all: true, family: 4}, (err, addresses) => {
                if (err) return callback(err);
                const picked = addresses[attempt % addresses.length];
                if (options && options.all) return callback(null, [picked]);
                callback(null, picked.address, picked.family);
            });
        }
    });
}

async function downloadToFile (url, filePath) {
    let lastError;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        try {
            const response = await fetch(url, {
                headers: {'User-Agent': 'Blockzie-Link'},
                agent: agentForAttempt(attempt)
            });
            if (!response.ok) {
                throw new Error(`ZIP download failed (${response.status})`);
            }
            await pipelineAsync(response.body, fs.createWriteStream(filePath));
            return;
        } catch (err) {
            lastError = err;
            console.warn(`Download attempt ${attempt + 1}/${MAX_ATTEMPTS} failed: ${err.message}`);
        }
    }
    throw lastError;
}

function selectZipAsset (assets) {
    const zipAssets = assets.filter(asset => /\.zip$/i.test(asset.name));
    const preferredName = assetOverride || 'external-resources.zip';
    const preferred = zipAssets.find(asset => asset.name === preferredName);

    if (preferred) return preferred;
    if (assetOverride) {
        throw new Error(`Release asset not found: ${assetOverride}`);
    }
    if (zipAssets.length === 1) return zipAssets[0];
    if (zipAssets.length === 0) {
        throw new Error('The latest release has no .zip asset');
    }
    throw new Error(
        'The latest release has multiple ZIP assets. Name one external-resources.zip or set EXTERNAL_RESOURCES_ASSET.'
    );
}

function findResourceRoot (extractDir) {
    const isResourceRoot = dir =>
        fs.existsSync(path.join(dir, 'devices')) &&
        fs.existsSync(path.join(dir, 'extensions'));

    if (isResourceRoot(extractDir)) return extractDir;

    const entries = fs.readdirSync(extractDir);
    if (entries.length === 1) {
        const wrappedDir = path.join(extractDir, entries[0]);
        if (fs.statSync(wrappedDir).isDirectory() && isResourceRoot(wrappedDir)) {
            return wrappedDir;
        }
    }

    throw new Error('ZIP must contain devices/ and extensions/ at its root');
}

function installResources (resourceRoot) {
    const backupDir = `${outputDir}.previous`;
    rimraf.sync(backupDir);

    if (fs.existsSync(outputDir)) {
        try {
            fs.renameSync(outputDir, backupDir);
        } catch (err) {
            if (!['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) throw err;
            // On Windows the folder itself can't be renamed while another process
            // (VS Code watcher, a terminal cd'd into it, antivirus) holds a handle
            // on it. Replace its contents in place instead.
            console.warn(`Cannot rename ${outputDir} (${err.code}); replacing its contents in place.`);
            for (const entry of fs.readdirSync(outputDir)) {
                rimraf.sync(path.join(outputDir, entry));
            }
            for (const entry of fs.readdirSync(resourceRoot)) {
                fs.renameSync(path.join(resourceRoot, entry), path.join(outputDir, entry));
            }
            return;
        }
    }

    try {
        fs.renameSync(resourceRoot, outputDir);
    } catch (err) {
        if (fs.existsSync(backupDir)) fs.renameSync(backupDir, outputDir);
        throw err;
    }
    rimraf.sync(backupDir);
}

async function downloadExternalResources () {
    const releaseUrl = `https://api.github.com/repos/${repository}/releases/latest`;
    const releaseResponse = await fetch(releaseUrl, {
        headers: {'User-Agent': 'Blockzie-Link'}
    });
    if (!releaseResponse.ok) {
        throw new Error(`GitHub release lookup failed (${releaseResponse.status}) for ${repository}`);
    }

    const release = await releaseResponse.json();
    if (!release || !release.tag_name || !Array.isArray(release.assets)) {
        throw new Error(`No published release found for ${repository}`);
    }
    const asset = selectZipAsset(release.assets);

    // Work next to outputDir (same drive) so the final renameSync works on Windows;
    // renaming from the system temp dir on C: to a project on D: fails with EXDEV.
    const workDir = fs.mkdtempSync(path.join(path.dirname(outputDir), '.external-resources-tmp-'));
    const zipPath = path.join(workDir, 'resources.zip');
    const extractDir = path.join(workDir, 'extracted');

    try {
        console.log(`Downloading ${repository}@${release.tag_name} (${asset.name})...`);
        await downloadToFile(asset.browser_download_url, zipPath);

        await extractZip(zipPath, {dir: extractDir});
        const resourceRoot = findResourceRoot(extractDir);
        const configPath = path.join(resourceRoot, 'config.json');
        let config = {};
        if (fs.existsSync(configPath)) {
            config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        }
        config.repository = repository;
        config.version = release.tag_name;
        fs.writeFileSync(configPath, JSON.stringify(config));

        installResources(resourceRoot);
        console.log(`External resources ${release.tag_name} installed.`);
    } finally {
        rimraf.sync(workDir);
    }
}

downloadExternalResources().catch(err => {
    console.error('External resources download failed:', err.message);
    process.exitCode = 1;
});
