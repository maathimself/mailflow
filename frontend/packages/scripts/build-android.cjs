const { spawnSync } = require('child_process');
const path = require('path');

const root = path.join(__dirname, '..', '..');
const androidDir = path.join(root, 'packages', 'android');
const gradle = process.platform === 'win32' ? 'gradlew.bat' : 'sh';
// The github flavor is the APK and AAB attached to GitHub releases; the play flavor is the AAB
// uploaded to Google Play (no self-updater). See the productFlavors in app/build.gradle.
const tasks = [':app:assembleGithubRelease', ':app:bundleGithubRelease', ':app:bundlePlayRelease'];
const args = process.platform === 'win32' ? tasks : ['gradlew', ...tasks];

const result = spawnSync(gradle, args, {
  cwd: androidDir,
  stdio: 'inherit',
  shell: process.platform === 'win32',
});

if (result.error) {
  console.error(result.error);
  process.exit(1);
}

if (typeof result.status === 'number') {
  process.exit(result.status);
}

process.exit(1);
