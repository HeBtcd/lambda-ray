// schema validation without deps: walks the contract file itself, so the
// check IS lambdaray.v1.schema.json — drift in the schema is drift in the
// check, nothing is duplicated by hand.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '..');
const schema = JSON.parse(readFileSync(resolve(ROOT, 'contracts/lambdaray.v1.schema.json'), 'utf8'));

const deref = (s) => {
  while (s?.$ref) s = schema.definitions[s.$ref.replace('#/definitions/', '')];
  return s;
};

export function validate(data, sub = schema, path = '$') {
  const s = deref(sub);
  if (!s) return [`${path}: unresolvable schema node`];
  const errs = [];
  if (s.enum && !s.enum.includes(data))
    errs.push(`${path}: ${JSON.stringify(data)} not in enum`);
  if (s.type) {
    const ok = s.type === 'integer' ? Number.isInteger(data)
      : s.type === 'array' ? Array.isArray(data)
      : s.type === 'object' ? data !== null && typeof data === 'object' && !Array.isArray(data)
      : typeof data === s.type;
    if (!ok) {
      errs.push(`${path}: expected ${s.type}, got ${JSON.stringify(data)?.slice(0, 80)}`);
      return errs;
    }
  }
  if (Array.isArray(data) && s.items)
    data.forEach((x, i) => errs.push(...validate(x, s.items, `${path}[${i}]`)));
  if (data !== null && typeof data === 'object' && !Array.isArray(data)) {
    const props = s.properties ?? {};
    for (const req of s.required ?? [])
      if (!(req in data)) errs.push(`${path}: missing required ${req}`);
    for (const [k, v] of Object.entries(data)) {
      if (k in props) errs.push(...validate(v, props[k], `${path}.${k}`));
      else if (s.additionalProperties === false) errs.push(`${path}: unexpected key ${k}`);
      else if (s.additionalProperties && typeof s.additionalProperties === 'object')
        errs.push(...validate(v, s.additionalProperties, `${path}.${k}`));
    }
  }
  return errs;
}

export const validateEvents = (events) =>
  events.flatMap((e, i) => validate(e, { $ref: '#/definitions/event' }, `events[${i}]`));
