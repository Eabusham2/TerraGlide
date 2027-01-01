/**
 * A module as the browser needs it: without what was written for people.
 *
 * Three fifths of this project's source is comments, and the hosted page sent all
 * of them to everybody who opened it. They are left out of what is built, along with
 * the indentation. Nothing else is touched: every name, number and line of code stays as
 * it is written, which is what a minifier would not do and why there is none here. What
 * goes wrong in somebody's browser can still be found in src by the names in it.
 *
 * It has to know a comment from two slashes in a string, a template or a regular
 * expression, and that is all it knows of the language. `whole()` is what makes sure.
 */

/** After one of these a slash begins a regular expression. After any other word it divides. */
const BEFORE_A_VALUE = new Set(['return', 'typeof', 'case', 'in', 'of', 'do', 'else', 'void', 'delete', 'new', 'throw', 'instanceof', 'yield', 'await']);
const WORD = /[\p{ID_Continue}$\u200c\u200d]/u;
/** Whoever wrote it asked for these to stay with it. */
const KEPT = /^\/\*!|@license|@preserve|SPDX|copyright (?:\(c\)|©|\d{4})/i;

/**
 * Without the comments in it: a shader is written for people too, and the graphics driver
 * does not read them either. `text` is as much of it as there is between two values, and a
 * comment with a value in it is left alone: who knows how many lines that is.
 */
function plainShader(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\/|\/\/.*(?=\n)/g, (comment) => (comment.startsWith('/*') ? ' ' : ''))
    .replace(/[ \t]+(?=\n)/g, '')
    .replace(/\n\s+/g, '\n');
}

/** @param {string} source a module or script @returns {string} the same one */
export function strip(source) {
  const out = [];
  let i = 0;
  /** What came last, of what is not space or a comment: decides what a slash is. */
  let last = '';
  let word = '';
  /** Whether the template that begins next is a shader. */
  let shader = false;
  /** For every brace that is open, whether it is a template's value. */
  const braces = [];
  /** For every bracket that is open, whether a slash after it begins an expression: `if (x) /y/.test(z)`. */
  const brackets = [];
  let closed = false;

  const put = (text) => out.push(text);
  /** Of spaces there is never a need for two, nor for one where a line begins. */
  const space = () => {
    if (out.length && !/\s$/.test(out.at(-1))) out.push(' ');
  };
  /** From a backtick, or the end of a value in a template, to the next value or the end of it. */
  const template = (isShader) => {
    const from = i;
    while (i < source.length) {
      const c = source[i];
      if (c === '\\') i += 2;
      else if (c === '`') {
        put(isShader ? plainShader(source.slice(from, i)) : source.slice(from, i));
        put('`');
        i += 1;
        last = '`';
        word = '';
        return;
      } else if (c === '$' && source[i + 1] === '{') {
        put(isShader ? plainShader(source.slice(from, i)) : source.slice(from, i));
        put('${');
        i += 2;
        braces.push(isShader ? 'shader' : 'template');
        last = '{';
        word = '';
        return;
      } else i += 1;
    }
    throw new Error('a template that does not end');
  };

  while (i < source.length) {
    const c = source[i];
    const next = source[i + 1];
    if (c === '/' && next === '/') {
      const end = source.indexOf('\n', i);
      i = end < 0 ? source.length : end;
      continue;
    }
    if (c === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      if (end < 0) throw new Error('a comment that does not end');
      const comment = source.slice(i, end + 2);
      i = end + 2;
      if (/^\/\*\s*glsl\s*\*\/$/.test(comment)) shader = true;
      // Two words with nothing but a comment between them are still two, and a line that ended in one still ended.
      else if (KEPT.test(comment)) put(comment);
      else if (comment.includes('\n')) put('\n');
      else space();
      continue;
    }
    if (c === '\n' || c === '\r') {
      // No line begins or ends with space, and none is empty.
      while (i < source.length && /\s/.test(source[i])) i += 1;
      put('\n');
      continue;
    }
    if (c === ' ' || c === '\t') {
      while (source[i] === ' ' || source[i] === '\t') i += 1;
      if (source[i] !== '\n' && source[i] !== '\r') space();
      continue;
    }
    if (c === '"' || c === "'") {
      const from = i;
      i += 1;
      while (source[i] !== c) {
        if (i >= source.length || source[i] === '\n') throw new Error('a string that does not end');
        i += source[i] === '\\' ? 2 : 1;
      }
      i += 1;
      put(source.slice(from, i));
      last = c;
      word = '';
      shader = false;
      continue;
    }
    if (c === '`') {
      put(c);
      i += 1;
      const is = shader;
      shader = false;
      template(is);
      continue;
    }
    if (c === '/') {
      const value = word ? !BEFORE_A_VALUE.has(word) : last === ')' ? !closed : last === ']' || last === '}' || last === '"' || last === "'" || last === '`' || last === 'x';
      if (!value) {
        const from = i;
        let inClass = false;
        i += 1;
        while (source[i] !== '/' || inClass) {
          if (i >= source.length || source[i] === '\n') throw new Error(`a regular expression that does not end: ${source.slice(from, from + 40)}`);
          if (source[i] === '\\') i += 1;
          else if (source[i] === '[') inClass = true;
          else if (source[i] === ']') inClass = false;
          i += 1;
        }
        i += 1;
        while (i < source.length && WORD.test(source[i])) i += 1;
        put(source.slice(from, i));
        // As good as a value.
        last = 'x';
        word = '';
        continue;
      }
    }
    if (WORD.test(c)) {
      const from = i;
      while (i < source.length && WORD.test(source[i])) i += 1;
      // `a.return` is a name like any other.
      word = last === '.' ? '.' : source.slice(from, i);
      put(source.slice(from, i));
      last = 'w';
      shader = false;
      continue;
    }
    if (c === '(') brackets.push(['if', 'while', 'for', 'with'].includes(word));
    if (c === ')') closed = brackets.pop() ?? false;
    if (c === '{') braces.push('');
    if (c === '}') {
      const of = braces.pop();
      if (of) {
        put(c);
        i += 1;
        template(of === 'shader');
        continue;
      }
    }
    put(c);
    last = c;
    word = '';
    if (!/[({=+,?:[]/.test(c)) shader = false;
    i += 1;
  }
  return out.join('').replace(/[ \t]+\n/g, '\n').replace(/\n[ \t]+\n/g, '\n');
}
