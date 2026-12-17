"use strict";

const vscode = require("vscode");

const LANGUAGE_ID = "riscv-dump-asm";
const SECTION_RE = /^Disassembly of section\s+([^:]+):/;
const LABEL_RE = /^\s*([0-9A-Fa-f]+)\s+<(.+)>:/;
const cache = new WeakMap();
const INSTRUCTION_RE = /^\s*([0-9A-Fa-f]+):\s+([0-9A-Fa-f]{4,16})\s+([A-Za-z.][\w.]*)(.*)$/;
const DISASSEMBLED_LINE_RE = /^(\s*)([0-9A-Fa-f]+):\s*([0-9A-Fa-f]{4,16})(?:\s+(.*?))?\s*$/;

const DEFAULT_FORMAT_OPTIONS = Object.freeze({
  enabled: true,
  alignAddresses: true,
  addressWidth: "auto",
  alignMachineCode: true,
  machineCodeColumn: 8,
  alignMnemonics: true,
  mnemonicColumn: 27,
  alignOperands: true,
  operandsColumn: 36,
  alignComments: true,
  commentColumn: 60,
  spaceAfterComma: false,
  alignOperandFields: false,
  operandFieldWidth: 6,
  operandFieldWidths: []
});

const REGISTER_NAMES = [
  "zero", "ra", "sp", "gp", "tp", "fp", "pc",
  "x0", "x1", "x2", "x3", "x4", "x5", "x6", "x7",
  "x8", "x9", "x10", "x11", "x12", "x13", "x14", "x15",
  "x16", "x17", "x18", "x19", "x20", "x21", "x22", "x23",
  "x24", "x25", "x26", "x27", "x28", "x29", "x30", "x31",
  "t0", "t1", "t2", "t3", "t4", "t5", "t6",
  "s0", "s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8", "s9", "s10", "s11",
  "a0", "a1", "a2", "a3", "a4", "a5", "a6", "a7"
];

const CSR_NAMES = [
  "cycle", "time", "instret", "fflags", "frm", "fcsr",
  "mvendorid", "marchid", "mimpid", "mhartid", "mstatus", "misa", "medeleg",
  "mideleg", "mie", "mtvec", "mcounteren", "mscratch", "mepc", "mcause",
  "mtval", "mip", "mtinst", "mtval2", "sstatus", "sie", "stvec",
  "scounteren", "sscratch", "sepc", "scause", "stval", "sip", "satp",
  "ssp", "ustatus", "uie", "utvec", "uscratch", "uepc", "ucause", "utval", "uip"
];

const INSTRUCTION_NAMES = [
  "add", "addi", "addiw", "addw", "and", "andi", "auipc", "beq", "beqz", "bge",
  "bgeu", "bgez", "bgt", "bgtu", "bgtz", "ble", "bleu", "blez", "blt", "bltu",
  "bltz", "bne", "bnez", "call", "csrc", "csrci", "csrr", "csrrc", "csrrci",
  "csrrs", "csrrsi", "csrrw", "csrrwi", "csrs", "csrsi", "csrw", "csrwi",
  "div", "divu", "divuw", "divw", "ebreak", "ecall", "fence", "fence.i", "j",
  "jal", "jalr", "jr", "lb", "lbu", "ld", "lh", "lhu", "li", "lpad", "lui",
  "lw", "lwu", "mret", "mul", "mulh", "mulhsu", "mulhu", "mulw", "mv", "neg",
  "nop", "not", "or", "ori", "rem", "remu", "remuw", "remw", "ret", "sb", "sd",
  "sext.b", "sext.h", "sext.w", "sll", "slli", "slliw", "sllw", "slt", "slti",
  "sltiu", "sltu", "sra", "srai", "sraiw", "sraw", "sret", "srl", "srli",
  "srliw", "srlw", "sub", "subw", "sw", "tail", "wfi", "xor", "xori", "zext.b",
  "zext.h", "zext.w"
];

