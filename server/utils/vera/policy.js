// VERA role policy: what VERA may do for each account type.
//
//   model    answers come from an AI model (off: rule-based answers and the help
//            library only, and nothing that role types is sent to a provider)
//   data     VERA looks up monitoring data with its tools (off: help only)
//
// Both default to on. Stored in the VERA settings as `roleAccess`.

const CAPABILITIES = Object.freeze({
  model: 'AI model answers',
  data: 'Monitoring data lookups',
});

const ROLES = Object.freeze({ user: 'Viewer', admin: 'Administrator', developer: 'Developer' });

/** The access a role has, with the defaults filled in. */
const accessFor = (settings, role) => {
  const stored = settings?.roleAccess?.[role] || {};
  return Object.fromEntries(Object.keys(CAPABILITIES).map((key) => [key, stored[key] !== false]));
};

/** Every role's access, for the settings screen. */
const describe = (settings) => Object.entries(ROLES).map(([role, label]) => ({ role, label, ...accessFor(settings, role) }));

/** A `roleAccess` value from the settings form, checked. Returns { value } or { error }. */
const parse = (input) => {
  if (input == null || typeof input !== 'object' || Array.isArray(input)) return { error: 'roleAccess must be an object keyed by role.' };
  const value = {};
  for (const [role, caps] of Object.entries(input)) {
    if (!ROLES[role]) return { error: `roleAccess: unknown role "${role}".` };
    if (caps == null || typeof caps !== 'object') return { error: `roleAccess.${role} must be an object.` };
    value[role] = {};
    for (const [cap, on] of Object.entries(caps)) {
      if (!CAPABILITIES[cap]) return { error: `roleAccess.${role}: unknown capability "${cap}".` };
      value[role][cap] = on !== false;
    }
  }
  return { value };
};

module.exports = { CAPABILITIES, ROLES, accessFor, describe, parse };
