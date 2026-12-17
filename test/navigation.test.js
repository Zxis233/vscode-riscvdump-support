"use strict";
const assert = require("node:assert/strict");
const Module = require("module");
const load = Module._load;
const providers = {};
let enabled;
const vscode = {
  workspace: { getConfiguration: () => ({ get: (key, fallback) => {
    assert.equal(key, "hover.showInstructionSemantics");
    return enabled ?? fallback;
  } }) },
  languages: new Proxy({}, { get: (_, key) => (_, provider) => { providers[key] = provider; } }),
  Range: class { constructor(line, start, _, end) { Object.assign(this, {line, start, end}); } },
  Location: class { constructor(_, range) { this.range = range; } },
  DocumentHighlightKind: { Write: 2, Read: 1 },
  DocumentHighlight: class { constructor(range, kind) { Object.assign(this, {range, kind}); } },
  MarkdownString: class { value = ""; appendText(s) { this.value += s; } },
  Hover: class { constructor(md) { this.value = md.value; } }
};
Module._load = function(name, ...args) {
  return name === "vscode" ? vscode : load.call(this, name, ...args);
};
require("../src/extension").activate({ subscriptions: [] });
Module._load = load;
const lines = [
  "ffffffff80000000 <foo<int>>:",
  "ffffffff80000000: 00000013 addi a0,x10,1 ; a0",
  "ffffffff80000004: 00000023 sw a0,0(sp)",
  "8: 000000ef jal <foo<int>+0x4>",
  "c: 000000ef jal ffffffff80000004",
  "10: 000000ef jal ffffffff80000000 <foo<int>>",
  "14: 00000063 beq a1,a2,a0",
  "a0: 8082 ret"
];
let reads = 0;
const doc = { version: 1, lineCount: lines.length, lineAt(i) { reads++; return { text: lines[i] }; } };
function pos(line, word) {
  const character = lines[line].indexOf(word);
  assert.ok(character >= 0);
  return { line, character };
}
const def = (line, word) => providers.registerDefinitionProvider.provideDefinition(doc, pos(line, word))?.range.line;
assert.equal(def(3, "foo"), 2);
reads = 0;
assert.equal(def(4, "ffff"), 2);
assert.ok(reads < lines.length);
assert.equal(def(5, "foo"), 0);
assert.equal(def(6, "a0"), 7);
assert.equal(def(1, ",1"), undefined);
for (const includeDeclaration of [true, false]) {
  const refs = providers.registerReferenceProvider.provideReferences(doc, pos(2, "ffff"), { includeDeclaration });
  assert.deepEqual(refs.map(r => r.range.line), includeDeclaration ? [2,3,4] : [3,4]);
}
const highlights = providers.registerDocumentHighlightProvider.provideDocumentHighlights(doc, pos(1,"a0"));
assert.deepEqual(highlights.map(h => h.kind), [2,1,1]);
assert.match(providers.registerHoverProvider.provideHover(doc, pos(1,"addi")).value, /sum/);
const hover = () => providers.registerHoverProvider.provideHover(doc, pos(1, "addi")).value;
enabled = false;
assert.doesNotMatch(hover(), /sum/);
assert.match(hover(), /Machine code: 0x00000013\naddi/);
enabled = true;
assert.match(hover(), /sum/);
for (const op of "sltu divuw csrrwi c.sspush ssamoswap.d.aqrl lpad fence.i sfence.vma mret hfence.gvma".split(" ")) {
  lines[2] = "4: 00000013 " + op;
  doc.version++;
  assert.match(providers.registerHoverProvider.provideHover(doc, pos(2, op)).value, /\n\n.+/, op);
}
lines[2] = "";
doc.version++;
assert.equal(def(4, "ffff"), undefined);
console.log("navigation tests OK");