function activate(context) {
  const selector = { language: LANGUAGE_ID, scheme: "file" };

  context.subscriptions.push(
    vscode.languages.registerDocumentSymbolProvider(selector, new RiscvDumpSymbolProvider()),
    vscode.languages.registerDefinitionProvider(selector, navigation),
    vscode.languages.registerHoverProvider(selector, navigation),
    vscode.languages.registerReferenceProvider(selector, navigation),
    vscode.languages.registerDocumentHighlightProvider(selector, navigation),
    vscode.languages.registerDocumentFormattingEditProvider(selector, new RiscvDumpFormattingProvider()),
    vscode.languages.registerDocumentRangeFormattingEditProvider(selector, new RiscvDumpFormattingProvider()),
    vscode.languages.registerCompletionItemProvider(
      selector,
      new RiscvDumpCompletionProvider(),
      ".", "x", "a", "s", "t", "m", "c"
    )
  );
}

function deactivate() {}

class RiscvDumpSymbolProvider {
  provideDocumentSymbols(document) {
    const structure = parseDocumentStructure(document);
    const symbols = [];

    for (const [i, label] of structure.looseLabels.entries()) {
      const next = (structure.events[i + 1] ?? document.lineCount) - 1;
      symbols.push(createLabelSymbol(document, label, next));
    }

    structure.sections.forEach((section, index) => {
      const sectionEnd = index + 1 < structure.sections.length
        ? structure.sections[index + 1].line - 1
        : document.lineCount - 1;
      const symbol = new vscode.DocumentSymbol(
        section.name,
        "disassembly section",
        vscode.SymbolKind.Namespace,
        makeRange(document, section.line, sectionEnd),
        makeSelectionRange(document, section.line, section.name)
      );

      section.labels.forEach((label, labelIndex) => {
        const labelEnd = labelIndex + 1 < section.labels.length
          ? section.labels[labelIndex + 1].line - 1
          : sectionEnd;
        symbol.children.push(createLabelSymbol(document, label, labelEnd));
      });

      symbols.push(symbol);
    });

    return symbols;
  }
}

class RiscvDumpCompletionProvider {
  provideCompletionItems(document, position) {
    const linePrefix = document.lineAt(position.line).text.slice(0, position.character);
    if (/[#;]/.test(linePrefix)) {
      return undefined;
    }

    return [
      ...INSTRUCTION_NAMES.map((name) => completion(name, vscode.CompletionItemKind.Function, "RISC-V instruction")),
      ...REGISTER_NAMES.map((name) => completion(name, vscode.CompletionItemKind.Variable, "RISC-V register")),
      ...CSR_NAMES.map((name) => completion(name, vscode.CompletionItemKind.Constant, "RISC-V CSR"))
    ];
  }
}

class RiscvDumpFormattingProvider {
  provideDocumentFormattingEdits(document) {
    return createFormattingEdits(document, fullDocumentRange(document));
  }

