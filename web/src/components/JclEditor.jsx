import { JCL_TEMPLATES } from "../jclTemplates.js";

// Template picker + plain-text editor for JCL. Choosing a template replaces
// the current text; the picker then goes back to its placeholder so the same
// template can be chosen again to reset.
export default function JclEditor({ value, onChange, disabled }) {
  function loadTemplate(e) {
    const template = JCL_TEMPLATES.find((t) => t.id === e.target.value);
    if (template) onChange(template.jcl);
  }

  return (
    <div className="jcl-editor">
      <div className="jcl-editor__toolbar">
        <label className="jcl-editor__label" htmlFor="jcl-editor-text">
          JCL
        </label>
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
      <textarea
        id="jcl-editor-text"
        className="jcl-editor__text"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        disabled={disabled}
        rows={10}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        wrap="off"
      />
    </div>
  );
}
