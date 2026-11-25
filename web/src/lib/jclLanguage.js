import { HighlightStyle, StreamLanguage, syntaxHighlighting } from "@codemirror/language";
import { tags } from "@lezer/highlight";

// Small hand-rolled JCL highlighter for CodeMirror (SPOOL-14). Not a full
// parser: it just colors the parts that make JCL readable.
//
//   //STEP1    EXEC PGM=IEFBR14,REGION=0M     comment text
//   ^^ ^^^^^   ^^^^ ^^^^                       ^^^^^^^^^^^^
//   |  name    op   parameter                  comment (after the operands)
//   slashes
//
// Lines starting with //* are comments, /* ends in-stream data, and lines
// that don't start with // are in-stream data (left plain).

const OPERATIONS = new Set([
  "JOB", "EXEC", "DD", "PROC", "PEND", "SET", "IF", "THEN", "ELSE", "ENDIF",
  "INCLUDE", "JCLLIB", "OUTPUT", "CNTL", "ENDCNTL", "EXPORT", "XMIT", "COMMAND",
]);

// Field numbers within a // statement line.
const NAME = 1;
const OPERATION = 2;
const BEFORE_OPERANDS = 3; // the spaces between operation and operands
const OPERANDS = 4;
const COMMENT = 5;

const jclStream = {
  name: "jcl",
  startState: () => ({ field: 0 }),

  token(stream, state) {
    if (stream.sol()) {
      state.field = 0;
      if (stream.match("//*")) {
        stream.skipToEnd();
        return "comment";
      }
      if (stream.match("/*")) {
        stream.skipToEnd();
        return "delimiter";
      }
      if (stream.match("//")) {
        state.field = NAME;
        return "delimiter";
      }
      // In-stream data (e.g. the text after "SYSUT1 DD *").
      stream.skipToEnd();
      return null;
    }

    if (state.field === 0) {
      stream.skipToEnd();
      return null;
    }

    // A space moves to the next field. Spaces between operands don't
    // happen in JCL, so a space after the operands starts a comment.
    if (stream.eatSpace()) {
      if (state.field === NAME) state.field = OPERATION;
      else if (state.field === OPERANDS) state.field = COMMENT;
      return null;
    }

    if (state.field === BEFORE_OPERANDS) state.field = OPERANDS;

    if (state.field === COMMENT) {
      stream.skipToEnd();
      return "comment";
    }

    if (state.field === NAME) {
      stream.match(/^[^\s]+/);
      state.field = OPERATION;
      return "stmtName";
    }

    if (state.field === OPERATION) {
      const word = stream.match(/^[^\s,]+/, false)?.[0] ?? "";
      if (OPERATIONS.has(word.toUpperCase())) {
        stream.pos += word.length;
        state.field = BEFORE_OPERANDS;
        return "operation";
      }
      // Continuation line: "//      DISP=SHR" has operands but no operation.
      state.field = OPERANDS;
    }

    // Operands.
    if (stream.match(/^'(?:[^']|'')*'?/)) return "string";
    if (stream.match(/^&{1,2}[A-Za-z0-9@#$]+\.?/)) return "symbol";
    if (stream.match(/^[A-Za-z0-9@#$.]+(?==)/)) return "param";
    if (stream.match(/^[=,()*]/)) return "punctuation";
    stream.match(/^[^\s'=,()*&]+/) || stream.next();
    return null;
  },

  tokenTable: {
    delimiter: tags.processingInstruction,
    stmtName: tags.labelName,
    operation: tags.keyword,
    param: tags.propertyName,
    string: tags.string,
    symbol: tags.variableName,
    punctuation: tags.punctuation,
  },
};

export const jclLanguage = StreamLanguage.define(jclStream);

// Colors come from theme.css tokens, so they follow any theme changes.
const jclHighlightStyle = HighlightStyle.define([
  { tag: tags.comment, color: "var(--color-text-faint)", fontStyle: "italic" },
  { tag: tags.processingInstruction, color: "var(--color-text-muted)" },
  { tag: tags.labelName, color: "var(--status-output-ok)", fontWeight: "var(--font-weight-semibold)" },
  { tag: tags.keyword, color: "var(--color-accent)", fontWeight: "var(--font-weight-semibold)" },
  { tag: tags.propertyName, color: "var(--status-output-warn)" },
  { tag: tags.string, color: "var(--status-output-fail)" },
  { tag: tags.variableName, color: "var(--status-output-warn)", fontStyle: "italic" },
  { tag: tags.punctuation, color: "var(--color-text-muted)" },
]);

export const jcl = [jclLanguage, syntaxHighlighting(jclHighlightStyle)];
