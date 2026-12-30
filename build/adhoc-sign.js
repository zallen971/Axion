// Apple Silicon refuses to run unsigned code ("app is damaged"), so give the Mac
// app a free ad-hoc signature. A real certificate, when set, re-signs over this.
const { execFileSync } = require('child_process');
const path = require('path');

exports.default = async ({ electronPlatformName, appOutDir, packager }) => {
  if (electronPlatformName !== 'darwin') return;
  const app = path.join(appOutDir, `${packager.appInfo.productFilename}.app`);
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' });
  // Fails the build if the signature is not valid.
  execFileSync('codesign', ['--verify', '--deep', '--strict', '--verbose=2', app], { stdio: 'inherit' });
};
