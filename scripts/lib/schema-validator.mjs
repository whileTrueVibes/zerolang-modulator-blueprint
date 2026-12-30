import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseObject } from './strict-json.mjs';

export const SUPPORTED_KEYWORDS = Object.freeze([
  '$defs',
  '$id',
  '$ref',
  '$schema',
  'additionalProperties',
  'const',
  'description',
  'enum',
  'items',
  'maxItems',
  'maxLength',
  'maximum',
  'minItems',
  'minLength',
  'minimum',
  'pattern',
  'properties',
  'required',
  'title',
  'type',
]);

const SUPPORTED_SET = new Set(SUPPORTED_KEYWORDS);
const VALID_TYPES = new Set(['null', 'boolean', 'object', 'array', 'number', 'integer', 'string']);
const DEFAULT_SCHEMA_PATH = fileURLToPath(new URL('../../schemas/evidence.schema.json', import.meta.url));

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function escapePointer(segment) {
  return segment.replace(/~/g, '~0').replace(/\//g, '~1');
}

function joinPointer(base, segment) {
  return base + '/' + escapePointer(segment);
}

function codePointLength(str) {
  let count = 0;
  for (let i = 0; i < str.length; i++) {
    count++;
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
    }
  }
  return count;
}

function matchesType(value, expected) {
  switch (expected) {
    case 'null': return value === null;
    case 'boolean': return typeof value === 'boolean';
    case 'object': return isPlainObject(value);
    case 'array': return Array.isArray(value);
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'integer': return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value);
    case 'string': return typeof value === 'string';
    default: return false;
  }
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    for (const key of keysA) {
      if (!Object.hasOwn(b, key) || !deepEqual(a[key], b[key])) return false;
    }
    return true;
  }
  return false;
}

// Walk the schema structurally: keys under `properties` and `$defs` are field
// and definition names, never schema keywords.
export function collectSchemaKeywords(schema) {
  if (!isPlainObject(schema)) throw new TypeError('Schema root must be a plain object');
  const used = new Set();
  const walk = node => {
    if (!isPlainObject(node)) throw new TypeError('Schema node must be a plain object');
    for (const key of Object.keys(node)) {
      used.add(key);
      const val = node[key];
      if (key === '$defs' || key === 'properties') {
        if (!isPlainObject(val)) throw new TypeError(`Schema keyword ${key} must be a plain object`);
        for (const childKey of Object.keys(val)) {
          walk(val[childKey]);
        }
      } else if (key === 'items') {
        walk(val);
      }
    }
  };
  walk(schema);
  return used;
}

function parseRefTarget(ref, rawDefs) {
  if (typeof ref !== 'string' || !ref.startsWith('#/$defs/')) {
    throw new Error('Only local #/$defs/<name> references are supported');
  }
  const name = ref.slice('#/$defs/'.length);
  if (!name || name.includes('/') || name.includes('~') || !rawDefs.has(name)) {
    throw new Error('Unresolved $ref target');
  }
  return name;
}