  provideDocumentRangeFormattingEdits(document, range) {
    const lineRange = wholeLineRange(document, range);
    return createFormattingEdits(document, lineRange);
  }
}

function completion(label, kind, detail) {
  const item = new vscode.CompletionItem(label, kind);
  item.detail = detail;
  return item;
}

function parseDocumentStructure(document) {
  const saved = cache.get(document);
  if (saved && saved.version === document.version) return saved;
  const labels = new Map();
  const addresses = new Map();
  const entries = new Map();
  const sections = [];
  const looseLabels = [];
  const events = [];
  let currentSection = undefined;

  for (let line = 0; line < document.lineCount; line++) {
    const text = document.lineAt(line).text;
    const address = /^\s*([\da-f]+):/i.exec(text);
    if (address) {
      addresses.set(hex(address[1]), line);
      continue;
    }
    const sectionMatch = text.match(SECTION_RE);
    if (sectionMatch) {
      currentSection = {
        name: sectionMatch[1],
        line,
        labels: []
      };
      sections.push(currentSection);
      events.push(line);
      continue;
    }

    const labelMatch = text.match(LABEL_RE);
    if (labelMatch) {
      const label = {
        address: labelMatch[1],
        name: labelMatch[2],
        line
      };

      labels.set(label.name, label);
      entries.set(hex(label.address), label);
      if (currentSection) {
        currentSection.labels.push(label);
      } else {
        looseLabels.push(label);
      }
      events.push(line);
    }
  }

  const index = { sections, looseLabels, events, labels, addresses, entries, version: document.version };
  cache.set(document, index);
  return index;
}



function createLabelSymbol(document, label, endLine) {
  return new vscode.DocumentSymbol(
    label.name,
    `0x${label.address}`,
    vscode.SymbolKind.Function,
    makeRange(document, label.line, endLine),
    makeSelectionRange(document, label.line, label.name)
  );
}

function makeRange(document, startLine, endLine) {
  const safeStart = clampLine(document, startLine);
  const safeEnd = Math.max(safeStart, clampLine(document, endLine));
  return new vscode.Range(
    safeStart,
    0,
    safeEnd,
    document.lineAt(safeEnd).text.length
  );
}

function makeSelectionRange(document, line, text) {
  const safeLine = clampLine(document, line);
  const lineText = document.lineAt(safeLine).text;
  const start = Math.max(0, lineText.indexOf(text));
  return new vscode.Range(safeLine, start, safeLine, start + text.length);
}

function clampLine(document, line) {
  return Math.max(0, Math.min(line, document.lineCount - 1));
}

function parseInstructionLine(text) {
  const match = text.match(INSTRUCTION_RE);
  if (!match) {
    return undefined;
  }

  return {
    address: match[1],
    machineCode: match[2],
    mnemonic: match[3],
    operands: match[4] || ""
  };
}

const hex = value => value.toLowerCase().replace(/^0x/, "").replace(/^0+(?=.)/, "");
const branch = /^(?:c\.)?(?:b(?:eq|ne|lt|ge|gt|le)[uz]?|j|jal|call|tail)$/;
const abi = "zero ra sp gp tp t0 t1 t2 s0 s1 a0 a1 a2 a3 a4 a5 a6 a7 s2 s3 s4 s5 s6 s7 s8 s9 s10 s11 t3 t4 t5 t6".split(" ");
const registers = new Map([["fp", 8]]);
abi.forEach((name, i) => {
  registers.set(name, i);
  registers.set("x" + i, i);
});

function references(text, index) {
  const refs = [];
  if (LABEL_RE.test(text)) return refs;
  // Match balanced angle brackets so demangled template arguments stay intact.
  let depth = 0, start;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "<" && depth++ === 0) start = i;
    if (text[i] !== ">" || !depth || --depth) continue;
    const name = text.slice(start + 1, i);
    const offset = !index.labels.has(name) && /([+-])(0x[\da-f]+|\d+)$/i.exec(name);
    const label = index.labels.get(offset ? name.slice(0, offset.index) : name);
    const number = /\b((?:0x)?[\da-f]+)\s+$/i.exec(text.slice(0, start));
    let key = number ? hex(number[1]) : label && hex(label.address);
    if (!number && label && offset) {
      const delta = BigInt(offset[2]) * (offset[1] === "-" ? -1n : 1n);
      key = (BigInt("0x" + key) + delta).toString(16);
    }
    refs.push({ key, label, start: number ? number.index : start, end: i + 1 });
  }
  const ins = parseInstructionLine(text);
  if (ins && branch.test(ins.mnemonic)) {
    const code = splitComment(text).code.trimEnd();
    const target = /(?:\s|,)((?:0x)?[\da-f]+|[a-z_.$][\w.$]*)$/i.exec(code);
    if (target) {
      const raw = target[1];
      const numeric = /^(?:0x)?[\da-f]+$/i.test(raw);
      const label = numeric ? undefined : index.labels.get(raw);
      if (numeric || label) refs.push({
        key: numeric ? hex(raw) : hex(label.address), label,
        start: code.length - raw.length, end: code.length
      });
    }
  }
  return refs;
}

function resolve(document, pos, index) {
  const text = document.lineAt(pos.line).text;
  const header = LABEL_RE.exec(text);
  const address = /^\s*([\da-f]+):/i.exec(text);
  let ref;
  if (header) ref = { key: hex(header[1]), label: index.labels.get(header[2]) };
  else if (address && pos.character < address[0].length) ref = { key: hex(address[1]) };
  else ref = references(text, index).find(r => pos.character >= r.start && pos.character < r.end);
  if (!ref) return;
  const { key, label } = ref;
  const entry = label && hex(label.address) === key ? label : index.entries.get(key);
  const line = entry?.line ?? index.addresses.get(key) ?? label?.line;
  if (line === undefined) return;
  const name = entry?.name ?? (line === label?.line ? label.name : undefined);
  const source = document.lineAt(line).text;
  const start = name ? source.indexOf("<") + 1 : source.search(/\S/);
  const end = name ? start + name.length : source.indexOf(":");
  return { key, name, location: new vscode.Location(document.uri, new vscode.Range(line, start, line, end)) };
}

