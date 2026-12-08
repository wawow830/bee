import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  statSync,
  writeSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  CACHE_MODES,
  CONFIG_KEYS,
  extractText,
  firstLine,
  isMessageEntry,
  modelRef,
  parseJson,
  readText,
  rpcError,
  type CacheMode,
  type ConfigKey,
  type ConfigValues,
  type MessageEntry,
  type Model,
  type SessionHeader,
  type SessionLine,
  type ThinkingLevel,
  type ToolSchema,
} from "./types";

// A session's first line holds all session/list needs, so only as much is read as reaches its end.
function readHead(path: string): SessionLine {
  const fd = openSync(path, "r");
  try {
    for (let size = 1 << 12; ; size *= 2) {
      const start = Buffer.alloc(size);
      const read = readSync(fd, start, 0, size, 0);
      const end = start.indexOf("\n");
      if (end >= 0 || read < size) return parseJson(start.toString("utf8", 0, end));
    }
  } finally {
    closeSync(fd);
  }
}

// A session is named once, as it is first written, by the first thing said in it.
function titleOf(lines: SessionLine[]) {
  const said = lines.find((line) => line.user)?.user;
  return said && firstLine(extractText(said.content));
}

function loadInstructions(home: string, cwd: string) {
  const dirs = [cwd];
  while (dirs[0] !== dirname(dirs[0])) dirs.unshift(dirname(dirs[0]));
  return [home, ...dirs]
    .map((dir) => join(dir, "AGENTS.md"))
    .filter(existsSync)
    .map((path) => `<file path="${path}">\n${readText(path).trim()}\n</file>`)
    .join("\n\n");
}

/**
 * Append-only JSONL session store. Strictly appending preserves prompt-cache prefixes across turns.
 * Empty sessions and fresh forks stay in memory until the first message is appended.
 */
