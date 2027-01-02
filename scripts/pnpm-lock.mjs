// Reads the YAML subset that pnpm writes. The package has no dependencies, so a
// full YAML parser is not available. Everything outside the subset is an error:
// a lenient reader could see another package source than pnpm does.

const STARTS_MAPPING = /^(?:'(?:[^']|'')*'|[^'"{[][^:]*):( |$)/;
const PLAIN = /^[^\s'"#&*!|>{}[\]%@`,?-][^\t]*$|^-[^\s][^\t]*$/;

// Only ASCII spaces separate YAML tokens. trim() would also remove others, such
// as U+00A0, and turn a key that pnpm ignores into one that matters here.

/** Reads one quoted or plain scalar at the start of `text`; `stop` ends a plain one. */
function readScalar(text, stop) {
  if (text[0] === "'") {
    const match = /^'((?:[^']|'')*)'/.exec(text);
    if (!match) throw new Error('unterminated quote');
    return { value: match[1].replaceAll("''", "'"), rest: text.slice(match[0].length) };
  }
  if (text[0] === '"') {
    const match = /^"(?:[^"\\]|\\.)*"/.exec(text);
    if (!match) throw new Error('unterminated quote');
    // JSON escapes mean the same in YAML. Others, such as \x41, throw here.
    return { value: JSON.parse(match[0]), rest: text.slice(match[0].length) };
  }
  const end = text.search(stop);
  const value = (end < 0 ? text : text.slice(0, end)).replace(/ +$/, '');
  if (!PLAIN.test(value) || value.includes(' #') || /:( |$)/.test(value)) {
    throw new Error('unsupported value');
  }
  return { value, rest: end < 0 ? '' : text.slice(end) };
}

function setKey(target, key, value) {
  if (key === '<<') throw new Error('unsupported merge key');
  if (target.has(key)) throw new Error(`duplicate key ${key}`);
  target.set(key, value);
}

/** Reads `{a: b}` or `[a, b]` on one line. */
function readFlow(text) {
  const isMap = text[0] === '{';
  if (!isMap && text[0] !== '[') return readScalar(text, /[,}\]]/);
  const close = isMap ? '}' : ']';
  const value = isMap ? new Map() : [];
  let rest = text.slice(1).replace(/^ +/, '');
  while (rest[0] !== close) {
    if (isMap) {
      // A comma ends the key here: `{x, tarball: y}` has two entries.
      const key = readScalar(rest, /:( |$)|[,{}[\]]/);
      if (!/^: +\S/.test(key.rest)) throw new Error('unsupported mapping');
      const item = readFlow(key.rest.slice(1).replace(/^ +/, ''));
      setKey(value, key.value, item.value);
      rest = item.rest;
    } else {
      const item = readFlow(rest);
      value.push(item.value);
      rest = item.rest;
    }
    rest = rest.replace(/^ +/, '');
    if (rest[0] === ',') rest = rest.slice(1).replace(/^ +/, '');
    else if (rest[0] !== close) throw new Error('unsupported list or mapping');
  }
  return { value, rest: rest.slice(1) };
}

function readInline(text) {
  const { value, rest } = /^[{[]/.test(text) ? readFlow(text) : readScalar(text, /$/);
  if (rest !== '') throw new Error('unexpected text after a value');
  return value;
}

/** Returns one Map per YAML document. */
export function parsePnpmLock(text) {
  // YAML readers end a line at some of these, which would reveal hidden keys.
  if (/\r(?!\n)|[\0-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u2028\u2029\ufeff]/.test(text)) {
    throw new Error('line 1: the file contains unsupported control characters');
  }
  const lines = text.split(/\r?\n/);
  let index = 0;

  const indentation = (line) => /^ */.exec(line)[0].length;
  const skipBlank = () => {
    while (index < lines.length && lines[index] === '') index += 1;
  };

  function readBlock(indent) {
    const isList = /^- /.test(lines[index].slice(indent));
    const value = isList ? [] : new Map();
    for (; ; ) {
      skipBlank();
      const line = lines[index];
      if (line === undefined || line === '---' || indentation(line) < indent) return value;
      if (indentation(line) > indent) throw new Error('unexpected indentation');
      if (/^(---|\.\.\.)/.test(line)) throw new Error('unsupported document marker');
      const content = line.slice(indent);
      if (isList) {
        // A list may have its parent's indentation; the parent's next key ends it.
        if (!content.startsWith('- ')) return value;
        const item = content.slice(2);
        if (STARTS_MAPPING.test(item)) {
          // `- key: value` starts a mapping that is indented by two more spaces.
          lines[index] = `${' '.repeat(indent + 2)}${item}`;
          value.push(readBlock(indent + 2));
        } else {
          index += 1;
          value.push(readInline(item));
        }
        continue;
      }
      let key;
      if (content.startsWith('? ')) {
        // Keys above 1024 characters, such as long peer lists, take two lines.
        key = { value: readInline(content.slice(2)), rest: lines[index + 1]?.slice(indent) ?? '' };
        if (typeof key.value !== 'string' || indentation(lines[index + 1] ?? '') !== indent) {
          throw new Error('unsupported mapping');
        }
        index += 1;
        if (STARTS_MAPPING.test(key.rest.slice(2))) {
          // `: key: value` starts a mapping, like `- key: value` in a list.
          if (!key.rest.startsWith(': ')) throw new Error('unsupported mapping');
          lines[index] = `${' '.repeat(indent + 2)}${key.rest.slice(2)}`;
          setKey(value, key.value, readBlock(indent + 2));
          continue;
        }
      } else {
        key = readScalar(content, /:( |$)/);
      }
      if (!/^:( \S|$)/.test(key.rest)) throw new Error('unsupported mapping');
      const rest = key.rest.slice(2);
      index += 1;
      if (/^[|>][+-]?$/.test(rest)) {
        // The text is returned undecoded, so no field that matters may use it.
        if (key.value !== 'deprecated') throw new Error('unsupported block text');
        const start = index;
        while (index < lines.length && (/^ *$/.test(lines[index]) || indentation(lines[index]) > indent)) index += 1;
        setKey(value, key.value, lines.slice(start, index).join('\n'));
      } else if (rest !== '') {
        setKey(value, key.value, readInline(rest));
      } else {
        skipBlank();
        const next = lines[index] ?? '';
        const nested = indentation(next);
        const listAtSameLevel = nested === indent && next.slice(indent).startsWith('- ');
        setKey(value, key.value, nested > indent || listAtSameLevel ? readBlock(nested) : null);
      }
    }
  }

  const documents = [];
  try {
    for (; ; ) {
      skipBlank();
      if (lines[index] === '---') {
        index += 1;
        skipBlank();
      }
      if (index >= lines.length) return documents;
      // Newer pnpm versions write the main document in a JSON dialect.
      if (lines[index].startsWith('{')) throw new Error('this newer pnpm format is not supported yet');
      const document = lines[index] === '---' ? new Map() : readBlock(0);
      if (!(document instanceof Map)) throw new Error('unsupported document');
      documents.push(document);
    }
  } catch (error) {
    throw new Error(`line ${Math.min(index + 1, lines.length)}: ${error.message}`);
  }
}
