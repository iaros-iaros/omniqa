// OmniQA: the slice of a CSS tokenizer that roleUtils' getCSSContent reads (strings, attr(), idents, the / delimiter), standing
// in for Playwright's @isomorphic/cssTokenizer (968 lines) in the injected bundle. The classes and the `css` object carry the
// names roleUtils uses.
// ponytail: no url(), counter() or comments, escapes are \<up to six hex digits> and \<char>; a value with more reads as "not
// plain text", which is what roleUtils does with a token it does not expect.
/* oxlint-disable typescript/no-extraneous-class -- the token classes carry no behaviour: roleUtils tells them apart with instanceof */
export class WhitespaceToken {}
export class DelimToken {
  constructor(value) {
    this.value = value;
  }
}
export class StringToken {
  constructor(value) {
    this.value = value;
  }
}
export class FunctionToken {
  constructor(value) {
    this.value = value;
  }
}
export class IdentToken {
  constructor(value) {
    this.value = value;
  }
}
export class CloseParenToken {}

const IDENT = /[-A-Za-z_\u0080-￿][-\w\u0080-￿]*/y;

export function tokenize(text) {
  const tokens = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (/\s/.test(c)) {
      tokens.push(new WhitespaceToken());
      while (i < text.length && /\s/.test(text[i])) i++;
      continue;
    }
    if (c === '"' || c === "'") {
      let value = "";
      i++;
      while (i < text.length && text[i] !== c) {
        if (text[i] === "\\") {
          const hex = /^[0-9a-fA-F]{1,6} ?/.exec(text.slice(i + 1));
          if (hex !== null) {
            value += String.fromCodePoint(parseInt(hex[0], 16));
            i += 1 + hex[0].length;
          } else {
            value += text[i + 1] ?? "";
            i += 2;
          }
          continue;
        }
        value += text[i++];
      }
      i++;
      tokens.push(new StringToken(value));
      continue;
    }
    if (c === ")") {
      tokens.push(new CloseParenToken());
      i++;
      continue;
    }
    IDENT.lastIndex = i;
    const m = IDENT.exec(text);
    if (m !== null) {
      i += m[0].length;
      if (text[i] === "(") {
        tokens.push(new FunctionToken(m[0].toLowerCase()));
        i++;
      } else {
        tokens.push(new IdentToken(m[0]));
      }
      continue;
    }
    tokens.push(new DelimToken(c));
    i++;
  }
  return tokens;
}

export const css = { tokenize, WhitespaceToken, DelimToken, StringToken, FunctionToken, IdentToken, CloseParenToken };
