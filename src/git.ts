/**
 * Git for Windows can use the encryption of Windows instead of its own, and then ignores the
 * certificate it's given unless this is on. Goes after settings that are already there.
 */
export function gitOnWindows(env: NodeJS.ProcessEnv): Record<string, string> {
  if (process.platform !== 'win32') return {};
  const count = Number(env.GIT_CONFIG_COUNT) || 0;
  return {
    GIT_CONFIG_COUNT: String(count + 1),
    [`GIT_CONFIG_KEY_${count}`]: 'http.schannelUseSSLCAInfo',
    [`GIT_CONFIG_VALUE_${count}`]: 'true',
  };
}
