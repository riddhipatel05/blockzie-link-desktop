/**
 * Where Blockzie Link downloads its resources from. The GitHub account is set once, in
 * package.json ("blockzie": {"githubOwner": ...}), and used both by the build scripts and by the
 * app's update checks.
 *
 * Changing the account only affects apps built afterwards: installed apps keep checking the
 * account they were built with, so keep releases on the old account until users have updated.
 */
const {blockzie = {}} = require('../package.json');

const OWNER = blockzie.githubOwner;
if (!OWNER) throw new Error('package.json is missing "blockzie.githubOwner"');

const PLATFORM_NAMES = /(win32|darwin|linux)/i;

const repositories = {
    externalResources: `${OWNER}/Blockzie-external-resources`,
    tools: `${OWNER}/Blockzie-Link-Tools`,
    firmwares: `${OWNER}/Blockzie-Link-Firmwares`,
    drivers: `${OWNER}/Blockzie-driver`
};

/**
 * Pick the tools archives for this computer. Archives named with a platform and architecture
 * (Blockzie-tools-win32-x64-v7.0.0.7z) are preferred; an archive without a platform in its name
 * (tools.7z) is taken as the Windows tools.
 * @param {Array<{name: string}>} assets - release assets.
 * @param {string} platform - os.platform().
 * @param {string} arch - process architecture.
 * @returns {Array} the assets to download.
 */
const selectToolsAssets = (assets, platform, arch) => {
    const archives = assets.filter(asset => /\.7z$/i.test(asset.name));
    const matching = archives.filter(asset => asset.name.indexOf(platform) >= 0 &&
        asset.name.indexOf(arch) >= 0);
    if (matching.length) return matching;
    if (platform === 'win32') return archives.filter(asset => !PLATFORM_NAMES.test(asset.name));
    return [];
};

/**
 * Pick the driver archive for this computer, such as blockzie-driver-win32-x64_ia32-v7.0.02.zip.
 * @param {Array<{name: string}>} assets - release assets.
 * @param {string} platform - os.platform().
 * @param {string} arch - process architecture.
 * @returns {Array} the assets to download.
 */
const selectDriverAssets = (assets, platform, arch) => assets.filter(asset =>
    /\.zip$/i.test(asset.name) && asset.name.indexOf(platform) >= 0 && asset.name.indexOf(arch) >= 0);

module.exports = {
    OWNER,
    repositories,
    selectToolsAssets,
    selectDriverAssets
};
