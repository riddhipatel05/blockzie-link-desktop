/* eslint-disable no-console */
/**
 * Download the tools, firmwares or drivers release that goes into the installer, and record its version
 * in <folder>/version.json so that the app can offer newer releases (see src/link-resources.js).
 *
 * Usage: node scripts/download-link-resources.js tools|firmwares|drivers [--arch=ia32]
 * The GitHub account comes from package.json ("blockzie.githubOwner").
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const {execFileSync} = require('child_process');
const {promisify} = require('util');
const fetch = require('node-fetch');
const rimraf = require('rimraf');
const extractZip = promisify(require('extract-zip'));
const {path7za} = require('7zip-bin');
const {repositories, selectToolsAssets, selectDriverAssets} = require('../src/github-sources');
const {downloadFile} = require('../src/link-resources');

const name = process.argv[2];
const archArg = process.argv.slice(3).map(arg => arg.split(/^--arch=/)[1])
    .find(Boolean);
const arch = archArg || process.arch;

const COMPONENTS = {
    tools: {
        repository: repositories.tools,
        selectAssets: assets => selectToolsAssets(assets, os.platform(), arch)
    },
    firmwares: {
        repository: repositories.firmwares,
        selectAssets: assets => assets
    },
    drivers: {
        repository: repositories.drivers,
        selectAssets: assets => selectDriverAssets(assets, os.platform(), arch)
    }
};

const component = COMPONENTS[name];
if (!component) {
    console.error(`Usage: node scripts/download-link-resources.js ${Object.keys(COMPONENTS).join('|')} [--arch=ia32]`);
    process.exit(1);
}

const outputDir = path.resolve(__dirname, '..', name);

const run = async () => {
    const response = await fetch(`https://api.github.com/repos/${component.repository}/releases?per_page=10`, {
        headers: {'User-Agent': 'Blockzie-Link-build'}
    });
    if (!response.ok) throw new Error(`GitHub answered ${response.status} for ${component.repository}`);
    const release = (await response.json()).find(r => !r.prerelease && !r.draft);
    if (!release) throw new Error(`No release found in ${component.repository}`);
    const assets = component.selectAssets(release.assets);
    if (!assets.length) throw new Error(`No ${name} file for ${os.platform()}-${arch} in ${release.tag_name}`);

    rimraf.sync(outputDir);
    fs.mkdirSync(outputDir, {recursive: true});
    const downloadDir = fs.mkdtempSync(path.join(path.dirname(outputDir), `.${name}-download-`));
    try {
        for (const asset of assets) {
            const file = path.join(downloadDir, asset.name);
            console.log(`Downloading ${component.repository}@${release.tag_name} ${asset.name} ` +
                `(${(asset.size / 1e6).toFixed(0)} MB)...`);
            let lastPercent = -10;
            await downloadFile(asset.browser_download_url, file, asset.size, bytes => {
                const percent = Math.floor((bytes / asset.size) * 100);
                if (percent >= lastPercent + 10) {
                    lastPercent = percent;
                    console.log(`  ${percent}%`);
                }
            });
            console.log(`Extracting ${asset.name}...`);
            if (/\.7z$/i.test(asset.name)) {
                execFileSync(path7za, ['x', file, `-o${outputDir}`, '-y', '-bd'], {stdio: 'ignore'});
            } else if (/\.zip$/i.test(asset.name)) {
                await extractZip(file, {dir: outputDir});
            } else {
                fs.copyFileSync(file, path.join(outputDir, asset.name));
            }
        }
    } finally {
        rimraf.sync(downloadDir);
    }

    const version = release.tag_name.replace(/^v/i, '');
    fs.writeFileSync(path.join(outputDir, 'version.json'), JSON.stringify({version}));
    console.log(`${name} ${version} ready in ${outputDir}`);
};

run().catch(err => {
    console.error(`Could not download ${name}: ${err.message}`);
    process.exitCode = 1;
});
