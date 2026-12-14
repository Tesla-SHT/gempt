export const RESULT_JSON_OPEN = '<gempt_result_json>';
export const RESULT_JSON_CLOSE = '</gempt_result_json>';

export class SchemaValidationError extends Error {
  /**
   * @param {string} message
   * @param {{ errors?: string[], rawText?: string, schema?: Record<string, any> }} [details]
   */
  constructor(message, details = {}) {
    super(message);
    this.name = 'SchemaValidationError';
    this.code = 'SCHEMA_VALIDATION_FAILED';
    this.errors = Array.isArray(details.errors) ? details.errors : [];
    this.rawText = typeof details.rawText === 'string' ? details.rawText : '';
    this.schema = details.schema || null;
  }
}

export function normalizeWorkflowSchema(raw) {
  if (raw === undefined || raw === null) return null;
  let parsed = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) throw new Error('Workflow schema string must not be empty.');
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      throw new Error(`Invalid JSON schema string: ${error.message}`);
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Workflow schema must be a JSON Schema object.');
  }
  return parsed;
}

function matchesType(value, expected) {
  switch (expected) {
    case 'null': return value === null;
    case 'boolean': return typeof value === 'boolean';
    case 'string': return typeof value === 'string';
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'integer': return typeof value === 'number' && Number.isInteger(value);
    case 'array': return Array.isArray(value);
    case 'object': return value !== null && typeof value === 'object' && !Array.isArray(value);
    default: return false;
  }
}

function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    return a.length === b.length && a.every((item, idx) => deepEqual(item, b[idx]));
  }
  if (typeof a === 'object') {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    return keysA.every((key) => Object.hasOwn(b, key) && deepEqual(a[key], b[key]));
  }
  return false;
}

export function validateJsonSchema(value, schema, path = '$') {
  const errors = [];
  if (!schema || typeof schema !== 'object') return { valid: true, errors };

  if (Object.hasOwn(schema, 'const') && !deepEqual(value, schema.const)) {
    errors.push(`${path}: must equal ${JSON.stringify(schema.const)}`);
  }

  if (Array.isArray(schema.enum) && !schema.enum.some((entry) => deepEqual(value, entry))) {
    errors.push(`${path}: must be one of ${JSON.stringify(schema.enum)}`);
  }

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => matchesType(value, t))) {
      errors.push(`${path}: expected ${types.join(' | ')}, got ${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value}`);
      return { valid: false, errors };
    }
  }

  if (typeof value === 'string') {
    if (Number.isFinite(schema.minLength) && value.length < schema.minLength) {
      errors.push(`${path}: length ${value.length} < minLength ${schema.minLength}`);
    }
    if (Number.isFinite(schema.maxLength) && value.length > schema.maxLength) {
      errors.push(`${path}: length ${value.length} > maxLength ${schema.maxLength}`);
    }
    if (typeof schema.pattern === 'string') {
      try {
        if (!new RegExp(schema.pattern).test(value)) {
          errors.push(`${path}: does not match pattern ${schema.pattern}`);
        }
      } catch { /* Ignore invalid user regex patterns. */ }
    }
  }

  if (typeof value === 'number' && Number.isFinite(value)) {
    if (Number.isFinite(schema.minimum) && value < schema.minimum) {
      errors.push(`${path}: value ${value} < minimum ${schema.minimum}`);
    }
    if (Number.isFinite(schema.maximum) && value > schema.maximum) {
      errors.push(`${path}: value ${value} > maximum ${schema.maximum}`);
    }
  }

  if (Array.isArray(value)) {
    if (Number.isFinite(schema.minItems) && value.length < schema.minItems) {
      errors.push(`${path}: item count ${value.length} < minItems ${schema.minItems}`);
    }
    if (Number.isFinite(schema.maxItems) && value.length > schema.maxItems) {
      errors.push(`${path}: item count ${value.length} > maxItems ${schema.maxItems}`);
    }
    if (schema.items && typeof schema.items === 'object' && !Array.isArray(schema.items)) {
      for (let i = 0; i < value.length; i += 1) {
        const res = validateJsonSchema(value[i], schema.items, `${path}[${i}]`);
        errors.push(...res.errors);
      }
    }
  }

  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    if (Array.isArray(schema.required)) {
      for (const req of schema.required) {
        if (!Object.hasOwn(value, req) || value[req] === undefined) {
          errors.push(`${path}: missing required property '${req}'`);
        }
      }
    }
    const props = schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
    for (const [key, propSchema] of Object.entries(props)) {
      if (!Object.hasOwn(value, key)) continue;
      const res = validateJsonSchema(value[key], propSchema, `${path}.${key}`);
      errors.push(...res.errors);
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(props, key)) {
          errors.push(`${path}: unexpected additional property '${key}'`);
        }
      }
    } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
      for (const key of Object.keys(value)) {
        if (Object.hasOwn(props, key)) continue;
        const res = validateJsonSchema(value[key], schema.additionalProperties, `${path}.${key}`);
        errors.push(...res.errors);
      }
    }
  }

  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf) {
      errors.push(...validateJsonSchema(value, sub, path).errors);
    }
  }
  if (Array.isArray(schema.anyOf) && schema.anyOf.length) {
    if (!schema.anyOf.some((sub) => validateJsonSchema(value, sub, path).valid)) {
      errors.push(`${path}: value does not satisfy anyOf schemas`);
    }
  }
  if (Array.isArray(schema.oneOf) && schema.oneOf.length) {
    const matches = schema.oneOf.filter((sub) => validateJsonSchema(value, sub, path).valid).length;
    if (matches !== 1) {
      errors.push(`${path}: value matched ${matches} oneOf schemas (expected 1)`);
    }
  }

  return { valid: errors.length === 0, errors };
}

