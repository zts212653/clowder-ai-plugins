/** Tiny DOM shim for exercising the real panel module without a browser. */
export class FakeNode {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.attributes = Object.create(null);
    this.listeners = Object.create(null);
    this.dataset = {};
    this.style = { setProperty() {} };
    this.className = '';
    this.textContent = '';
    this.type = '';
    this.value = '';
    this.checked = false;
    this.disabled = false;
    this.maxLength = 0;
    this.placeholder = '';
    this.id = '';
    this.readOnly = false;
  }
  append(...nodes) {
    for (const node of nodes.flat()) {
      if (node === undefined || node === null) continue;
      const child = typeof node === 'string' ? new FakeNode('#text') : node;
      if (typeof node === 'string') child.textContent = node;
      child.parentNode = this;
      this.children.push(child);
    }
  }
  replaceChildren(...nodes) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this.append(...nodes);
  }
  addEventListener(type, listener) { (this.listeners[type] ??= []).push(listener); }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return this.attributes[name] ?? null; }
  removeAttribute(name) { delete this.attributes[name]; }
  get firstElementChild() { return this.children.find(node => node.tagName !== '#TEXT') ?? null; }
  get nextElementSibling() {
    if (!this.parentNode) return null;
    const index = this.parentNode.children.indexOf(this);
    return this.parentNode.children[index + 1] ?? null;
  }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  getBoundingClientRect() { return { top: 0, bottom: 0, height: 0 }; }
  getClientRects() { return []; }
  focus() {}
}

export function createDocument() {
  const document = {
    getElementById(id) { return id === 'app' ? app : null; },
    createElement(tag) { return new FakeNode(tag); },
    createTextNode(text) { const node = new FakeNode('#text'); node.textContent = text; return node; },
  };
  const app = new FakeNode('main');
  app.id = 'app';
  return document;
}

export function allText(node) {
  return [node.textContent, ...node.children.map(allText)].join('');
}

export function findButton(node, label) {
  if (node.tagName === 'BUTTON' && node.textContent === label) return node;
  for (const child of node.children) {
    const found = findButton(child, label);
    if (found) return found;
  }
  return null;
}

export function click(node) {
  const listener = node.listeners.click?.[0];
  if (!listener) throw new Error(`no click listener on ${node.tagName} ${node.textContent}`);
  return listener();
}
