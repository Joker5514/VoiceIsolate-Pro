/**
 * Choose how the local Electron update probe is launched.
 * xvfb-run is a Linux headless helper; Windows and macOS launch Electron directly.
 */
export function resolveElectronLaunch({
  platform = process.platform,
  env = process.env,
  electronBin,
} = {}) {
  if (!electronBin) throw new Error('electronBin is required');
  const forceXvfb = env.VIP_XVFB === '1';
  const disableXvfb = env.VIP_XVFB === '0';
  const linuxHeadless = platform === 'linux' && !env.DISPLAY;
  const useXvfb = !disableXvfb && (forceXvfb || linuxHeadless);
  if (useXvfb) {
    return { command: 'xvfb-run', args: ['-a', electronBin] };
  }
  return { command: electronBin, args: [] };
}
