/**
 * Choose how the local Electron update probe is launched.
 * Always invoke Electron through Node + electron/cli.js so Windows does not
 * depend on an extensionless `.bin/electron` shim. xvfb-run is Linux-only.
 */
import fs from 'node:fs';

export function resolveElectronLaunch({
  platform = process.platform,
  env = process.env,
  execPath = process.execPath,
  electronCli,
} = {}) {
  if (!electronCli) throw new Error('electronCli is required');
  if (!execPath) throw new Error('execPath is required');
  const forceXvfb = env.VIP_XVFB === '1';
  const disableXvfb = env.VIP_XVFB === '0';
  const linuxHeadless = platform === 'linux' && !env.DISPLAY;
  const useXvfb = !disableXvfb && (forceXvfb || linuxHeadless);
  if (useXvfb) {
    return { command: 'xvfb-run', args: ['-a', execPath, electronCli] };
  }
  return { command: execPath, args: [electronCli] };
}

/**
 * Point the temporary probe app at the repo install.
 * Windows directory symlinks often need extra privilege; a junction does not.
 */
export function linkProbeNodeModules(target, dest, platform = process.platform) {
  fs.symlinkSync(target, dest, platform === 'win32' ? 'junction' : 'dir');
}