function compileNode(node, rawDefs, refEdges, isRoot = false) {
  if (!isPlainObject(node)) throw new TypeError('Schema node must be a plain object');
  for (const key of Object.keys(node)) {
    if (!SUPPORTED_SET.has(key)) {
      throw new Error(`Unsupported schema keyword: ${key}`);
    }
    if (key === '$defs' && !isRoot) {
      throw new Error('Nested $defs is not supported');
    }
  }

  for (const meta of ['$schema', '$id', 'title', 'description']) {
    if (Object.hasOwn(node, meta) && typeof node[meta] !== 'string') {
      throw new TypeError(`Schema keyword ${meta} must be a string`);
    }
  }

  let refTarget = null;
  if (Object.hasOwn(node, '$ref')) {
    refTarget = parseRefTarget(node.$ref, rawDefs);
    refEdges.add(refTarget);
  }

  let types = null;
  if (Object.hasOwn(node, 'type')) {
    const rawType = node.type;
    if (typeof rawType === 'string') {
      if (!VALID_TYPES.has(rawType)) throw new Error('Invalid type keyword value');
      types = [rawType];
    } else if (Array.isArray(rawType) && rawType.length > 0) {
      const seen = new Set();
      for (const item of rawType) {
        if (typeof item !== 'string' || !VALID_TYPES.has(item) || seen.has(item)) {
          throw new Error('Invalid type array value');
        }
        seen.add(item);
      }
      types = rawType.slice();
    } else {
      throw new TypeError('Schema keyword type must be a type name or non-empty array');
    }
  }

  const hasConst = Object.hasOwn(node, 'const');
  const constValue = hasConst ? node.const : undefined;

  let enumValues = null;
  if (Object.hasOwn(node, 'enum')) {
    if (!Array.isArray(node.enum) || node.enum.length === 0) {
      throw new TypeError('Schema keyword enum must be a non-empty array');
    }
    enumValues = node.enum.slice();
  }

  let requiredKeys = null;
  if (Object.hasOwn(node, 'required')) {
    if (!Array.isArray(node.required) || !node.required.every(k => typeof k === 'string')) {
      throw new TypeError('Schema keyword required must be an array of strings');
    }
    requiredKeys = node.required.slice();
  }

  let properties = null;
  if (Object.hasOwn(node, 'properties')) {
    if (!isPlainObject(node.properties)) {
      throw new TypeError('Schema keyword properties must be a plain object');
    }
    properties = new Map();
    for (const propName of Object.keys(node.properties)) {
      properties.set(propName, compileNode(node.properties[propName], rawDefs, refEdges));
    }
  }

  let additionalProperties = null;
  if (Object.hasOwn(node, 'additionalProperties')) {
    if (typeof node.additionalProperties !== 'boolean') {
      throw new TypeError('Schema keyword additionalProperties must be a boolean');
    }
    additionalProperties = node.additionalProperties;
  }

  let items = null;
  if (Object.hasOwn(node, 'items')) {
    items = compileNode(node.items, rawDefs, refEdges);
  }

  let minItems = null;
  if (Object.hasOwn(node, 'minItems')) {
    if (!Number.isSafeInteger(node.minItems) || node.minItems < 0) {
      throw new TypeError('Schema keyword minItems must be a non-negative safe integer');
    }
    minItems = node.minItems;
  }

  let maxItems = null;
  if (Object.hasOwn(node, 'maxItems')) {
    if (!Number.isSafeInteger(node.maxItems) || node.maxItems < 0) {
      throw new TypeError('Schema keyword maxItems must be a non-negative safe integer');
    }
    maxItems = node.maxItems;
  }

  let minimum = null;
  if (Object.hasOwn(node, 'minimum')) {
    if (typeof node.minimum !== 'number' || !Number.isFinite(node.minimum)) {
      throw new TypeError('Schema keyword minimum must be a finite number');
    }
    minimum = node.minimum;
  }

  let maximum = null;
  if (Object.hasOwn(node, 'maximum')) {
    if (typeof node.maximum !== 'number' || !Number.isFinite(node.maximum)) {
      throw new TypeError('Schema keyword maximum must be a finite number');
    }
    maximum = node.maximum;
  }

  let minLength = null;
  if (Object.hasOwn(node, 'minLength')) {
    if (!Number.isSafeInteger(node.minLength) || node.minLength < 0) {
      throw new TypeError('Schema keyword minLength must be a non-negative safe integer');
    }
    minLength = node.minLength;
  }

  let maxLength = null;
  if (Object.hasOwn(node, 'maxLength')) {
    if (!Number.isSafeInteger(node.maxLength) || node.maxLength < 0) {
      throw new TypeError('Schema keyword maxLength must be a non-negative safe integer');
    }
    maxLength = node.maxLength;
  }

  let pattern = null;
  if (Object.hasOwn(node, 'pattern')) {
    if (typeof node.pattern !== 'string') {
      throw new TypeError('Schema keyword pattern must be a string');
    }
    pattern = new RegExp(node.pattern, 'u');
  }

  return function check(value, path, defsMap, errors) {
    if (refTarget !== null) {
      defsMap.get(refTarget)(value, path, defsMap, errors);
    }
    if (types !== null && !types.some(t => matchesType(value, t))) {
      errors.push({ path, keyword: 'type', message: 'value does not match expected type' });
    }
    if (hasConst && !deepEqual(value, constValue)) {
      errors.push({ path, keyword: 'const', message: 'value does not match constant' });
    }
    if (enumValues !== null && !enumValues.some(item => deepEqual(value, item))) {
      errors.push({ path, keyword: 'enum', message: 'value is not in allowed enum' });
    }
    if (typeof value === 'string') {
      if (minLength !== null || maxLength !== null) {
        const len = codePointLength(value);
        if (minLength !== null && len < minLength) {
          errors.push({ path, keyword: 'minLength', message: 'string shorter than minLength' });
        }
        if (maxLength !== null && len > maxLength) {
          errors.push({ path, keyword: 'maxLength', message: 'string longer than maxLength' });
        }
      }
      if (pattern !== null && !pattern.test(value)) {
        errors.push({ path, keyword: 'pattern', message: 'string does not match pattern' });
      }
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      if (minimum !== null && value < minimum) {
        errors.push({ path, keyword: 'minimum', message: 'number below minimum' });
      }
      if (maximum !== null && value > maximum) {
        errors.push({ path, keyword: 'maximum', message: 'number above maximum' });
      }
    }
    if (Array.isArray(value)) {
      if (minItems !== null && value.length < minItems) {
        errors.push({ path, keyword: 'minItems', message: 'array shorter than minItems' });
      }
      if (maxItems !== null && value.length > maxItems) {
        errors.push({ path, keyword: 'maxItems', message: 'array longer than maxItems' });
      }
      if (items !== null) {
        for (let i = 0; i < value.length; i++) {
          items(value[i], `${path}/${i}`, defsMap, errors);
        }
      }
    }
    if (isPlainObject(value)) {
      if (requiredKeys !== null) {
        for (const reqKey of requiredKeys) {
          if (!Object.hasOwn(value, reqKey)) {
            errors.push({
              path: joinPointer(path, reqKey),
              keyword: 'required',
              message: 'missing required property',
            });
          }
        }
      }
      if (properties !== null) {
        for (const [propName, propCheck] of properties) {
          if (Object.hasOwn(value, propName)) {
            propCheck(value[propName], joinPointer(path, propName), defsMap, errors);
          }
        }
      }
      if (additionalProperties === false) {
        for (const key of Object.keys(value)) {
          if (properties === null || !properties.has(key)) {
            // Never include the unknown key name or evidence value in errors.
            errors.push({
              path,
              keyword: 'additionalProperties',
              message: 'unexpected additional property',
            });
          }
        }
      }
    }
  };
}