export function createSessionStore(home: string, models: Model[], tools: ToolSchema[]) {
  const sessionsDir = join(home, "sessions");
  mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });

  const isPath = (sid: string) => sid.includes("/");
  const isValidSid = (sid: string) => (isPath(sid) ? !sid.endsWith("/") : /^[\w-]+$/.test(sid));
  const normalize = (sid: string) => (isPath(sid) && !sid.endsWith("/") ? resolve(sid) : sid);
  const pathFor = (sid: string) => (isPath(sid) ? normalize(sid) : join(sessionsDir, `${sid}.jsonl`));
  const isFile = (path: string) => existsSync(path) && statSync(path).isFile();
  const pending = new Map<string, SessionLine[]>();
  const cache = new Map<string, { size: number; lines: SessionLine[] }>();

  function create(cwd: string, requestedSid?: string) {
    const config: ConfigValues = JSON.parse(readText(join(home, "settings.json"), "{}"));
    for (const key of CONFIG_KEYS) if (!(key in config)) throw new Error(`settings.json sets no ${key}`);
    if (requestedSid !== undefined && !isValidSid(requestedSid))
      throw rpcError(-32602, `Invalid session ${requestedSid}`);
    const sid = requestedSid === undefined ? randomUUID() : normalize(requestedSid);
    if (pending.has(sid) || existsSync(pathFor(sid))) throw rpcError(-32602, `Session already exists ${sid}`);
    const began: SessionHeader = {
      cwd,
      prompt: `\nYou are an agent in the bee harness.\n\n${loadInstructions(home, cwd)}`.trimEnd(),
      tools,
      timestamp: Date.now(),
    };
    pending.set(sid, [{ ...config, began }]);
    return sid;
  }

  function read(sid: string): SessionLine[] {
    if (!isValidSid(sid)) throw rpcError(-32002, `No session ${sid}`);
    const id = normalize(sid);
    const held = pending.get(id);
    if (held) return held;
    const path = pathFor(id);
    if (!isFile(path)) throw rpcError(-32002, `No session ${sid}`);
    const { size } = statSync(path);
    if (cache.get(id)?.size !== size) {
      cache.set(id, { size, lines: readText(path).trimEnd().split("\n").map(parseJson) });
    }
    return cache.get(id)!.lines;
  }

  function append(sid: string, ...added: SessionLine[]) {
    const id = normalize(sid);
    const held = pending.get(id);
    if (held && !added.some(isMessageEntry)) return void held.push(...added);

    const path = pathFor(id);
    const batch = held ? [{ ...held[0], title: titleOf(added) ?? titleOf(held) }, ...held.slice(1), ...added] : added;
    const payload = batch.map((line) => JSON.stringify(line) + "\n").join("");
    let fd: number;
    try {
      if (held) mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      // Use O_APPEND for existing sessions so a deleted file stays deleted rather than recreated headless.
      fd = openSync(path, held ? "wx" : constants.O_WRONLY | constants.O_APPEND);
    } catch (error: any) {
      throw error.code === "ENOENT" ? rpcError(-32002, `No session ${sid}`) : error;
    }
    try {
      writeSync(fd, payload);
      pending.delete(id);
    } finally {
      closeSync(fd);
    }

    const bytes = Buffer.byteLength(payload);
    const size = statSync(path).size;
    const cached = cache.get(id);
    if (held && size === bytes) cache.set(id, { size, lines: batch });
    else if (cached && cached.size + bytes === size) {
      cached.size = size;
      cached.lines.push(...added);
    }
  }

  const header = (sid: string) => read(sid)[0].began!;
  // Stable hash of how the session began; shared across forks so provider prompt caches stay warm.
  const origin = (sid: string) => Bun.hash(JSON.stringify(header(sid))).toString(36);
  const history = (sid: string): MessageEntry[] => read(sid).filter(isMessageEntry);

  function config(sid: string) {
    const entries = read(sid);
    return Object.fromEntries(
      CONFIG_KEYS.map((key) => [key, entries.findLast((line) => key in line)![key]!]),
    ) as Record<ConfigKey, string>;
  }

  const model = (sid: string) => models.find((m) => modelRef(m) === config(sid).model);

  function configOptions(sid: string) {
    const current = config(sid);
    const modelChoices = models.map((m) => ({ value: modelRef(m), name: m.name }));
    const [thinkingChoices, cacheChoices] = [model(sid)?.levels ?? [], CACHE_MODES].map((values) =>
      values.map((value) => ({ value, name: value })),
    );
    return [
      { id: "model", name: "Model", category: "model", currentValue: current.model, options: modelChoices },
      {
        id: "thinking",
        name: "Thinking",
        category: "thought_level",
        currentValue: current.thinking,
        options: thinkingChoices,
      },
      { id: "cache", name: "Cache", currentValue: current.cache, options: cacheChoices },
    ].map((option) => ({ type: "select", ...option }));
  }

  function validateConfig(sid: string, key: string, value: string) {
    const option = configOptions(sid).find((opt) => opt.id === key);
    if (!option?.options.some((choice) => choice.value === value)) throw rpcError(-32602, `No ${key} ${value}`);
  }

  function resolveConfig(sid: string) {
    const current = config(sid);
    for (const key of CONFIG_KEYS) validateConfig(sid, key, current[key]);
    return { model: model(sid)!, thinking: current.thinking as ThinkingLevel, cache: current.cache as CacheMode };
  }

  const title = (sid: string) => read(sid)[0].title;

  function fork(sid: string, cursorId?: string) {
    const entries = read(sid);
    const index =
      cursorId == null ? entries.length : entries.findIndex((line, i) => String(i) === cursorId && line.user);
    if (index < 0) throw rpcError(-32602, `No cursor ${cursorId}`);
    const forkedId = randomUUID();
    // Preserve config changes made after the fork point so the fork inherits current settings.
    const trailingConfig = entries.slice(index).filter((line) => CONFIG_KEYS.some((key) => key in line));
    // A fork is unnamed until something is said in it.
    const head = { ...entries[0], title: undefined };
    pending.set(forkedId, [head, ...entries.slice(1, index), { forked: normalize(sid) }, ...trailingConfig]);
    return forkedId;
  }

  function list(cwd?: string) {
    return readdirSync(sessionsDir)
      .flatMap((name) => /^([\w-]+)\.jsonl$/.exec(name)?.[1] ?? [])
      .map((sessionId) => {
        const path = pathFor(sessionId);
        const { began, title } = readHead(path);
        return { sessionId, cwd: began!.cwd, title, updatedAt: statSync(path).mtime.toISOString() };
      })
      .filter((session) => !cwd || session.cwd === cwd)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  return {
    create,
    read,
    append,
    normalize,
    path: pathFor,
    header,
    origin,
    history,
    config,
    model,
    configOptions,
    validateConfig,
    resolveConfig,
    title,
    fork,
    list,
  };
}