function tryJsonParse(text) {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, value: undefined };
  }
}

function extractBalancedJsonCandidates(text) {
  const results = [];
  for (let i = 0; i < text.length; i += 1) {
    const open = text[i];
    if (open !== '{' && open !== '[') continue;
    const close = open === '{' ? '}' : ']';
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let j = i; j < text.length; j += 1) {
      const ch = text[j];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === open) {
        depth += 1;
      } else if (ch === close) {
        depth -= 1;
        if (depth === 0) {
          const slice = text.slice(i, j + 1);
          const parsed = tryJsonParse(slice);
          if (parsed.ok) {
            results.push(parsed.value);
            i = j;
          }
          break;
        }
      }
    }
  }
  return results;
}

function pickBestCandidate(values, schema) {
  let fallback = null;
  for (let i = values.length - 1; i >= 0; i -= 1) {
    const val = values[i];
    if (fallback === null) fallback = { found: true, value: val };
    if (validateJsonSchema(val, schema).valid) {
      return { found: true, value: val, valid: true };
    }
  }
  return fallback ? { ...fallback, valid: false } : { found: false, value: undefined, valid: false };
}

export function extractJsonForSchema(rawText, schema) {
  const clean = String(rawText ?? '').trim();

  // 1. Explicit <gempt_result_json>...</gempt_result_json> tag (last valid block wins).
  const tagMatches = [];
  const openEsc = RESULT_JSON_OPEN;
  let searchFrom = 0;
  while (searchFrom < clean.length) {
    const openIdx = clean.indexOf(openEsc, searchFrom);
    if (openIdx < 0) break;
    const bodyStart = openIdx + openEsc.length;
    const closeIdx = clean.indexOf(RESULT_JSON_CLOSE, bodyStart);
    if (closeIdx < 0) break;
    const parsed = tryJsonParse(clean.slice(bodyStart, closeIdx).trim());
    if (parsed.ok) tagMatches.push(parsed.value);
    searchFrom = closeIdx + RESULT_JSON_CLOSE.length;
  }
  if (tagMatches.length) {
    const picked = pickBestCandidate(tagMatches, schema);
    if (picked.found) return { found: true, value: picked.value, source: 'tag' };
  }

  // 2. Direct JSON parse.
  let directFallback = null;
  if (clean) {
    const direct = tryJsonParse(clean);
    if (direct.ok) {
      if (validateJsonSchema(direct.value, schema).valid) {
        return { found: true, value: direct.value, source: 'direct' };
      }
      if (schema?.type && schema.type !== 'string') {
        directFallback = { found: true, value: direct.value, source: 'direct' };
      }
    }
  }

  // 3. String schema convenience (aligned with native run_workflow {"type":"string"}).
  if (schema?.type === 'string') {
    return { found: true, value: clean, source: 'plain_string' };
  }

  // 4. Fenced code blocks (prefer last schema-valid block; keep last parseable as fallback).
  const fenceValues = [];
  for (const match of clean.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/gi)) {
    const parsed = tryJsonParse(match[1].trim());
    if (parsed.ok) fenceValues.push(parsed.value);
  }
  const fencePick = pickBestCandidate(fenceValues, schema);
  if (fencePick.valid) return { found: true, value: fencePick.value, source: 'fence' };

  // 5. Balanced outermost object/array scan (prefer last schema-valid candidate).
  const balancedValues = extractBalancedJsonCandidates(clean);
  const balancedPick = pickBestCandidate(balancedValues, schema);
  if (balancedPick.valid) return { found: true, value: balancedPick.value, source: 'balanced' };

  if (fencePick.found) return { found: true, value: fencePick.value, source: 'fence' };
  if (balancedPick.found) return { found: true, value: balancedPick.value, source: 'balanced' };
  if (directFallback) return directFallback;

  return { found: false, value: undefined, source: 'none' };
}