const meanings = new Map();
for (const [names, description] of [
  ["add addi addw addiw", "Add the operands and write the sum to rd."],
  ["sub subw", "Subtract rs2 from rs1 and write the difference to rd."],
  ["li", "Load an immediate into rd."], ["mv", "Copy rs to rd."],
  ["lui", "Load the upper immediate with 12 low zero bits."],
  ["auipc", "Add the upper immediate shifted left 12 bits to the current PC."],
  ["lb lh lw ld", "Load from base + offset into rd, sign-extending if needed."],
  ["lbu lhu lwu", "Load from base + offset into rd with zero extension."],
  ["sb sh sw sd", "Store the low byte, halfword, word or doubleword of rs2 at base + offset."],
  ["j tail", "Jump without saving a return address."],
  ["jal call", "Jump and save the return address in the link destination."],
  ["jalr", "Jump to (base + offset) with bit 0 cleared and write the link destination."],
  ["jr", "Jump indirectly through a register."], ["ret", "Return via ra."],
  ["beq beqz", "Branch if equal (to zero for beqz)."],
  ["bne bnez", "Branch if unequal (to zero for bnez)."],
  ["blt bltu", "Branch if less than (unsigned for bltu)."],
  ["bge bgeu", "Branch if greater than or equal (unsigned for bgeu)."],
  ["and andi", "Bitwise AND."], ["or ori", "Bitwise OR."], ["xor xori", "Bitwise exclusive OR."],
  ["sll slli", "Logical left shift."], ["srl srli", "Logical right shift."],
  ["sra srai", "Arithmetic right shift, preserving the sign bit."],
  ["csrr", "Read a CSR into rd."], ["csrw csrwi", "Write a register or immediate to a CSR."],
  ["ecall", "Request a service from the execution environment."],
  ["ebreak", "Raise a breakpoint exception."], ["nop", "No operation."]
]) for (const name of names.split(" ")) meanings.set(name, description);

