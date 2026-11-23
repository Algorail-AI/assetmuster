/**
 * Field clearance on the API (ADR-0012). The admin, read and export functions read the ceilings
 * from `MUSTER_CLEARANCE` when they start, and refuse to start without a valid one, so a bad
 * setting fails closed: every request gets a 500 and nothing is shown unmasked. No other function
 * reads it; the shared config.ts does not carry it.
 */
import {
  highestCeiling,
  parseClearanceVariable,
  type ClearanceMap,
  type Sensitivity,
} from '@muster/shared';
import type { Principal } from './admin/access.js';

export function loadClearance(env: NodeJS.ProcessEnv = process.env): ClearanceMap {
  return parseClearanceVariable(env.MUSTER_CLEARANCE);
}

/**
 * The highest sensitivity this caller may read. The IAM path gets the administrator's ceiling,
 * since it carries administrator authority (ADR-0016). A person in several roles gets the highest
 * of their ceilings, the way any one of their roles can open a route.
 */
export function clearanceOf(principal: Principal, map: ClearanceMap): Sensitivity {
  if (principal.kind === 'iam') return map.administrator;
  return highestCeiling([...principal.roles].map((r) => map[r]));
}
