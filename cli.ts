#!/usr/bin/env bun
// Terminal client for bee.ts over ACP stdio.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import {
  amber,
  dark,
  displayWidth,
  graphemes,
  gray,
  hangIndent,
  hardWrap,
  PAD,
  red,
  renderCodeLine,
  renderMarkdown,
  STYLE_THOUGHT,
  wordWrap,
  type Styler,
  type VoiceStyle,
} from "./src/markdown";
import { CONFIG_KEYS, rpcError, type ConfigKey, type ConfigValues } from "./src/types";

// ── CLI Arguments ───────────────────────────────────────────────────────────

const USAGE = `bee [options] [prompt]

  -c, --continue        continue the latest session here
  -s, --session <id>    open or create a session (file path if it contains /)
  -m, --model <model>   set model
  -t, --thinking <lvl>  set thinking level
  --cache <mode>        set cache mode (none, short, long)
  --models              list available models and thinking levels
  -h, --help            show this help
`;

const VALUE_FLAGS: Record<string, ConfigKey | "session"> = {
  "-s": "session",
  "--session": "session",
  "-m": "model",
  "--model": "model",
  "-t": "thinking",
  "--thinking": "thinking",
  "--cache": "cache",
};

function parseArgs(argv: string[]) {
  let resumeLatest = false;
  let listModels = false;
  let sessionTarget: string | undefined;
  const overrides: ConfigValues = {};
  const promptParts: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      promptParts.push(...argv.slice(i + 1));
      break;
    }
    if (arg === "-h" || arg === "--help") {
      process.stdout.write(USAGE);
      process.exit(0);
    }
    if (arg === "--models") {
      listModels = true;
      continue;
    }
    if (arg === "-c" || arg === "--continue") {
      resumeLatest = true;
      continue;
    }
    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const flag = eq >= 0 ? arg.slice(0, eq) : arg;
    const target = VALUE_FLAGS[flag];
    if (target) {
      const value = eq >= 0 ? arg.slice(eq + 1) : argv[++i];
      if (!value) {
        process.stderr.write(`Missing value for ${flag}\n`);
        process.exit(2);
      }
      if (target === "session") sessionTarget = value;
      else overrides[target] = value;
      continue;
    }
    if (arg.startsWith("-")) {
      process.stderr.write(`Unknown option: ${arg}\n\n${USAGE}`);
      process.exit(2);
    }
    promptParts.push(arg);
  }
  if (resumeLatest && sessionTarget) {
    process.stderr.write("Cannot combine -c and -s\n");
    process.exit(2);
  }
  return { resumeLatest, listModels, sessionTarget, overrides, initialPrompt: promptParts.join(" ").trim() };
}

const { resumeLatest, listModels, sessionTarget, overrides, initialPrompt } = parseArgs(process.argv.slice(2));
const interactive = !listModels && Boolean(process.stdin.isTTY && process.stdout.isTTY);

// ── Transcript & Viewport ───────────────────────────────────────────────────

const out = process.stdout;
const USER_MARK = "› ";
const SHELL_MARK = "$ ";
const SPINNER_FRAMES = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
const SPINNER_MS = 80;
const MAX_HINTS = 8;
const SCROLL_STEP = 3;

const contentWidth = (indent = PAD.length) => out.columns - 1 - indent;

type ConfigOption = { id: string; currentValue: string; options: { value: string }[] };
type EntryKind = "user" | "thought" | "reply" | "tool" | "note";
type TranscriptEntry = { kind: EntryKind; rows: () => string[]; open: boolean };
type LayoutRow = {
  text: string;
  owner?: { entry: TranscriptEntry; lineIndex: number; rows: string[] };
  toggles?: TranscriptEntry;
};
// Width-independent scroll anchor: character offset into a specific entry plus leading blank lines above it.
type ScrollAnchor = { entry: TranscriptEntry; charOffset: number; blankLines: number };
type ToolCallState = { command: string; status: string; output: string };

let inputBuffer = "";
let cursorPos = 0;
let tabPrefix = "";
let streaming: { kind: "thought" | "reply"; text: string; complete: boolean } | undefined;
let usageLabel = "";
let sessionTitle = "";
let configOptions: ConfigOption[] = [];
let inflightPrompts = 0;
let scrollAnchor: ScrollAnchor | undefined;
let laidOutRows: LayoutRow[] = [];
let viewportTop = 0;
let maxScroll = 0;
let visibleRowCount = 0;
let spinnerTimer: Timer | undefined;