for (const [names, description] of [
  ["slt slti", "Set rd to 1 if the first operand is less than the second (signed), otherwise 0."],
  ["sltu sltiu", "Compare unsigned values after immediate sign extension. Write 1 for less than, otherwise 0."],
  ["addw addiw", "Add and sign-extend the low 32 bits to XLEN."],
  ["subw", "Subtract and sign-extend the low 32 bits to XLEN."],
  ["sllw slliw", "Shift the low word left and sign-extend the 32-bit result."],
  ["srlw srliw", "Shift the low word right logically and sign-extend the 32-bit result."],
  ["sraw sraiw", "Shift the signed low word right arithmetically and sign-extend the result."],
  ["mul", "Write the low XLEN bits of the product."],
  ["mulh", "Write the upper half of the signed product."],
  ["mulhu", "Write the upper half of the unsigned product."],
  ["mulhsu", "Write the upper half of signed rs1 times unsigned rs2."],
  ["mulw", "Sign-extend the low 32 bits of the product."],
  ["div", "Signed division rounded toward zero. Division by zero returns -1."],
  ["divu", "Unsigned division. Division by zero returns all ones."],
  ["rem", "Signed remainder with the dividend's sign. A zero divisor returns the dividend."],
  ["remu", "Unsigned remainder. A zero divisor returns the dividend."],
  ["csrrw csrrwi", "Replace the CSR with rs1 or a zero-extended immediate. Read the old value into rd unless rd is x0."],
  ["csrrs csrrsi csrs csrsi", "Read the CSR and set masked bits. An x0 source or zero immediate suppresses the write."],
  ["csrrc csrrci csrc csrci", "Read the CSR and clear masked bits. An x0 source or zero immediate suppresses the write."],
  ["fence", "Order selected predecessor memory and I/O accesses before selected successor accesses."],
  ["fence.i", "Synchronize subsequent instruction fetches on this hart with prior visible stores."],
  ["fence.tso", "Order reads before reads and writes, and writes before writes. A later ordinary load may precede an earlier ordinary store in global order."],
  ["pause", "Hint that this hart is in a spin-wait loop."],
  ["lpad", "Mark a valid indirect branch landing pad. When a landing pad is expected, check the optional label against x7."],
  ["sspush", "When enabled, decrement ssp by XLEN/8 and push the link register onto the shadow stack."],
  ["sspopchk", "When enabled, pop and compare the shadow return address with the link register. A mismatch raises a software-check exception."],
  ["ssrdp", "Read the shadow stack pointer into rd when shadow stacks are enabled."],
  ["ssamoswap.w", "Atomically exchange a shadow-stack word with rs2 and return the sign-extended old word in rd."],
  ["ssamoswap.d", "Atomically exchange a shadow-stack doubleword with rs2 and return the old value in rd."],
  ["mret", "Return from a machine trap via mepc and restore the saved privilege and interrupt state."],
  ["sret", "Return from a supervisor trap via sepc and restore the saved privilege and interrupt state."],
  ["wfi", "Allow the hart to wait for an interrupt. Implementations may resume early."],
  ["sfence.vma", "Synchronize page-table updates with address translation on this hart, optionally by virtual address and ASID."],
  ["hfence.vvma", "Synchronize VS-stage translations for the current VMID."],
  ["hfence.gvma", "Synchronize guest physical address translations, optionally by VMID."],
  ["sfence.w.inval", "Order prior stores before subsequent translation invalidations."],
  ["sfence.inval.ir", "Order prior translation invalidations before subsequent implicit page-table reads."],
  ["sinval.vma", "Invalidate selected address translations without the full ordering of SFENCE.VMA."],
  ["hinval.vvma", "Invalidate selected VS-stage translations."],
  ["hinval.gvma", "Invalidate selected G-stage translations."],
  ["mnret", "Return from a resumable non-maskable interrupt via mnepc."],
  ["dret", "Leave Debug Mode and resume execution at dpc."]
]) for (const name of names.split(" ")) meanings.set(name, description);

for (const op of ["div", "divu", "rem", "remu"]) {
  meanings.set(op + "w", meanings.get(op) + " Use 32-bit operands and sign-extend the result.");
}
for (const name of ["hlv.b", "hlv.bu", "hlv.h", "hlv.hu", "hlv.w", "hlv.wu", "hlv.d", "hlvx.hu", "hlvx.wu"]) {
  meanings.set(name, "Load from guest virtual memory." + (name.startsWith("hlvx") ? " Check execute permission instead of read permission." : ""));
}
for (const width of ["b", "h", "w", "d"]) meanings.set("hsv." + width, "Store to guest virtual memory.");
for (const name of meanings.keys()) {
  if (!INSTRUCTION_NAMES.includes(name)) INSTRUCTION_NAMES.push(name);
}

