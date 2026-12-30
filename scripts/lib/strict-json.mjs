// Check member names before materializing objects. JSON.parse then checks the
// complete JSON grammar, including delimiters, primitive tokens and trailing data.
export function parseObject(bytes, limit = 2 * 1024 * 1024) {
  if (!(typeof bytes === 'string' || Buffer.isBuffer(bytes)) || Buffer.byteLength(bytes) > limit) {
    throw new SyntaxError('Invalid JSON frame size');
  }
  const raw = typeof bytes === 'string' ? bytes :
    new TextDecoder('utf-8', {fatal:true, ignoreBOM:true}).decode(bytes);
  const scopes = [];
  const tokens = /"(?:[^"\\]|\\[\s\S])*"|[[\]{}]/gy;
  for (let i = 0; i < raw.length;) {
    if (!'"{}[]'.includes(raw[i])) { i++; continue; }
    tokens.lastIndex = i;
    const match = tokens.exec(raw);
    if (!match) throw new SyntaxError('Invalid JSON string');
    i = tokens.lastIndex;
    const token = match[0];
    if (token === '{' || token === '[') {
      if (scopes.length >= 128) throw new SyntaxError('JSON depth limit');
      scopes.push(token === '{' ? new Set() : null);
    } else if (token === '}' || token === ']') {
      scopes.pop();
    } else {
      while (i < raw.length && ' \t\r\n'.includes(raw[i])) i++;
      if (raw[i] !== ':') continue;
      const name = JSON.parse(token);
      const keys = scopes.at(-1);
      if (!keys || keys.has(name)) throw new SyntaxError('Invalid JSON member');
      keys.add(name);
    }
  }
  const obj = JSON.parse(raw, (_, value) => {
    if (typeof value === 'number' && !(Math.abs(value) <= Number.MAX_SAFE_INTEGER)) {
      throw new SyntaxError('JSON number out of range');
    }
    return value;
  });
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new SyntaxError('Expected object');
  return obj;
}

export const receiptLimit = 65536;
const sha = value => typeof value === 'string' && /^sha256:[0-9a-f]{64}$/.test(value);
export function validReceipt(report) {
  const fields = ['ok','code','revision','receipt_digest','ranges','cases','envelope_digest'];
  return report?.ok === true && report.code === 'verified' &&
    Object.keys(report).every(key => fields.includes(key)) &&
    sha(report.revision) && sha(report.receipt_digest) &&
    (!Object.hasOwn(report,'envelope_digest') || sha(report.envelope_digest)) &&
    [report.ranges, report.cases].every(n => Number.isSafeInteger(n) && n > 0);
}