const transcript: TranscriptEntry[] = [];
const toolCalls = new Map<string, ToolCallState>();
const userMessagesById = new Map<string, string>();
const forkCursors = new Map<string, string>();
const pendingMessages: string[] = [];
const queuedMessages: string[] = [];
const promptHistory: string[] = [];

const compactNumber = new Intl.NumberFormat("en", { notation: "compact" });
const isBusy = () => inflightPrompts > 0;

function syncSpinner() {
  if (isBusy() && !spinnerTimer) {
    spinnerTimer = setInterval(() => scheduleRender(false), SPINNER_MS);
    scheduleRender();
  } else if (!isBusy() && spinnerTimer) {
    clearInterval(spinnerTimer);
    spinnerTimer = undefined;
    scheduleRender();
  }
}

function addEntry(kind: EntryKind, buildRows: () => string[], cacheKey = () => "") {
  let cache: { key: string; rows: string[] } | undefined;
  transcript.push({
    kind,
    open: false,
    rows: () => {
      const key = `${out.columns} ${cacheKey()}`;
      if (cache?.key !== key) cache = { key, rows: buildRows() };
      return cache.rows;
    },
  });
  scheduleRender();
}

// Count visible non-whitespace graphemes (invariant across reflows).
const visibleCharCount = (row: string) => [...graphemes.segment(row.replace(/\x1b\[[\d;]*m|\s/g, ""))].length;

function anchorAtRow(rows: LayoutRow[], rowIndex: number): ScrollAnchor | undefined {
  const target = rows.findIndex((row, i) => i >= rowIndex && visibleCharCount(row.text));
  const owner = rows[target]?.owner;
  if (!owner) return;
  const charOffset = owner.rows.slice(0, owner.lineIndex).reduce((sum, row) => sum + visibleCharCount(row), 0);
  return { entry: owner.entry, charOffset, blankLines: target - rowIndex };
}

function resolveAnchor(rows: LayoutRow[], anchor: ScrollAnchor) {
  const firstRowByEntry = new Map<TranscriptEntry, number>();
  rows.forEach(
    (row, i) => row.owner && !firstRowByEntry.has(row.owner.entry) && firstRowByEntry.set(row.owner.entry, i),
  );
  if (!firstRowByEntry.has(anchor.entry)) {
    const fallback = transcript.slice(0, transcript.indexOf(anchor.entry)).findLast((e) => firstRowByEntry.has(e));
    return fallback ? firstRowByEntry.get(fallback)! : 0;
  }
  const startRow = firstRowByEntry.get(anchor.entry)!;
  const entryRows = rows[startRow].owner!.rows;
  let lineIdx = 0;
  let chars = 0;
  while (lineIdx < entryRows.length - 1 && chars + visibleCharCount(entryRows[lineIdx]) <= anchor.charOffset) {
    chars += visibleCharCount(entryRows[lineIdx++]);
  }
  let resolved = startRow + lineIdx;
  if (chars < anchor.charOffset) return resolved;
  for (let up = 0; up < anchor.blankLines && resolved > 0 && !visibleCharCount(rows[resolved - 1].text); up++)
    resolved--;
  return resolved;
}

function scrollTo(rowIndex: number) {
  viewportTop = Math.max(0, Math.min(maxScroll, rowIndex));
  scrollAnchor = viewportTop < maxScroll ? anchorAtRow(laidOutRows, viewportTop) : undefined;
}

function toggleRow(rowIndex: number) {
  const target = laidOutRows[rowIndex]?.toggles;
  const clicked = anchorAtRow(laidOutRows, rowIndex);
  if (!target || !clicked) return;
  target.open = !target.open;
  const rows = layoutTranscript();
  scrollAnchor = anchorAtRow(rows, Math.max(0, resolveAnchor(rows, clicked) - (rowIndex - viewportTop)));
}

function groupIntoTurns() {
  const turns: TranscriptEntry[][] = [];
  for (const entry of transcript) {
    if (!turns.length || entry.kind === "user" || entry.kind === "note") turns.push([]);
    turns.at(-1)!.push(entry);
  }
  return turns;
}

function makeLayoutRows(entry: TranscriptEntry, lines: string[], toggles?: TranscriptEntry): LayoutRow[] {
  return lines.map((text, lineIndex) => ({ text, owner: { entry, lineIndex, rows: lines }, toggles }));
}

// Completed turns fold intermediate work (thinking/tools/narration) behind the user prompt and final answer.
function layoutTranscript() {
  const rows: LayoutRow[] = [];
  const turns = groupIntoTurns();
  turns.forEach((turn, i) => {
    const header = turn[0].kind === "user" || turn[0].kind === "note" ? turn[0] : undefined;
    const body = turn.slice(header ? 1 : 0);
    const answer = body.at(-1)?.kind === "reply" ? body.at(-1) : undefined;
    const work = answer ? body.slice(0, -1) : body;
    const finished = !(isBusy() && i === turns.length - 1);
    const foldToggle = finished && work.length ? header : undefined;
    const folded = Boolean(foldToggle && !foldToggle.open);
    const sections = [
      header ? makeLayoutRows(header, header.rows(), foldToggle) : [],
      folded
        ? []
        : work.flatMap((entry) => makeLayoutRows(entry, entry.open ? entry.rows() : entry.rows().slice(0, 1), entry)),
      answer ? makeLayoutRows(answer, answer.rows(), foldToggle) : [],
    ];
    for (const section of sections) {
      if (section.length && rows.length) rows.push({ text: "" });
      rows.push(...section);
    }
  });
  return rows;
}

let renderQueued = false;
let layoutDirty = true;
function scheduleRender(relayout = true) {
  layoutDirty ||= relayout;
  if (renderQueued) return;
  renderQueued = true;
  setImmediate(() => {
    renderQueued = false;
    renderFrame();
  });
}

function renderFrame() {
  const width = contentWidth();
  const inputLines = hardWrap(inputBuffer, width);
  const beforeCursor = hardWrap(inputBuffer.slice(0, cursorPos), width);
  const allCommands = slashCommands();
  const parsedCmd = parseSlashCommand(tabPrefix || inputBuffer, allCommands);
  const matches = parsedCmd?.matches ?? [];
  const windowEnd = Math.max(MAX_HINTS, matches.indexOf(inputBuffer) + 1);
  const visibleHints = matches.slice(windowEnd - MAX_HINTS, windowEnd);
  const valueOffset = parsedCmd?.commandId ? parsedCmd.commandId.length + 2 : 0;
  const hiddenCount = matches.length - visibleHints.length;
  const widestHint = Math.max(0, ...visibleHints.map((h) => h.trimEnd().length));
  const rowsBelowCursor = inputLines.length - beforeCursor.length + visibleHints.length + (hiddenCount ? 1 : 0);
  const spinner = SPINNER_FRAMES[Math.floor(Date.now() / SPINNER_MS) % SPINNER_FRAMES.length];

  const rows = layoutDirty ? ((layoutDirty = false), layoutTranscript()) : laidOutRows;
  const currentValueFor = (hint: string) => allCommands.find((cmd) => `/${cmd.id} ` === hint)!.current;
  const promptLines = [
    amber(isBusy() ? spinner + " " : USER_MARK) + inputLines[0],
    ...inputLines.slice(1).map((line) => PAD + line),
    ...visibleHints.map((hint) => {
      const display = parsedCmd!.commandId ? hint : hint.trimEnd().padEnd(widestHint) + PAD + currentValueFor(hint);
      const clipped = hardWrap(display.slice(valueOffset), contentWidth(PAD.length + valueOffset))[0].trimEnd();
      return PAD + " ".repeat(valueOffset) + (hint === inputBuffer ? clipped : dark(clipped));
    }),
    ...(hiddenCount ? [PAD + " ".repeat(valueOffset) + dark(`${hiddenCount} more`)] : []),
  ];
  const pendingLines = [...pendingMessages, ...queuedMessages].map(
    (text) => amber(USER_MARK) + dark(hardWrap(text, width)[0]),
  );
  const footer: string[] = [];
  for (const section of [pendingLines, promptLines]) {
    if (section.length && (rows.length || footer.length)) footer.push("");
    footer.push(...section);
  }

  const transcriptHeight = Math.max(0, out.rows - footer.length);
  laidOutRows = rows;
  maxScroll = Math.max(0, rows.length - transcriptHeight);
  viewportTop = scrollAnchor ? Math.min(resolveAnchor(rows, scrollAnchor), maxScroll) : maxScroll;
  const visible = rows.slice(viewportTop, viewportTop + transcriptHeight).map((r) => r.text);
  visibleRowCount = visible.length;

  const frame = [...visible, ...footer].slice(-out.rows);
  const cursorRow = Math.max(1, Math.min(out.rows, frame.length - rowsBelowCursor));
  const cursorCol = PAD.length + displayWidth(beforeCursor.at(-1)!) + 1;
  const body = frame.map((row) => row + "\x1b[K").join("\r\n");
  // Synchronized output (DEC mode 2026) avoids flicker during full-frame redraws.
  out.write(`\x1b[?2026h\x1b[H${body}\x1b[J\x1b[${cursorRow};${cursorCol}H\x1b[?2026l`);
}

const VOICES: Record<"thought" | "reply", VoiceStyle> = {
  thought: { style: STYLE_THOUGHT, blankBetweenBlocks: false },
  reply: { style: 0, blankBetweenBlocks: true },
};

function appendStream(kind: "thought" | "reply", delta: string) {
  if (streaming?.kind !== kind) {
    finishStream();
    const active = (streaming = { kind, text: "", complete: false });
    const build = () =>
      renderMarkdown(active.text, contentWidth(), active.complete, VOICES[kind]).map((row) => row && PAD + row);
    addEntry(kind, build, () => `${active.text.length} ${active.complete}`);
  }
  streaming.text += delta;
  scheduleRender();
}

function finishStream() {
  if (streaming) streaming.complete = true;
  streaming = undefined;
  scheduleRender();
}

function renderToolCall({ command, status, output }: ToolCallState) {
  const width = contentWidth();
  const formatLines = (text: string, styler: Styler, indent = "") =>
    text.split("\n").flatMap((line) => renderCodeLine(indent + line, width, styler));
  const renderedOutput = output.trim() ? formatLines(output.trimEnd(), dark, PAD) : [];
  return hangIndent(dark(SHELL_MARK), [
    ...formatLines(command.trim(), status === "failed" ? red : gray),
    ...renderedOutput,
  ]);
}

function appendUserEntry(text: string) {
  promptHistory.push(text);
  finishStream();
  addEntry("user", () => hangIndent(amber(USER_MARK), wordWrap(text, contentWidth())));
}

function appendNote(text: string, styler = dark) {
  finishStream();
  addEntry("note", () => wordWrap(text, contentWidth()).map((row) => PAD + styler(row)));
}

// ── ACP Client ──────────────────────────────────────────────────────────────

type SessionUpdate = {
  sessionUpdate: string;
  content: { text: string };
  messageId: string;
  cursorId: string;
  anchor: { messageId: string };
  toolCallId: string;
  rawInput: { command: string };
  rawOutput: string;
  status: string;
  used: number;
  size: number;
  title: string;
};

const updateHandlers: Record<string, (update: SessionUpdate) => void> = {
  user_message_chunk: ({ content, messageId }) => {
    pendingMessages.shift();
    userMessagesById.set(messageId, content.text);
    appendUserEntry(content.text);
  },
  cursor_update: ({ cursorId, anchor }) => {
    forkCursors.set(cursorId, userMessagesById.get(anchor.messageId)!);
  },
  agent_thought_chunk: ({ content }) => appendStream("thought", content.text),
  agent_message_chunk: ({ content }) => appendStream("reply", content.text),
  tool_call: ({ toolCallId, rawInput }) => {
    finishStream();
    const state: ToolCallState = { command: rawInput.command ?? "", status: "", output: "" };
    toolCalls.set(toolCallId, state);
    addEntry(
      "tool",
      () => renderToolCall(state),
      () => state.status,
    );
  },
  tool_call_update: ({ toolCallId, status, rawOutput }) => {
    const state = toolCalls.get(toolCallId);
    if (!state || (status !== "completed" && status !== "failed")) return;
    Object.assign(state, { status, output: rawOutput ?? "" });
    scheduleRender();
  },
  usage_update: ({ used, size }) => {
    usageLabel = `${compactNumber.format(used)}/${compactNumber.format(size)}`;
    scheduleRender();
  },
  session_info_update: ({ title }) => {
    sessionTitle = title;
    scheduleRender();
  },
};

const agentProc = spawn(process.execPath, [join(import.meta.dir, "bee.ts")], {
  stdio: ["pipe", "pipe", interactive ? "pipe" : "inherit"],
});
let agentStderr = "";
agentProc.stderr?.on("data", (chunk) => (agentStderr = (agentStderr + chunk).slice(-4096)));
const rpcPending = new Map<number, PromiseWithResolvers<any>>();
let nextRpcId = 0;
let headlessAnswer = "";

const sendRpc = (payload: object) => agentProc.stdin!.write(JSON.stringify({ jsonrpc: "2.0", ...payload }) + "\n");

function rpcCall(method: string, params: object): Promise<any> {
  const deferred = Promise.withResolvers<any>();
  rpcPending.set(++nextRpcId, deferred);
  sendRpc({ id: nextRpcId, method, params });
  return deferred.promise;
}

const agentExit = new Promise<number>((resolveExit) => {
  agentProc.on("exit", (code) => {
    for (const deferred of rpcPending.values()) deferred.reject(new Error("bee exited"));
    rpcPending.clear();
    resolveExit(code ?? 1);
    if (interactive) quit(code ?? 1, code ? agentStderr : "");
  });
});

createInterface({ input: agentProc.stdout! }).on("line", (line) => {
  const { id, method, params, result, error } = JSON.parse(line);
  if (method) {
    const update: SessionUpdate | undefined = params.update;
    if (!update) return;
    if (interactive) return updateHandlers[update.sessionUpdate]?.(update);
    if (update.sessionUpdate === "tool_call") headlessAnswer = "";
    else if (update.sessionUpdate === "agent_message_chunk") headlessAnswer += update.content.text;
    return;
  }
  const deferred = rpcPending.get(id);
  rpcPending.delete(id);
  if (error) deferred?.reject(rpcError(error.code, error.message));
  else deferred?.resolve(result);
});

function quit(code = 0, message = ""): never {
  const finalTranscript = layoutTranscript()
    .map((row) => row.text + "\n")
    .join("");
  if (process.stdin.isTTY) process.stdin.setRawMode(false);
  // Disable mouse tracking, bracketed paste, and alt-screen, then dump the transcript to the main buffer.
  out.write("\x1b[?1000l\x1b[?1006l\x1b[?2004l\x1b[?1049l" + finalTranscript + message);
  process.exit(code);
}

// ── Session Management ──────────────────────────────────────────────────────

type SessionSummary = { sessionId: string; title?: string };

const cwd = process.cwd();
let sessionId = "";
let localSessions: SessionSummary[] = [];
let sendChain: Promise<unknown> = Promise.resolve();

const listSessions = async (): Promise<SessionSummary[]> => (await rpcCall("session/list", { cwd })).sessions;
const cancelTurn = () => sendRpc({ method: "session/cancel", params: { sessionId } });

async function openSession(
  id?: string,
  method: "session/new" | "session/load" | "session/resume" = id ? "session/load" : "session/new",
) {
  [usageLabel, sessionTitle, scrollAnchor, historyIndex] = ["", "", undefined, 0];
  for (const list of [transcript, promptHistory]) list.length = 0;
  for (const map of [toolCalls, userMessagesById, forkCursors, historyDrafts]) map.clear();
  const opened = await rpcCall(method, { sessionId: id, cwd, mcpServers: [] });
  sessionId = opened.sessionId ?? id;
  configOptions = opened.configOptions;
  if (interactive) {
    listSessions().then(
      (list) => (localSessions = list),
      (error) => appendNote(error.message, red),
    );
  }
}

async function openTargetSession(loadHistory: boolean) {
  const existingMethod = loadHistory ? "session/load" : "session/resume";
  if (sessionTarget) {
    const target = sessionTarget.includes("/") && !sessionTarget.endsWith("/") ? resolve(sessionTarget) : sessionTarget;
    try {
      await openSession(target, existingMethod);
    } catch (error: any) {
      if (error.code !== -32002) throw error;
      await openSession(target, "session/new");
    }
    return;
  }
  const latest = resumeLatest ? (await listSessions())[0] : undefined;
  await openSession(latest?.sessionId, latest ? existingMethod : "session/new");
}

async function applyConfigOverrides() {
  for (const key of CONFIG_KEYS) {
    const query = overrides[key];
    if (query === undefined) continue;
    const option = configOptions.find((opt) => opt.id === key);
    const values = option?.options.map((choice) => choice.value) ?? [];
    const matched = matchValues(values, query);
    if (!matched.length) {
      const hint = values.length && values.length <= 10 ? ` (${values.join(", ")})` : "";
      throw new Error(`No ${key} matching "${query}"${hint}`);
    }
    if (matched.length > 1) {
      throw new Error(`Ambiguous ${key} "${query}": ${matched.slice(0, 8).join(", ")}`);
    }
    const res = await rpcCall("session/set_config_option", { sessionId, configId: key, value: matched[0] });
    configOptions = res.configOptions;
  }
}

async function forkFromCursor(cursorId: string, text: string) {
  const forked = await rpcCall("session/fork", { sessionId, cursorId, cwd, mcpServers: [] });
  await openSession(forked.sessionId);
  spliceInput(0, inputBuffer.length, [text, inputBuffer].filter(Boolean).join("\n\n"));
}

async function sendPrompt(text: string) {
  if (text) pendingMessages.push(text);
  inflightPrompts++;
  syncSpinner();
  const onDone = () => {
    if (!--inflightPrompts) finishStream();
    syncSpinner();
  };
  await rpcCall("session/prompt", { sessionId, prompt: [{ type: "text", text }] }).finally(onDone);
}

function enqueue(text: string, runCommand?: () => Promise<unknown>) {
  queuedMessages.push(text);
  const step = async () => {
    queuedMessages.shift();
    if (!runCommand) return sendPrompt(text);
    appendNote(text);
    await runCommand();
    scheduleRender();
  };
  sendChain = sendChain.then(step).catch((error) => appendNote(error.message, red));
}

// ── Slash Commands ──────────────────────────────────────────────────────────

type SlashCommand = { id: string; current: string; values: Map<string, () => Promise<unknown>> };

function uniqueEntries(items: [string, () => Promise<unknown>, string?][]) {
  const counts = new Map<string, number>();
  for (const [label] of items) counts.set(label, (counts.get(label) ?? 0) + 1);
  const map = new Map<string, () => Promise<unknown>>();
  for (const [label, action, tag] of items) {
    const key = !label ? (tag ?? "") : tag && counts.get(label)! > 1 ? `${label} (${tag})` : label;
    if (key && !map.has(key)) map.set(key, action);
  }
  return map;
}

function slashCommands(): SlashCommand[] {
  const configCmds = configOptions.map((option) => ({
    id: option.id,
    current: option.currentValue,
    values: uniqueEntries(
      option.options.map(({ value }) => [
        value,
        async () => {
          const res = await rpcCall("session/set_config_option", { sessionId, configId: option.id, value });
          configOptions = res.configOptions;
        },
      ]),
    ),
  }));
  const sessionCmd: SlashCommand = {
    id: "session",
    current: [usageLabel, sessionTitle && `"${sessionTitle}"`, sessionId].filter(Boolean).join(" "),
    values: uniqueEntries([
      ["new", () => openSession()],
      ...localSessions
        .filter((s) => s.sessionId !== sessionId)
        .map((s): [string, () => Promise<void>, string] => [
          s.title ?? "",
          () => openSession(s.sessionId),
          s.sessionId.slice(0, 8),
        ]),
    ]),
  };
  const forkCmd: SlashCommand = {
    id: "fork",
    current: "",
    values: uniqueEntries(
      [...forkCursors]
        .reverse()
        .map(([cursorId, text]): [string, () => Promise<void>, string] => [
          text.trim().split("\n")[0],
          () => forkFromCursor(cursorId, text),
          `#${cursorId}`,
        ]),
    ),
  };
  return [...configCmds, sessionCmd, forkCmd];
}

const MATCHERS = [
  (value: string, query: string) => value === query,
  (value: string, query: string) => value.endsWith("/" + query),
  (value: string, query: string) => value.includes(query),
];

function matchValues(values: string[], query: string) {
  const q = query.trim().toLowerCase();
  return MATCHERS.map((fn) => values.filter((v) => fn(v.toLowerCase(), q))).find((list) => list.length) ?? [];
}

function parseSlashCommand(
  text: string,
  allCommands = slashCommands(),
): { matches: string[]; commandId?: string; execute?: () => Promise<unknown> } | undefined {
  const [, id, argText] = text.match(/^\/(\S*)(?:\s+(.*))?$/s) ?? [];
  if (id === undefined) return;
  if (argText === undefined) {
    const matches = allCommands.flatMap((cmd) => (cmd.id.startsWith(id) ? [`/${cmd.id} `] : []));
    return matches.length ? { matches } : undefined;
  }
  const cmd = allCommands.find((c) => c.id === id);
  if (!cmd) return;
  const matched = matchValues([...cmd.values.keys()], argText);
  const matches = matched.map((value) => `/${id} ${value}`);
  return { matches, commandId: id, execute: matched.length === 1 ? cmd.values.get(matched[0]) : undefined };
}

// ── Keyboard & Mouse Input ──────────────────────────────────────────────────

let historyIndex = 0;
const historyDrafts = new Map<number, string>();
let bracketedPaste = false;
let lastEscMs = 0;

function spliceInput(from: number, to: number, insertion = "") {
  inputBuffer = inputBuffer.slice(0, from) + insertion + inputBuffer.slice(to);
  cursorPos = from + insertion.length;
}

const moveCursor = (pos: number) => (cursorPos = Math.max(0, Math.min(inputBuffer.length, pos)));

function stepGrapheme(delta: number) {
  const boundaries = [...graphemes.segment(inputBuffer)].map((s) => s.index).concat(inputBuffer.length);
  const current = boundaries.findLastIndex((b) => b <= cursorPos);
  return boundaries[Math.max(0, Math.min(boundaries.length - 1, current + delta))];
}

function stepHistory(delta: number) {
  historyDrafts.set(historyIndex, inputBuffer);
  historyIndex = Math.max(0, Math.min(promptHistory.length, historyIndex + delta));
  spliceInput(0, inputBuffer.length, historyDrafts.get(historyIndex) ?? promptHistory.at(-historyIndex));
}

function stepVertical(delta: -1 | 1) {
  const width = contentWidth();
  const rows = hardWrap(inputBuffer, width);
  const before = hardWrap(inputBuffer.slice(0, cursorPos), width);
  const target = before.length - 1 + delta;
  if (target < 0 || target >= rows.length) return stepHistory(-delta);
  let offset = 0;
  for (let i = 0; i < target; i++) offset += rows[i].length + (inputBuffer[offset + rows[i].length] === "\n" ? 1 : 0);
  const col = displayWidth(before.at(-1)!);
  let pos = 0;
  for (const { segment, index } of graphemes.segment(rows[target])) {
    if (displayWidth(rows[target].slice(0, index + segment.length)) > col) break;
    pos = index + segment.length;
  }
  moveCursor(offset + pos);
}

function handleTab() {
  const matches = parseSlashCommand(tabPrefix || inputBuffer)?.matches ?? [];
  if (matches.length > 1) tabPrefix ||= inputBuffer;
  if (matches.length) spliceInput(0, inputBuffer.length, matches[(matches.indexOf(inputBuffer) + 1) % matches.length]);
}

function handleSubmit(queueForLater = false) {
  const text = inputBuffer.trim();
  const cmd = parseSlashCommand(inputBuffer);
  if (cmd && !cmd.execute) return;
  historyIndex = 0;
  historyDrafts.clear();
  scrollAnchor = undefined;
  spliceInput(0, inputBuffer.length);
  if (cmd) return enqueue(cmd.matches[0], cmd.execute);
  if (queueForLater || !isBusy()) return enqueue(text);
  sendPrompt(text).catch((error) => appendNote(error.message, red));
}

function handleEsc() {
  if (isBusy()) return cancelTurn();
  if (inputBuffer) return;
  const isDoubleEsc = Date.now() - lastEscMs < 500;
  lastEscMs = isDoubleEsc ? 0 : Date.now();
  if (isDoubleEsc) spliceInput(0, 0, "/fork ");
}

const CLIPBOARD_IMAGE_CMDS = [
  ["wl-paste", "--type", "image/png"],
  ["xclip", "-selection", "clipboard", "-t", "image/png", "-o"],
];

function pasteClipboardImage() {
  for (const [bin, ...cmdArgs] of CLIPBOARD_IMAGE_CMDS) {
    const { status, stdout } = spawnSync(bin, cmdArgs);
    if (status !== 0 || !stdout.length) continue;
    const hash = createHash("sha256").update(stdout).digest("hex").slice(0, 12);
    const path = join(tmpdir(), `bee-${hash}.png`);
    writeFileSync(path, stdout);
    const spacer = /\S$/.test(inputBuffer.slice(0, cursorPos)) ? " " : "";
    return spliceInput(cursorPos, cursorPos, spacer + path);
  }
  appendNote("No image is copied.");
}

const KEY_BINDINGS: Record<string, () => unknown> = {
  "\r": () => handleSubmit(),
  "\x1b\r": () => handleSubmit(true), // Alt-Enter: queue after current turn
  "\n": () => spliceInput(cursorPos, cursorPos, "\n"), // Ctrl-J
  "\t": () => handleTab(),
  "\x7f": () => spliceInput(stepGrapheme(-1), cursorPos), // Backspace
  "\x1b[3~": () => spliceInput(cursorPos, stepGrapheme(1)), // Delete
  "\x17": () => spliceInput(inputBuffer.slice(0, cursorPos).search(/\S*\s*$/), cursorPos), // Ctrl-W
  "\x15": () => spliceInput(0, cursorPos), // Ctrl-U
  "\x16": () => pasteClipboardImage(), // Ctrl-V
  "\x01": () => moveCursor(0), // Ctrl-A
  "\x1b[H": () => moveCursor(0),
  "\x1b[1~": () => moveCursor(0),
  "\x05": () => moveCursor(inputBuffer.length), // Ctrl-E
  "\x1b[F": () => moveCursor(inputBuffer.length),
  "\x1b[4~": () => moveCursor(inputBuffer.length),
  "\x1b[D": () => moveCursor(stepGrapheme(-1)),
  "\x1b[C": () => moveCursor(stepGrapheme(1)),
  "\x1b[A": () => stepVertical(-1),
  "\x1b[B": () => stepVertical(1),
  "\x1b": () => handleEsc(),
  "\x03": () => (inputBuffer ? spliceInput(0, inputBuffer.length) : isBusy() ? cancelTurn() : quit()),
};

const MOUSE_BUTTONS: Record<number, (row: number) => unknown> = {
  0: (row) => row <= visibleRowCount && toggleRow(viewportTop + row - 1),
  64: () => scrollTo(viewportTop - SCROLL_STEP),
  65: () => scrollTo(viewportTop + SCROLL_STEP),
};

function handleInput(chunk: string) {
  for (const [token] of chunk.matchAll(/\x1b\[<[\d;]*[Mm]|\x1b\[[\d;]*[^\d;]|\x1b[^\x1b]|[^]/g)) {
    if (token !== "\t") tabPrefix = "";
    if (token !== "\x1b") lastEscMs = 0;
    const mouse = token.match(/^\x1b\[<(\d+);\d+;(\d+)([Mm])$/);
    if (mouse) mouse[3] === "M" && MOUSE_BUTTONS[+mouse[1]]?.(+mouse[2]);
    else if (/^\x1b\[20[01]~$/.test(token)) bracketedPaste = token === "\x1b[200~";
    else if (bracketedPaste) spliceInput(cursorPos, cursorPos, token === "\r" ? "\n" : token);
    else if (KEY_BINDINGS[token]) KEY_BINDINGS[token]();
    else if (token >= " ") spliceInput(cursorPos, cursorPos, token);
  }
  scheduleRender();
}

// ── Bootstrap ───────────────────────────────────────────────────────────────

async function runHeadless(): Promise<number> {
  let cancelled = false;
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, () => {
      if (cancelled) return;
      cancelled = true;
      if (sessionId) cancelTurn();
      else {
        agentProc.stdin!.end();
        process.exit(130);
      }
    });
  }
  try {
    if (listModels) {
      await rpcCall("initialize", { protocolVersion: 1, clientCapabilities: {} });
      const { models } = (await rpcCall("models/list", {})) as { models: { id: string; levels: string[] }[] };
      const width = Math.max(0, ...models.map((m) => m.id.length));
      for (const m of models) {
        const levels = m.levels.join(" ");
        out.write(levels ? `${m.id.padEnd(width)}  ${levels}\n` : `${m.id}\n`);
      }
      return 0;
    }
    const piped = process.stdin.isTTY ? "" : (await new Response(Bun.stdin.stream()).text()).trim();
    const prompt = [initialPrompt, piped].filter(Boolean).join("\n\n");
    if (!prompt && !resumeLatest && !sessionTarget) {
      process.stderr.write(USAGE);
      return 2;
    }
    await rpcCall("initialize", { protocolVersion: 1, clientCapabilities: {} });
    await openTargetSession(false);
    await applyConfigOverrides();
    const { stopReason } = await rpcCall("session/prompt", {
      sessionId,
      prompt: prompt ? [{ type: "text", text: prompt }] : [],
    });
    if (headlessAnswer) out.write(headlessAnswer.endsWith("\n") ? headlessAnswer : headlessAnswer + "\n");
    if (stopReason === "cancelled") return 130;
    if (stopReason !== "end_turn") {
      process.stderr.write(`${stopReason}\n`);
      return 1;
    }
    return 0;
  } catch (error: any) {
    if (cancelled) return 130;
    process.stderr.write(`${error.message}\n`);
    return 1;
  } finally {
    agentProc.stdin!.end();
    await agentExit;
  }
}

if (interactive) {
  for (const sig of ["SIGHUP", "SIGTERM"] as const) process.on(sig, () => quit(1));
  process.on("uncaughtException", (error) => quit(1, `${error.stack ?? error.message}\n`));
  // Enter alternate screen, enable bracketed paste, and enable SGR mouse reporting.
  out.write("\x1b[?1049h\x1b[?2004h\x1b[?1000h\x1b[?1006h");
  process.stdin.setRawMode(true).setEncoding("utf8").on("data", handleInput);
  out.on("resize", scheduleRender);
  renderFrame();

  // The prompt is up before bee is: what is sent waits for the session to open.
  async function begin() {
    await rpcCall("initialize", { protocolVersion: 1, clientCapabilities: { session: { cursors: {} } } });
    await openTargetSession(true);
    await applyConfigOverrides();
  }
  sendChain = begin().catch((error) => quit(1, error.message + "\n"));
  if (initialPrompt) enqueue(initialPrompt);
} else {
  process.exit(await runHeadless());
}
