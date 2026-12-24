/** One Muster installation: its name prefix and environment, unique in an account and region. */
export interface Installation {
  prefix: string;
  environment: string;
}

/**
 * The dimensions every published metric carries, so that installations sharing an account never
 * share a series. Must match metricDimensions in infrastructure/lib/config.ts.
 */
export const INSTALLATION_DIMENSIONS = ['Prefix', 'Environment'] as const;
