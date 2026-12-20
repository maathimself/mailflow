const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', '..');
const packageJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const outputsDir = path.join(root, 'packages', 'android', 'app', 'build', 'outputs');
const releaseDir = path.join(root, 'packages', 'release');

if (!fs.existsSync(outputsDir)) {
  throw new Error(`Android output directory not found: ${outputsDir}`);
}

const outputFiles = listFiles(outputsDir);
const normalize = (file) => file.replace(/\\/g, '/').toLowerCase();
const found = () => outputFiles.map((file) => path.relative(root, file)).join('\n  ');

// Gradle writes flavored release outputs to apk/<flavor>/release/ and bundle/<flavor>Release/.
const isGithubApk = (file) => normalize(file).includes('/apk/github/release/')
  && normalize(file).endsWith('.apk');
const apks = outputFiles.filter((file) => isGithubApk(file) && !normalize(file).endsWith('-unsigned.apk'));
const githubBundles = outputFiles.filter((file) => normalize(file).includes('/bundle/githubrelease/')
  && normalize(file).endsWith('.aab'));
const playBundles = outputFiles.filter((file) => normalize(file).includes('/bundle/playrelease/')
  && normalize(file).endsWith('.aab'));

if (apks.length !== 1) {
  const unsignedHint = outputFiles.some((file) => isGithubApk(file) && normalize(file).endsWith('-unsigned.apk'))
    ? '\nUnsigned release APKs were found, but Android cannot install them. Configure release signing before building release artifacts.'
    : '';
  // Exactly one: the in-app updater installs the first .apk attached to the GitHub release.
  throw new Error(`Expected one signed GitHub release APK under ${outputsDir}, found ${apks.length}.${unsignedHint}\n  ${found()}`);
}
if (githubBundles.length !== 1) {
  throw new Error(`Expected one GitHub release AAB under ${outputsDir}, found ${githubBundles.length}.\n  ${found()}`);
}
if (playBundles.length !== 1) {
  throw new Error(`Expected one Google Play release AAB under ${outputsDir}, found ${playBundles.length}.\n  ${found()}`);
}

fs.mkdirSync(releaseDir, { recursive: true });

const copies = [
  [apks[0], `MailFlow-${packageJson.version}.apk`],
  [githubBundles[0], `MailFlow-${packageJson.version}.aab`],
  [playBundles[0], `MailFlow-${packageJson.version}-google-play.aab`],
];
for (const [source, name] of copies) {
  const target = path.join(releaseDir, name);
  fs.copyFileSync(source, target);
  console.log(`Copied ${path.relative(root, source)} -> ${path.relative(root, target)}`);
}

function listFiles(dir) {
  const files = [];

  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listFiles(fullPath));
    } else if (entry.isFile()) {
      files.push(fullPath);
    }
  }

  return files;
}
