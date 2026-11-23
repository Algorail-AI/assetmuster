/**
 * Field clearance (ADR-0012): each application role may read fields up to a ceiling, the highest
 * sensitivity it is cleared for. The deployment configuration sets the ceilings; these are the
 * names, the defaults and the comparison every layer shares. The API applies them
 * (backend/src/clearance.ts); nothing here decides who a caller is.
 */
import { SENSITIVITY_LEVELS, type Sensitivity } from './schema/definition.js';

/** The application roles (ADR-0016). Cognito group names map onto these in the backend. */
export const ROLES = ['administrator', 'steward', 'operator', 'auditor', 'reader'] as const;
export type Role = (typeof ROLES)[number];

/** Each role's ceiling. */
export type ClearanceMap = Readonly<Record<Role, Sensitivity>>;

/** The shipped ceilings (ADR-0012, accepted 2026-11-04). */
export const DEFAULT_CLEARANCE: ClearanceMap = Object.freeze({
  administrator: 'restricted',
  steward: 'confidential',
  operator: 'internal',
  auditor: 'restricted',
  reader: 'internal',
});

const isLevel = (v: unknown): v is Sensitivity =>
  typeof v === 'string' && (SENSITIVITY_LEVELS as readonly string[]).includes(v);

const isRole = (v: string): v is Role => (ROLES as readonly string[]).includes(v);

/**
 * Whether a field of this sensitivity may be read under this ceiling. A sensitivity that is not
 * one of the three levels is never cleared, so anything unexpected stays masked.
 */
export function isCleared(sensitivity: unknown, ceiling: Sensitivity): boolean {
  if (!isLevel(sensitivity)) return false;
  return SENSITIVITY_LEVELS.indexOf(sensitivity) <= SENSITIVITY_LEVELS.indexOf(ceiling);
}

/** The highest of some ceilings; `internal`, the lowest, when there are none. */
export function highestCeiling(levels: Iterable<Sensitivity>): Sensitivity {
  let best: Sensitivity = 'internal';
  for (const level of levels)
    if (SENSITIVITY_LEVELS.indexOf(level) > SENSITIVITY_LEVELS.indexOf(best)) best = level;
  return best;
}

/**
 * The ceilings from a deployment's `clearance` setting: an object naming roles, each with a
 * level. A role left out keeps its default. Throws on anything else, naming the problem.
 */
export function clearanceFromSetting(raw: unknown): ClearanceMap {
  if (raw === undefined) return DEFAULT_CLEARANCE;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    throw new Error('clearance must be an object mapping roles to levels');
  const map: Record<Role, Sensitivity> = { ...DEFAULT_CLEARANCE };
  for (const [role, level] of Object.entries(raw)) {
    if (!isRole(role))
      throw new Error(`clearance.${role.slice(0, 64)} is not a role (${ROLES.join(', ')})`);
    if (!isLevel(level))
      throw new Error(`clearance.${role} must be one of ${SENSITIVITY_LEVELS.join(', ')}`);
    map[role] = level;
  }
  return Object.freeze(map);
}

/**
 * The ceilings as the functions receive them (`MUSTER_CLEARANCE`): every role named once, with a
 * level, and nothing else. Throws when the text is missing or is anything else, so a function
 * that needs it refuses to start rather than guess.
 */
export function parseClearanceVariable(text: string | undefined): ClearanceMap {
  if (text === undefined || text === '') throw new Error('MUSTER_CLEARANCE is not set');
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('MUSTER_CLEARANCE is not valid JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    throw new Error('MUSTER_CLEARANCE must be an object mapping roles to levels');
  const keys = Object.keys(raw);
  if (keys.length !== ROLES.length || !ROLES.every((r) => Object.hasOwn(raw, r)))
    throw new Error(`MUSTER_CLEARANCE must name exactly these roles: ${ROLES.join(', ')}`);
  const map = {} as Record<Role, Sensitivity>;
  for (const role of ROLES) {
    const level = (raw as Record<string, unknown>)[role];
    if (!isLevel(level))
      throw new Error(`MUSTER_CLEARANCE.${role} must be one of ${SENSITIVITY_LEVELS.join(', ')}`);
    map[role] = level;
  }
  return Object.freeze(map);
}

/** The text of `MUSTER_CLEARANCE` for a map: every role, in role order. */
export function clearanceVariable(map: ClearanceMap): string {
  return JSON.stringify(Object.fromEntries(ROLES.map((r) => [r, map[r]])));
}