function assertAcyclic(graph) {
  const state = new Map(); // 0 = visiting, 1 = visited
  const visit = name => {
    const current = state.get(name);
    if (current === 0) throw new Error('Cyclic $ref detected in schema');
    if (current === 1) return;
    state.set(name, 0);
    for (const next of graph.get(name) ?? []) {
      visit(next);
    }
    state.set(name, 1);
  };
  for (const name of graph.keys()) visit(name);
}

export function compileSchema(schema) {
  if (!isPlainObject(schema)) throw new TypeError('Schema root must be a plain object');
  if (!Object.hasOwn(schema, '$defs') || !isPlainObject(schema.$defs)) {
    throw new TypeError('Schema must define a plain object $defs');
  }
  const rawDefs = new Map();
  for (const defName of Object.keys(schema.$defs)) {
    rawDefs.set(defName, schema.$defs[defName]);
  }

  // Validate all root keywords as well so unknown keywords at root fail closed.
  compileNode(schema, rawDefs, new Set(), true);

  // Compile every definition up front so unknown keywords or broken $refs
  // fail closed even in definitions not exercised by a given input.
  const compiledDefs = new Map();
  const refGraph = new Map();
  for (const [defName, defNode] of rawDefs) {
    const edges = new Set();
    compiledDefs.set(defName, compileNode(defNode, rawDefs, edges));
    refGraph.set(defName, edges);
  }
  assertAcyclic(refGraph);

  const defNames = Object.freeze([...compiledDefs.keys()]);
  return Object.freeze({
    defNames,
    validate(defName, data) {
      if (typeof defName !== 'string' || !defName || !compiledDefs.has(defName)) {
        throw new Error('Unknown or missing $defs name');
      }
      const errors = [];
      compiledDefs.get(defName)(data, '', compiledDefs, errors);
      return { ok: errors.length === 0, errors };
    },
  });
}

export function validateWithSchema(schema, defName, data) {
  return compileSchema(schema).validate(defName, data);
}

export function loadEvidenceSchema(schemaPath = DEFAULT_SCHEMA_PATH) {
  const raw = readFileSync(schemaPath);
  const schema = parseObject(raw);
  return compileSchema(schema);
}
