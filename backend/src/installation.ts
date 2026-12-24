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

/**
 * The installation this function belongs to, for its metrics. Both settings are required: a
 * default would publish under a name that could be another installation's.
 */
export function installation(env: NodeJS.ProcessEnv = process.env): Installation {
  const required = (name: string): string => {
    const v = env[name];
    if (!v) throw new Error(`missing environment variable ${name}`);
    return v;
  };
  return { prefix: required('MUSTER_PREFIX'), environment: required('MUSTER_ENVIRONMENT') };
}
