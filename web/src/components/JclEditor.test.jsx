// @vitest-environment jsdom
import { useState } from "react";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { EditorState } from "@codemirror/state";
import { syntaxTree } from "@codemirror/language";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import JclEditor from "./JclEditor.jsx";
import { jcl } from "../lib/jclLanguage.js";

function ControlledEditor({ onChange = vi.fn() }) {
  const [value, setValue] = useState("");
  return <JclEditor value={value} onChange={(next) => { onChange(next); setValue(next); }} />;
}

describe("JclEditor", () => {
  afterEach(() => cleanup());

  beforeAll(() => {
    // jsdom has no layout engine. CodeMirror uses range geometry for cursor
    // measurement, so return an empty range list instead of logging a runtime
    // measurement error during the asynchronous redraw.
    Range.prototype.getClientRects = () => [];
    Range.prototype.getBoundingClientRect = () => ({
      bottom: 0, height: 0, left: 0, right: 0, top: 0, width: 0, x: 0, y: 0,
      toJSON: () => ({}),
    });
  });

  it("loads a selected template into the controlled editor", async () => {
    const onChange = vi.fn();
    const { container } = render(<ControlledEditor onChange={onChange} />);
    const user = userEvent.setup();

    await user.selectOptions(screen.getByRole("combobox", { name: "Load a JCL template" }), "hello");

    await waitFor(() => {
      const editorText = container.querySelector(".cm-content").textContent;
      expect(editorText).toContain("//HELLO");
      expect(editorText).toContain("HELLO, WORLD");
    });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0][0]).toContain("//STEP1    EXEC PGM=IEBGENER");
  });

  it("assigns syntax tokens to representative JCL statements and comments", () => {
    const sample = "//MYJOB JOB (ACCT),'HELLO'\n//STEP1 EXEC PGM=IEFBR14\n//SYSIN DD *\n//* note";
    const state = EditorState.create({
      doc: sample,
      extensions: [jcl],
    });
    const tokenNames = [];
    syntaxTree(state).iterate({
      enter(node) {
        if (!node.type.isAnonymous) tokenNames.push(node.name);
      },
    });

    expect(tokenNames).toEqual(expect.arrayContaining(["stmtName", "operation", "param", "string", "comment"]));

    const { container } = render(<JclEditor value={sample} onChange={vi.fn()} />);
    const renderedTokens = [...container.querySelectorAll(".cm-content span")];
    for (const text of ["MYJOB", "JOB", "STEP1", "EXEC", "PGM", "DD", "note"]) {
      const token = renderedTokens.find((span) => text === "note"
        ? span.textContent.includes("note")
        : span.textContent === text);
      expect(token, `${text} should render as its own highlighted token`).toBeDefined();
      expect(token.className).not.toBe("");
    }
  });
});