export function parseAndValidateSchemaOutput(rawText, schema) {
  const normalized = normalizeWorkflowSchema(schema);
  if (!normalized) return String(rawText ?? '');
  const extracted = extractJsonForSchema(rawText, normalized);
  if (!extracted.found) {
    throw new SchemaValidationError('Output did not contain valid JSON matching the required schema.', {
      errors: ['$: could not extract valid JSON value from output'],
      rawText: String(rawText ?? ''),
      schema: normalized,
    });
  }
  const check = validateJsonSchema(extracted.value, normalized);
  if (!check.valid) {
    throw new SchemaValidationError(`Output failed JSON schema validation: ${check.errors.join('; ')}`, {
      errors: check.errors,
      rawText: String(rawText ?? ''),
      schema: normalized,
    });
  }
  return extracted.value;
}

export function buildSchemaPromptInstruction(schema, { nativeEnforced = false } = {}) {
  const normalized = normalizeWorkflowSchema(schema);
  if (!normalized) return '';
  if (normalized.type === 'string' && !normalized.enum && !Object.hasOwn(normalized, 'const') && !normalized.pattern) {
    return '';
  }
  const compact = JSON.stringify(normalized);
  if (nativeEnforced) {
    return `\n\n[Structured Output Contract]\nReturn a JSON value strictly conforming to this JSON Schema:\n${compact}`;
  }
  return [
    '',
    '[Structured Output Contract]',
    `At the end of your response, emit the final answer as valid JSON wrapped in ${RESULT_JSON_OPEN}...${RESULT_JSON_CLOSE} tags.`,
    'Do not include comments or trailing commas inside the JSON block.',
    `Required JSON Schema: ${compact}`,
  ].join('\n');
}

export function buildSchemaRepairPrompt(schema, errors = [], previousText = '') {
  const compact = JSON.stringify(schema);
  const excerpt = String(previousText || '').trim().slice(0, 1200);
  return [
    'Your previous response did not match the required JSON Schema.',
    `Validation errors:\n- ${(errors.length ? errors : ['invalid or missing JSON']).join('\n- ')}`,
    `Required JSON Schema: ${compact}`,
    excerpt ? `Previous output excerpt:\n${excerpt}` : '',
    `Reply ONLY with the corrected valid JSON wrapped in ${RESULT_JSON_OPEN}...${RESULT_JSON_CLOSE} tags. Do not redo repository edits.`,
  ].filter(Boolean).join('\n\n');
}
