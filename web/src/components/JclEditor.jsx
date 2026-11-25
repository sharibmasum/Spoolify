import { useEffect, useRef } from "react";
import { minimalSetup } from "codemirror";
import { Annotation, Compartment, EditorState } from "@codemirror/state";
import { EditorView, lineNumbers } from "@codemirror/view";
import { JCL_TEMPLATES } from "../lib/jclTemplates.js";
import { jcl } from "../lib/jclLanguage.js";
import "./jcl-editor.css";

// Marks edits that came from the `value` prop (e.g. a template load), so we
// don't echo them back through onChange.
const fromProps = Annotation.define();

// Template picker + CodeMirror editor with JCL highlighting (SPOOL-14).
// Same props as the old textarea version: value, onChange, disabled.
// idPrefix keeps element IDs unique when a page shows several editors
// (the job chain builder has one per step).
// Choosing a template replaces the current text; the picker then goes back
// to its placeholder so the same template can be chosen again to reset.
export default function JclEditor({ value, onChange, disabled, idPrefix = "jcl-editor" }) {
  const containerRef = useRef(null);
  const viewRef = useRef(null);
  const editableRef = useRef(new Compartment());

  // Always call the latest onChange without re-creating the editor.
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  // Create the editor once. Later prop changes are pushed in by the effects
  // below instead of re-mounting (which would lose cursor and undo history).
  useEffect(() => {
    const view = new EditorView({
      parent: containerRef.current,
      state: EditorState.create({
        doc: value,
        extensions: [
          minimalSetup,
          lineNumbers(),
          jcl,
          editableRef.current.of(editableExtensions(disabled)),
          EditorView.contentAttributes.of({
            id: `${idPrefix}-text`,
            "aria-labelledby": `${idPrefix}-label`,
            "aria-multiline": "true",
            spellcheck: "false",
            autocorrect: "off",
            autocapitalize: "off",
          }),
          EditorView.updateListener.of((update) => {
            const external = update.transactions.some((tr) => tr.annotation(fromProps));
            if (update.docChanged && !external) {
              onChangeRef.current(update.state.doc.toString());
            }
          }),
        ],
      }),
    });
    viewRef.current = view;
    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Template loads and form resets change `value` from outside: copy it into
  // the editor (CodeMirror doesn't re-render from props like a textarea).
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (value !== current) {
      view.dispatch({
        changes: { from: 0, to: current.length, insert: value },
        annotations: fromProps.of(true),
      });
    }
  }, [value]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: editableRef.current.reconfigure(editableExtensions(disabled)),
    });
  }, [disabled]);

  function loadTemplate(e) {
    const template = JCL_TEMPLATES.find((t) => t.id === e.target.value);
    if (template) onChange(template.jcl);
  }

  return (
    <div className="jcl-editor">
      <div className="jcl-editor__toolbar">
        <span
          className="jcl-editor__label"
          id={`${idPrefix}-label`}
          onClick={() => viewRef.current?.focus()}
        >
          JCL
        </span>
        <select
          className="select"
          value=""
          onChange={loadTemplate}
          disabled={disabled}
          aria-label="Load a JCL template"
        >
          <option value="" disabled>
            Load a template…
          </option>
          {JCL_TEMPLATES.map((t) => (
            <option key={t.id} value={t.id}>
              {t.label}
            </option>
          ))}
        </select>
      </div>
      <div
        ref={containerRef}
        className={"jcl-editor__code" + (disabled ? " jcl-editor__code--disabled" : "")}
      />
    </div>
  );
}

function editableExtensions(disabled) {
  return [EditorView.editable.of(!disabled), EditorState.readOnly.of(Boolean(disabled))];
}
