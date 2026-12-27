// Small DOM helpers of the interface. No inline styles and no HTML strings: everything is built from nodes,
// so the page also works under a strict content security policy.

const SVG_NS = "http://www.w3.org/2000/svg";

/**
 * Create an element.
 * @param {string} tag
 * @param {object|null} [props] `class`, `text`, `dataset` (object), `on` ({ event: handler }); keys that are
 *        properties of the element with a boolean or function value are set as properties, everything else
 *        as an attribute (null, undefined and false leave the attribute out)
 * @param {...(Node|string|null|undefined|false|Array)} children
 */
export function h(tag, props, ...children) {
  const el = document.createElement(tag);
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (value === null || value === undefined) continue;
      if (key === "class") el.className = value;
      else if (key === "text") el.textContent = value;
      else if (key === "dataset") Object.assign(el.dataset, value);
      else if (key === "on") for (const [type, fn] of Object.entries(value)) el.addEventListener(type, fn);
      else if (typeof value === "boolean" && key in el) el[key] = value;
      else if (value !== false) el.setAttribute(key, value === true ? "" : String(value));
    }
  }
  append(el, children);
  return el;
}

export function append(parent, children) {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    if (Array.isArray(c)) append(parent, c);
    else parent.appendChild(typeof c === "object" ? c : document.createTextNode(String(c)));
  }
  return parent;
}

/** Replace the children of an element. */
export function replace(parent, ...children) {
  while (parent.firstChild) parent.removeChild(parent.firstChild);
  return append(parent, children);
}

/** Set an attribute only when it changes (keeps the accessibility tree quiet). */
export function setAttr(el, name, value) {
  if (value === null || value === undefined || value === false) {
    if (el.hasAttribute(name)) el.removeAttribute(name);
    return;
  }
  const s = value === true ? "" : String(value);
  if (el.getAttribute(name) !== s) el.setAttribute(name, s);
}

export function setText(el, text) {
  const s = text === null || text === undefined ? "" : String(text);
  if (el.textContent !== s) el.textContent = s;
}

// Icons: 20 x 20 line drawings, stroke 1.5, drawn with the text colour. Shapes: [tag, attributes].
const ICONS = {
  // three faders at different positions
  settings: [
    ["path", { d: "M5 2.5v15M10 2.5v15M15 2.5v15", "stroke-width": "1" }],
    ["path", { d: "M2.75 11.5h4.5v3h-4.5zM7.75 4.5h4.5v3h-4.5zM12.75 8.5h4.5v3h-4.5z", fill: "currentColor", stroke: "none" }],
  ],
  speaker: [["path", { d: "M2.75 7.75h3L10 4.25v11.5l-4.25-3.5h-3z", "stroke-linejoin": "round" }]],
  waves: [["path", { d: "M12.75 7.5a3.6 3.6 0 0 1 0 5M14.75 5a7 7 0 0 1 0 10", "stroke-linecap": "round" }]],
  cross: [["path", { d: "M13 7.75l4.5 4.5M17.5 7.75l-4.5 4.5", "stroke-linecap": "round" }]],
  slash: [["path", { d: "M3 17L17 3", "stroke-linecap": "round" }]],
  alert: [["path", { d: "M15.25 6.25v5M15.25 13.9v.1", "stroke-linecap": "round" }]],
  expand: [["path", { d: "M3 7.5V3h4.5M12.5 3H17v4.5M17 12.5V17h-4.5M7.5 17H3v-4.5", "stroke-linejoin": "miter" }]],
  contract: [["path", { d: "M7.5 3v4.5H3M17 7.5h-4.5V3M12.5 17v-4.5H17M3 12.5h4.5V17", "stroke-linejoin": "miter" }]],
  close: [["path", { d: "M5 5l10 10M15 5L5 15", "stroke-linecap": "round" }]],
};

/**
 * An icon made of one or more named shapes, e.g. icon("speaker", "waves"). Decorative: hidden from
 * assistive technology (the button that holds it carries the name).
 */
export function icon(...names) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 20 20");
  svg.setAttribute("class", "icon");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.5");
  for (const name of names) {
    for (const [tag, attrs] of ICONS[name] || []) {
      const node = document.createElementNS(SVG_NS, tag);
      for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
      svg.appendChild(node);
    }
  }
  return svg;
}