function registerUses(text) {
  const ins = parseInstructionLine(text);
  if (!ins) return [];
  const op = ins.mnemonic.replace(/^c\./, "");
  const operands = ins.operands.split(/[<#;]/, 1)[0];
  const base = text.length - ins.operands.length;
  const direct = branch.test(ins.mnemonic);
  const readOnly = (direct && op !== "jal") ||
    /^(?:s[bhwd](?:sp)?|fs[whdq](?:sp)?|jr|csr[wsc]i?|(?:s|h)(?:fence|inval)\..+|hsv\..+|sspush|sspopchk)$/.test(op);
  const uses = [];
  for (const match of operands.matchAll(/\b\w+\b/g)) {
    const id = registers.get(match[0]);
    if (id === undefined) continue;
    if (direct && match.index > operands.lastIndexOf(",")) continue;
    const first = !operands.slice(0, match.index).trim();
    const write = first && !readOnly && !(op === "jalr" && !operands.includes(","));
    const start = base + match.index;
    if (!write || id !== 0) uses.push({ id, start, end: start + match[0].length, kind: write ? "Write" : "Read" });
  }
  return uses;
}

const navigation = {
  provideDefinition(document, pos) {
    return resolve(document, pos, parseDocumentStructure(document))?.location;
  },
  provideReferences(document, pos, context, token) {
    const index = parseDocumentStructure(document);
    const target = resolve(document, pos, index);
    if (!target) return [];
    if (!index.refs) {
      const refs = new Map();
      for (let line = 0; line < document.lineCount; line++) {
        if (token?.isCancellationRequested) return [];
        for (const ref of references(document.lineAt(line).text, index)) {
          if (!ref.key) continue;
          if (!refs.has(ref.key)) refs.set(ref.key, []);
          refs.get(ref.key).push(new vscode.Location(document.uri, new vscode.Range(line, ref.start, line, ref.end)));
        }
      }
      index.refs = refs;
    }
    const result = index.refs.get(target.key) || [];
    return context.includeDeclaration ? [target.location, ...result] : result;
  },
  provideHover(document, pos) {
    const target = resolve(document, pos, parseDocumentStructure(document));
    const md = new vscode.MarkdownString();
    if (target) {
      if (target.name) md.appendText(target.name + "\n");
      md.appendText("Address: 0x" + target.key);
    } else {
      const ins = parseInstructionLine(document.lineAt(pos.line).text);
      if (!ins) return;
      md.appendText("Address: 0x" + ins.address + "\nMachine code: 0x" + ins.machineCode + "\n");
      md.appendText(ins.mnemonic + ins.operands);
      const config = vscode.workspace.getConfiguration("riscvDumpAsm", document.uri);
      if (config.get("hover.showInstructionSemantics", true)) {
        const op = ins.mnemonic.toLowerCase().replace(/^c\./, "").replace(/\.(?:aqrl|aq|rl)$/, "");
        const meaning = meanings.get(op);
        if (meaning) md.appendText("\n\n" + meaning);
      }
    }
    return new vscode.Hover(md);
  },
  provideDocumentHighlights(document, pos, token) {
    const selected = registerUses(document.lineAt(pos.line).text)
      .find(u => pos.character >= u.start && pos.character < u.end);
    if (!selected) return;
    const index = parseDocumentStructure(document);
    if (!index.uses) {
      // Keep flat triples instead of allocating VS Code objects for every register.
      const uses = abi.map(() => []);
      for (let line = 0; line < document.lineCount; line++) {
        if (token?.isCancellationRequested) return;
        for (const use of registerUses(document.lineAt(line).text)) {
          uses[use.id].push(line, use.start, use.kind === "Write" ? -use.end : use.end);
        }
      }
      index.uses = uses;
    }
    const hits = index.uses[selected.id];
    const items = [];
    for (let i = 0; i < hits.length; i += 3) {
      const end = hits[i + 2];
      const kind = end < 0 ? "Write" : "Read";
      items.push(new vscode.DocumentHighlight(
        new vscode.Range(hits[i], hits[i+1], hits[i], Math.abs(end)), vscode.DocumentHighlightKind[kind]));
    }
    return items;
  }
};

function createFormattingEdits(document, range) {
  const options = getFormatterOptions(document);
  if (!options.enabled) {
    return [];
  }

  const original = document.getText(range);
  const formatted = formatText(original, options, getDocumentEol(document));
  if (original === formatted) {
    return [];
  }

  return [vscode.TextEdit.replace(range, formatted)];
}

function getFormatterOptions(document) {
  const config = vscode.workspace.getConfiguration("riscvDumpAsm", document.uri);
  return {
    enabled: config.get("format.enabled", DEFAULT_FORMAT_OPTIONS.enabled),
    alignAddresses: config.get("format.alignAddresses", DEFAULT_FORMAT_OPTIONS.alignAddresses),
    addressWidth: getNumberOrKeyword(
      config.get("format.addressWidth", DEFAULT_FORMAT_OPTIONS.addressWidth),
      "auto",
      1,
      32
    ),
    alignMachineCode: config.get("format.alignMachineCode", DEFAULT_FORMAT_OPTIONS.alignMachineCode),
    machineCodeColumn: clampNumber(config.get("format.machineCodeColumn", DEFAULT_FORMAT_OPTIONS.machineCodeColumn), 0, 120),
    alignMnemonics: config.get("format.alignMnemonics", DEFAULT_FORMAT_OPTIONS.alignMnemonics),
    mnemonicColumn: clampNumber(config.get("format.mnemonicColumn", DEFAULT_FORMAT_OPTIONS.mnemonicColumn), 0, 160),
    alignOperands: config.get("format.alignOperands", DEFAULT_FORMAT_OPTIONS.alignOperands),
    operandsColumn: clampNumber(config.get("format.operandsColumn", DEFAULT_FORMAT_OPTIONS.operandsColumn), 0, 180),
    alignComments: config.get("format.alignComments", DEFAULT_FORMAT_OPTIONS.alignComments),
    commentColumn: getNumberOrKeyword(
      config.get("format.commentColumn", DEFAULT_FORMAT_OPTIONS.commentColumn),
      "preserve",
      0,
      240
    ),
    spaceAfterComma: config.get("format.spaceAfterComma", DEFAULT_FORMAT_OPTIONS.spaceAfterComma),
    alignOperandFields: config.get("format.alignOperandFields", DEFAULT_FORMAT_OPTIONS.alignOperandFields),
    operandFieldWidth: clampNumber(config.get("format.operandFieldWidth", DEFAULT_FORMAT_OPTIONS.operandFieldWidth), 1, 40),
    operandFieldWidths: clampNumberArray(
      config.get("format.operandFieldWidths", DEFAULT_FORMAT_OPTIONS.operandFieldWidths),
      1,
      80
    )
  };
}

function clampNumber(value, min, max) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    return min;
  }
  return Math.max(min, Math.min(max, Math.trunc(numeric)));
}

