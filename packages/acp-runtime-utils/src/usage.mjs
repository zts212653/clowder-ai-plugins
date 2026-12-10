export const isAcpTokenCount = (value) => Number.isSafeInteger(value) && value >= 0;

export function projectAcpContextUsage({ used, size }) {
  return {
    ...(isAcpTokenCount(used) ? { contextUsedTokens: used } : {}),
    ...(isAcpTokenCount(size) && size > 0 ? { contextWindowSize: size } : {}),
  };
}