function getNumberOrKeyword(value, keyword, min, max) {
  if (value === keyword) {
    return keyword;
  }
  return clampNumber(value, min, max);
}

function clampNumberArray(value, min, max) {
  if (!Array.isArray(value)) {
    return [];
  }

  return value
    .map((item) => Number(item))
    .filter((item) => Number.isFinite(item))
    .map((item) => Math.max(min, Math.min(max, Math.trunc(item))));
}

function fullDocumentRange(document) {
  const lastLine = document.lineCount - 1;
  return new vscode.Range(0, 0, lastLine, document.lineAt(lastLine).text.length);
}

function wholeLineRange(document, range) {
  const startLine = clampLine(document, range.start.line);
  const endLine = clampLine(document, range.end.line);
  return new vscode.Range(
    startLine,
    0,
    endLine,
    document.lineAt(endLine).text.length
  );
}

function getDocumentEol(document) {
  if (document.eol === vscode.EndOfLine.CRLF) {
    return "\r\n";
  }
  return "\n";
}

function formatText(text, options = DEFAULT_FORMAT_OPTIONS, preferredEol) {
  const eol = detectEol(text, preferredEol);
  const lines = text.split(/\r\n|\n/);
  const resolvedOptions = resolveAutoFormatOptions(lines, options);
  return lines.map((line) => formatDisassembledLine(line, resolvedOptions)).join(eol);
}

function detectEol(text, preferredEol = "\n") {
  const crlf = (text.match(/\r\n/g) || []).length;
  const lf = (text.match(/(?<!\r)\n/g) || []).length;
  if (crlf === 0 && lf === 0) {
    return preferredEol;
  }
  return crlf >= lf ? "\r\n" : "\n";
}

function formatDisassembledLine(line, options = DEFAULT_FORMAT_OPTIONS) {
  const parsed = parseDisassembledLine(line);
  if (!parsed) {
    return line;
  }

  let output = options.alignAddresses
    ? `${parsed.address.padStart(Math.max(resolveAddressWidth(options), parsed.address.length))}:`
    : `${parsed.leading}${parsed.address}:`;

  output = appendColumn(output, parsed.machineCode, options.machineCodeColumn, options.alignMachineCode);

  if (parsed.mnemonic) {
    output = appendColumn(output, parsed.mnemonic, options.mnemonicColumn, options.alignMnemonics);
  }

  if (parsed.operands) {
    output = appendColumn(
      output,
      formatOperands(parsed.operands, options),
      options.operandsColumn,
      options.alignOperands
    );
  }

  if (parsed.comment) {
    output = appendComment(output, parsed.comment, options);
  }

  return output.trimEnd();
}

function resolveAutoFormatOptions(lines, options) {
  if (options.addressWidth !== "auto") {
    return options;
  }

  let addressWidth = 4;
  for (const line of lines) {
    const parsed = parseDisassembledLine(line);
    if (parsed) {
      addressWidth = Math.max(addressWidth, parsed.address.length);
    }
  }

  return {
    ...options,
    addressWidth
  };
}

function resolveAddressWidth(options) {
  return options.addressWidth === "auto" ? 4 : options.addressWidth;
}

function parseDisassembledLine(line) {
  const match = line.match(DISASSEMBLED_LINE_RE);
  if (!match) {
    return undefined;
  }

  const [, leading, address, machineCode, body = ""] = match;
  const split = splitComment(body);
  const code = split.code.trim();

  if (!code) {
    return {
      leading,
      address,
      machineCode,
      mnemonic: "",
      operands: "",
      comment: split.comment
    };
  }

  const codeMatch = code.match(/^([A-Za-z.][\w.]*)(?:\s+(.*))?$/);
  if (!codeMatch) {
    return undefined;
  }

  return {
    leading,
    address,
    machineCode,
    mnemonic: codeMatch[1],
    operands: (codeMatch[2] || "").trim(),
    comment: split.comment
  };
}

function splitComment(text) {
  const index = text.search(/[#;]/);
  if (index === -1) {
    return { code: text, comment: "" };
  }

  const code = text.slice(0, index);
  return {
    code,
    comment: text.slice(index).trimEnd()
  };
}

function appendColumn(current, value, column, enabled) {
  if (!value) {
    return current;
  }

  if (!enabled) {
    return `${current} ${value}`;
  }

  const spaces = Math.max(1, column - current.length);
  return `${current}${" ".repeat(spaces)}${value}`;
}

function appendComment(current, comment, options) {
  if (options.commentColumn === "preserve") {
    return `${current} ${comment}`;
  }

  return appendColumn(current, comment, options.commentColumn, options.alignComments);
}

function formatOperands(operands, options) {
  const parts = splitOperands(operands);
  if (parts.length <= 1) {
    return operands.trim();
  }

  if (options.alignOperandFields) {
    return alignOperandFields(parts, getOperandFieldWidths(options));
  }

  return parts.join(options.spaceAfterComma ? ", " : ",");
}

function getOperandFieldWidths(options) {
  if (Array.isArray(options.operandFieldWidths) && options.operandFieldWidths.length > 0) {
    return options.operandFieldWidths;
  }

  return [options.operandFieldWidth];
}

function splitOperands(operands) {
  const parts = [];
  let current = "";
  let parenDepth = 0;
  let angleDepth = 0;

  for (const char of operands) {
    if (char === "(") {
      parenDepth += 1;
    } else if (char === ")" && parenDepth > 0) {
      parenDepth -= 1;
    } else if (char === "<") {
      angleDepth += 1;
    } else if (char === ">" && angleDepth > 0) {
      angleDepth -= 1;
    }

    if (char === "," && parenDepth === 0 && angleDepth === 0) {
      parts.push(current.trim());
      current = "";
      continue;
    }

    current += char;
  }

  parts.push(current.trim());
  return parts.filter((part) => part.length > 0);
}

function alignOperandFields(parts, fieldWidths) {
  let output = parts[0];
  let column = output.length;
  let target = 0;

  for (let index = 1; index < parts.length; index++) {
    output += ",";
    column += 1;

    target += getOperandFieldWidth(fieldWidths, index - 1);
    const spaces = Math.max(1, target - column);
    output += `${" ".repeat(spaces)}${parts[index]}`;
    column += spaces + parts[index].length;
  }

  return output;
}

function getOperandFieldWidth(fieldWidths, index) {
  if (typeof fieldWidths === "number") {
    return fieldWidths;
  }

  if (!Array.isArray(fieldWidths) || fieldWidths.length === 0) {
    return DEFAULT_FORMAT_OPTIONS.operandFieldWidth;
  }

  return fieldWidths[Math.min(index, fieldWidths.length - 1)];
}

module.exports = {
  activate,
  deactivate,
  __test: {
    DEFAULT_FORMAT_OPTIONS,
    formatText,
    formatDisassembledLine,
    parseDisassembledLine,
    splitOperands
  }
};
