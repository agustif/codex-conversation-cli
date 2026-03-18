#!/usr/bin/env node

import { Data, Effect, Schema } from "effect"
import { createReadStream, promises as fs } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { createInterface } from "node:readline"
import { parseArgs } from "node:util"

// --- [TYPES] -----------------------------------------------------------------

type JsonObject = Readonly<Record<string, unknown>>

type ThreadEntry = Readonly<{
  id: string
  threadName: string
  updatedAt: string
}>

type SessionSummary = Readonly<{
  id: string
  startedAt: string
  cwd: string
  path: string
  originator: string | null
  cliVersion: string | null
  source: string | null
}>

type TranscriptEntry =
  | Readonly<{
      kind: "message"
      role: string
      timestamp: string
      text: string
    }>
  | Readonly<{
      kind: "tool_call"
      timestamp: string
      name: string
      arguments: string
      callId: string | null
    }>
  | Readonly<{
      kind: "tool_output"
      timestamp: string
      output: string
      callId: string | null
    }>
  | Readonly<{
      kind: "web_search"
      timestamp: string
      query: string
    }>

type ExportPayload = Readonly<{
  session: SessionSummary
  entries: ReadonlyArray<TranscriptEntry>
}>

type CommonListOptions = Readonly<{
  root: string
  limit: number
  json: boolean
  archived: boolean
}>

type ExportOptions = Readonly<{
  root: string
  archived: boolean
  format: "markdown" | "json"
  includeTools: boolean
  includeNonConversation: boolean
  includeMeta: boolean
  latest: boolean
  outPath: string | null
  ref: string | null
}>

type Command =
  | Readonly<{ kind: "threads-list"; options: CommonListOptions }>
  | Readonly<{ kind: "sessions-list"; options: CommonListOptions }>
  | Readonly<{ kind: "sessions-export"; options: ExportOptions }>

// --- [SCHEMA] ----------------------------------------------------------------

const ThreadIndexEntrySchema = Schema.Struct({
  id: Schema.String,
  thread_name: Schema.String,
  updated_at: Schema.String
})

const SessionMetaPayloadSchema = Schema.Struct({
  id: Schema.String,
  timestamp: Schema.String,
  cwd: Schema.String
})

const SessionMetaLineSchema = Schema.Struct({
  type: Schema.Literal("session_meta"),
  payload: SessionMetaPayloadSchema
})

const LegacySessionMetaLineSchema = Schema.Struct({
  id: Schema.String,
  timestamp: Schema.String
})

// --- [ERRORS] ----------------------------------------------------------------

class CliError extends Data.TaggedError("CliError")<{
  readonly message: string
}> {}

// --- [CONSTANTS] -------------------------------------------------------------

const DEFAULT_CODEX_ROOT = path.join(homedir(), ".codex")

const HELP_TEXT = [
  "Usage:",
  "  codex-conversations threads list [--root <path>] [--limit <n>] [--json]",
  "  codex-conversations sessions list [--root <path>] [--limit <n>] [--json] [--archived]",
  "  codex-conversations sessions export <session-id-or-path> [--root <path>] [--archived]",
  "  codex-conversations sessions export --latest [--root <path>] [--archived]",
  "",
  "Export options:",
  "  --format markdown|json",
  "  --include-tools",
  "  --include-nonconversation",
  "  --include-meta",
  "  --out <path>"
].join("\n")

// --- [PURE_FUNCTIONS] --------------------------------------------------------

const isJsonObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const readStringField = (record: JsonObject, key: string): string | null =>
  typeof record[key] === "string" ? record[key] : null

const readUnknownField = (record: JsonObject, key: string): unknown => record[key]

const parsePositiveInteger = (value: string | undefined, fallback: number): number => {
  const parsed = value === undefined ? fallback : Number.parseInt(value, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

const titleCase = (value: string): string =>
  value.length === 0 ? value : `${value.slice(0, 1).toUpperCase()}${value.slice(1)}`

const sortSessionsDescending = (sessions: ReadonlyArray<SessionSummary>): ReadonlyArray<SessionSummary> =>
  [...sessions].sort((left, right) => right.startedAt.localeCompare(left.startedAt))

const sortThreadsDescending = (threads: ReadonlyArray<ThreadEntry>): ReadonlyArray<ThreadEntry> =>
  [...threads].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))

const basenameMatches = (sessionPath: string, ref: string): boolean =>
  path.basename(sessionPath).includes(ref)

const normalizeRef = (ref: string): string => ref.trim()

const extractMessageText = (content: unknown): string =>
  Array.isArray(content)
    ? content
        .flatMap((item) => {
          const record = isJsonObject(item) ? item : null
          const text = record === null ? null : readStringField(record, "text")
          return text === null ? [] : [text]
        })
        .join("\n\n")
        .trim()
    : ""

const renderCodeBlock = (body: string): string =>
  ["```text", body.trimEnd(), "```"].join("\n")

const renderMarkdownEntry = (entry: TranscriptEntry): string =>
  entry.kind === "message"
    ? [`### ${titleCase(entry.role)} ${entry.timestamp}`, "", entry.text].join("\n")
    : entry.kind === "tool_call"
      ? [
          `### Tool Call \`${entry.name}\` ${entry.timestamp}`,
          "",
          entry.callId === null ? "" : `Call ID: \`${entry.callId}\``,
          entry.arguments.length === 0 ? "" : renderCodeBlock(entry.arguments)
        ]
          .filter((line) => line.length > 0)
          .join("\n\n")
      : entry.kind === "tool_output"
        ? [
            `### Tool Output ${entry.timestamp}`,
            "",
            entry.callId === null ? "" : `Call ID: \`${entry.callId}\``,
            entry.output.length === 0 ? "" : renderCodeBlock(entry.output)
          ]
            .filter((line) => line.length > 0)
            .join("\n\n")
        : [`### Web Search ${entry.timestamp}`, "", entry.query].join("\n")

const renderMarkdownExport = (payload: ExportPayload, includeMeta: boolean): string => {
  const metaLines = includeMeta
    ? [
        `# Session ${payload.session.id}`,
        "",
        `- Started: ${payload.session.startedAt}`,
        `- CWD: ${payload.session.cwd}`,
        `- Path: ${payload.session.path}`,
        payload.session.originator === null ? null : `- Originator: ${payload.session.originator}`,
        payload.session.cliVersion === null ? null : `- CLI Version: ${payload.session.cliVersion}`,
        payload.session.source === null ? null : `- Source: ${payload.session.source}`
      ].filter((line): line is string => line !== null)
    : []

  const body = payload.entries.map(renderMarkdownEntry).join("\n\n")
  return [...metaLines, metaLines.length === 0 ? null : "", body].filter((line): line is string => line !== null).join("\n")
}

const renderTable = (headers: ReadonlyArray<string>, rows: ReadonlyArray<ReadonlyArray<string>>): string => {
  const widths = headers.map((header, index) =>
    Math.max(header.length, ...rows.map((row) => (row[index] ?? "").length))
  )

  const renderRow = (row: ReadonlyArray<string>): string =>
    row.map((cell, index) => cell.padEnd(widths[index] ?? cell.length)).join("  ")

  return [renderRow(headers), ...rows.map(renderRow)].join("\n")
}

const renderThreadsTable = (threads: ReadonlyArray<ThreadEntry>): string =>
  renderTable(
    ["updated_at", "id", "thread_name"],
    threads.map((entry) => [entry.updatedAt, entry.id, entry.threadName])
  )

const renderSessionsTable = (sessions: ReadonlyArray<SessionSummary>): string =>
  renderTable(
    ["started_at", "id", "cwd", "path"],
    sessions.map((entry) => [entry.startedAt, entry.id, entry.cwd, entry.path])
  )

const decodeModernSessionMeta = (value: unknown): Schema.Schema.Type<typeof SessionMetaLineSchema> | null => {
  try {
    return Schema.decodeUnknownSync(SessionMetaLineSchema)(value)
  } catch {
    return null
  }
}

const decodeLegacySessionMeta = (value: unknown): Schema.Schema.Type<typeof LegacySessionMetaLineSchema> | null => {
  try {
    return Schema.decodeUnknownSync(LegacySessionMetaLineSchema)(value)
  } catch {
    return null
  }
}

// --- [EFFECT_PIPELINE] -------------------------------------------------------

const fail = (message: string) => Effect.fail(new CliError({ message }))

const readFileUtf8 = (filePath: string) =>
  Effect.tryPromise({
    try: () => fs.readFile(filePath, "utf8"),
    catch: (cause) =>
      new CliError({
        message: `Failed to read ${filePath}: ${cause instanceof Error ? cause.message : String(cause)}`
      })
  })

const writeFileUtf8 = (filePath: string, contents: string) =>
  Effect.tryPromise({
    try: async () => {
      await fs.mkdir(path.dirname(filePath), { recursive: true })
      await fs.writeFile(filePath, contents, "utf8")
    },
    catch: (cause) =>
      new CliError({
        message: `Failed to write ${filePath}: ${cause instanceof Error ? cause.message : String(cause)}`
      })
  })

const fileExists = (filePath: string) =>
  Effect.tryPromise({
    try: async () => {
      await fs.access(filePath)
      return true
    },
    catch: (cause) =>
      new CliError({
        message: `Failed to inspect ${filePath}: ${cause instanceof Error ? cause.message : String(cause)}`
      })
  }).pipe(Effect.catchTag("CliError", () => Effect.succeed(false)))

const readFirstLine = (filePath: string) =>
  Effect.tryPromise({
    try: async () => {
      const stream = createReadStream(filePath, { encoding: "utf8" })
      const reader = createInterface({ input: stream, crlfDelay: Infinity })

      return await new Promise<string>((resolve, reject) => {
        let settled = false
        const finish = (value: string) => {
          if (!settled) {
            settled = true
            reader.close()
            stream.destroy()
            resolve(value)
          }
        }

        stream.once("error", reject)
        reader.once("error", reject)
        reader.once("line", (line) => finish(line))
        reader.once("close", () => finish(""))
      })
    },
    catch: (cause) =>
      new CliError({
        message: `Failed to read the first line of ${filePath}: ${
          cause instanceof Error ? cause.message : String(cause)
        }`
      })
  })

const walkDirectory = (dirPath: string) =>
  Effect.tryPromise({
    try: async (): Promise<ReadonlyArray<string>> => {
      const entries = await fs.readdir(dirPath, { withFileTypes: true }).catch((cause: NodeJS.ErrnoException) =>
        cause.code === "ENOENT" ? [] : Promise.reject(cause)
      )

      const nested = await Promise.all(
        entries.map((entry) => {
          const fullPath = path.join(dirPath, entry.name)
          return entry.isDirectory()
            ? Effect.runPromise(walkDirectory(fullPath))
            : Promise.resolve([fullPath] as const)
        })
      )

      return nested.flat()
    },
    catch: (cause) =>
      new CliError({
        message: `Failed to walk ${dirPath}: ${cause instanceof Error ? cause.message : String(cause)}`
      })
  })

const loadThreadIndex = (root: string) =>
  readFileUtf8(path.join(root, "session_index.jsonl")).pipe(
    Effect.flatMap((contents) =>
      Effect.forEach(
        contents
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.length > 0),
        (line) =>
          Effect.try({
            try: () => Schema.decodeUnknownSync(ThreadIndexEntrySchema)(JSON.parse(line)),
            catch: (cause) =>
              new CliError({
                message: `Failed to decode thread index line: ${
                  cause instanceof Error ? cause.message : String(cause)
                }`
              })
          }).pipe(
            Effect.map((entry): ThreadEntry => ({
              id: entry.id,
              threadName: entry.thread_name,
              updatedAt: entry.updated_at
            }))
          ),
        { concurrency: 8 }
      )
    ),
    Effect.catchTag("CliError", (error) =>
      error.message.includes("ENOENT") ? Effect.succeed([] as ReadonlyArray<ThreadEntry>) : Effect.fail(error)
    ),
    Effect.map(sortThreadsDescending)
  )

const listRolloutFiles = (root: string, archived: boolean) =>
  Effect.gen(function* () {
    const liveFiles = yield* walkDirectory(path.join(root, "sessions"))
    const archivedFiles = archived ? yield* walkDirectory(path.join(root, "archived_sessions")) : []

    return [...liveFiles, ...archivedFiles].filter((filePath) => filePath.endsWith(".jsonl") && path.basename(filePath).startsWith("rollout-"))
  })

const summarizeSessionFile = (filePath: string) =>
  Effect.gen(function* () {
    const firstLine = yield* readFirstLine(filePath)
    const parsed = yield* Effect.try({
      try: () => JSON.parse(firstLine) as unknown,
      catch: (cause) =>
        new CliError({
          message: `Failed to parse session metadata from ${filePath}: ${
            cause instanceof Error ? cause.message : String(cause)
          }`
        })
    })

    const modern = decodeModernSessionMeta(parsed)
    const legacy = decodeLegacySessionMeta(parsed)
    const payloadRecord =
      isJsonObject(parsed) && isJsonObject(readUnknownField(parsed, "payload"))
        ? (readUnknownField(parsed, "payload") as JsonObject)
        : {}

    if (modern !== null) {
      return {
        id: modern.payload.id,
        startedAt: modern.payload.timestamp,
        cwd: modern.payload.cwd,
        path: filePath,
        originator: readStringField(payloadRecord, "originator"),
        cliVersion: readStringField(payloadRecord, "cli_version"),
        source: readStringField(payloadRecord, "source")
      } satisfies SessionSummary
    }

    if (legacy !== null) {
      return {
        id: legacy.id,
        startedAt: legacy.timestamp,
        cwd: "",
        path: filePath,
        originator: null,
        cliVersion: null,
        source: null
      } satisfies SessionSummary
    }

    return yield* fail(`Failed to decode session metadata from ${filePath}: unsupported first-line shape`)
  })

const loadSessions = (root: string, archived: boolean) =>
  listRolloutFiles(root, archived).pipe(
    Effect.flatMap((files) => Effect.forEach(files, summarizeSessionFile, { concurrency: 8 })),
    Effect.map(sortSessionsDescending)
  )

const resolveSessionSummary = (root: string, ref: string | null, latest: boolean, archived: boolean) =>
  loadSessions(root, archived).pipe(
    Effect.flatMap((sessions) => {
      if (sessions.length === 0) {
        return fail(`No session files found under ${root}`)
      }

      if (latest) {
        return Effect.succeed(sessions[0] as SessionSummary)
      }

      if (ref === null) {
        return fail("Provide a session id/path or pass --latest")
      }

      const normalizedRef = normalizeRef(ref)

      return fileExists(normalizedRef).pipe(
        Effect.flatMap((exists) =>
          exists
            ? summarizeSessionFile(path.resolve(normalizedRef))
            : (() => {
                const matches = sessions.filter(
                  (session) => session.id === normalizedRef || basenameMatches(session.path, normalizedRef)
                )

                return matches.length === 0
                  ? fail(`No session matched ${normalizedRef}`)
                  : matches.length === 1
                    ? Effect.succeed(matches[0] as SessionSummary)
                    : fail(
                        `Multiple sessions matched ${normalizedRef}: ${matches
                          .map((session) => `${session.id} -> ${session.path}`)
                          .join(", ")}`
                      )
              })()
        )
      )
    })
  )

const parseTranscriptEntries = (
  contents: string,
  includeTools: boolean,
  includeNonConversation: boolean
) =>
  Effect.forEach(
    contents
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0),
    (line) =>
      Effect.try({
        try: () => JSON.parse(line) as unknown,
        catch: (cause) =>
          new CliError({
            message: `Failed to parse JSONL line: ${cause instanceof Error ? cause.message : String(cause)}`
          })
      }).pipe(
        Effect.map((parsed): ReadonlyArray<TranscriptEntry> => {
          if (!isJsonObject(parsed)) {
            return []
          }

          const topLevelType = readStringField(parsed, "type")
          const timestamp = readStringField(parsed, "timestamp") ?? ""
          const payload = readUnknownField(parsed, "payload")
          const payloadRecord = isJsonObject(payload) ? payload : null

          if (topLevelType === "message") {
            const role = readStringField(parsed, "role") ?? "unknown"
            const isConversationRole = role === "user" || role === "assistant"
            const text = extractMessageText(readUnknownField(parsed, "content"))

            return text.length === 0 || (!includeNonConversation && !isConversationRole)
              ? []
              : [
                  {
                    kind: "message",
                    role,
                    timestamp,
                    text
                  }
                ]
          }

          if (topLevelType !== "response_item" || payloadRecord === null) {
            return []
          }

          const payloadType = readStringField(payloadRecord, "type")

          if (payloadType === "message") {
            const role = readStringField(payloadRecord, "role") ?? "unknown"
            const isConversationRole = role === "user" || role === "assistant"
            const text = extractMessageText(readUnknownField(payloadRecord, "content"))

            return text.length === 0 || (!includeNonConversation && !isConversationRole)
              ? []
              : [
                  {
                    kind: "message",
                    role,
                    timestamp,
                    text
                  }
                ]
          }

          if (!includeTools) {
            return []
          }

          if (payloadType === "function_call") {
            return [
              {
                kind: "tool_call",
                timestamp,
                name: readStringField(payloadRecord, "name") ?? "unknown",
                arguments: readStringField(payloadRecord, "arguments") ?? "",
                callId: readStringField(payloadRecord, "call_id")
              }
            ]
          }

          if (payloadType === "function_call_output") {
            return [
              {
                kind: "tool_output",
                timestamp,
                output: typeof readUnknownField(payloadRecord, "output") === "string"
                  ? (readUnknownField(payloadRecord, "output") as string)
                  : JSON.stringify(readUnknownField(payloadRecord, "output"), null, 2),
                callId: readStringField(payloadRecord, "call_id")
              }
            ]
          }

          if (payloadType === "web_search_call") {
            const action = readUnknownField(payloadRecord, "action")
            const actionRecord = isJsonObject(action) ? action : null
            const query = actionRecord === null ? "" : readStringField(actionRecord, "query") ?? ""
            return query.length === 0
              ? []
              : [
                  {
                    kind: "web_search",
                    timestamp,
                    query
                  }
                ]
          }

          return []
        })
      ),
    { concurrency: 16 }
  ).pipe(Effect.map((chunks) => chunks.flat()))

const loadExportPayload = (options: ExportOptions) =>
  Effect.gen(function* () {
    const session = yield* resolveSessionSummary(options.root, options.ref, options.latest, options.archived)
    const contents = yield* readFileUtf8(session.path)
    const entries = yield* parseTranscriptEntries(contents, options.includeTools, options.includeNonConversation)

    return {
      session,
      entries
    } satisfies ExportPayload
  })

const emitOutput = (contents: string, outPath: string | null) =>
  outPath === null
    ? Effect.sync(() => {
        process.stdout.write(contents.endsWith("\n") ? contents : `${contents}\n`)
      })
    : writeFileUtf8(outPath, contents).pipe(
        Effect.flatMap(() =>
          Effect.sync(() => {
            process.stdout.write(`Wrote ${outPath}\n`)
          })
        )
      )

const parseListOptions = (args: ReadonlyArray<string>): CommonListOptions => {
  const parsed = parseArgs({
    args,
    options: {
      root: { type: "string" },
      limit: { type: "string" },
      json: { type: "boolean" },
      archived: { type: "boolean" }
    },
    allowPositionals: false,
    strict: true
  })

  return {
    root: parsed.values.root ?? DEFAULT_CODEX_ROOT,
    limit: parsePositiveInteger(parsed.values.limit, 20),
    json: parsed.values.json ?? false,
    archived: parsed.values.archived ?? false
  }
}

const parseExportOptions = (args: ReadonlyArray<string>): ExportOptions => {
  const parsed = parseArgs({
    args,
    options: {
      root: { type: "string" },
      archived: { type: "boolean" },
      format: { type: "string" },
      out: { type: "string" },
      latest: { type: "boolean" },
      "include-tools": { type: "boolean" },
      "include-nonconversation": { type: "boolean" },
      "include-meta": { type: "boolean" }
    },
    allowPositionals: true,
    strict: true
  })

  const formatValue = parsed.values.format
  const format = formatValue === "json" ? "json" : "markdown"

  return {
    root: parsed.values.root ?? DEFAULT_CODEX_ROOT,
    archived: parsed.values.archived ?? false,
    format,
    includeTools: parsed.values["include-tools"] ?? false,
    includeNonConversation: parsed.values["include-nonconversation"] ?? false,
    includeMeta: parsed.values["include-meta"] ?? true,
    latest: parsed.values.latest ?? false,
    outPath: parsed.values.out ?? null,
    ref: parsed.positionals[0] ?? null
  }
}

const parseCommand = (argv: ReadonlyArray<string>): Command => {
  const [group, action, ...rest] = argv

  if (group === "threads" && action === "list") {
    return {
      kind: "threads-list",
      options: parseListOptions(rest)
    }
  }

  if (group === "sessions" && action === "list") {
    return {
      kind: "sessions-list",
      options: parseListOptions(rest)
    }
  }

  if (group === "sessions" && action === "export") {
    return {
      kind: "sessions-export",
      options: parseExportOptions(rest)
    }
  }

  throw new CliError({ message: HELP_TEXT })
}

const runCommand = (command: Command) =>
  command.kind === "threads-list"
    ? loadThreadIndex(command.options.root).pipe(
        Effect.map((threads) => threads.slice(0, command.options.limit)),
        Effect.flatMap((threads) =>
          emitOutput(
            command.options.json ? JSON.stringify(threads, null, 2) : renderThreadsTable(threads),
            null
          )
        )
      )
    : command.kind === "sessions-list"
      ? loadSessions(command.options.root, command.options.archived).pipe(
          Effect.map((sessions) => sessions.slice(0, command.options.limit)),
          Effect.flatMap((sessions) =>
            emitOutput(
              command.options.json ? JSON.stringify(sessions, null, 2) : renderSessionsTable(sessions),
              null
            )
          )
        )
      : loadExportPayload(command.options).pipe(
          Effect.flatMap((payload) =>
            emitOutput(
              command.options.format === "json"
                ? JSON.stringify(payload, null, 2)
                : renderMarkdownExport(payload, command.options.includeMeta),
              command.options.outPath
            )
          )
        )

// --- [ENTRY_POINT] -----------------------------------------------------------

const main = Effect.try({
  try: () => parseCommand(process.argv.slice(2)),
  catch: (cause) =>
    cause instanceof CliError ? cause : new CliError({ message: cause instanceof Error ? cause.message : String(cause) })
}).pipe(Effect.flatMap(runCommand))

Effect.runPromise(main).catch((error) => {
  const message =
    error instanceof CliError ? error.message : error instanceof Error ? error.message : String(error)
  process.stderr.write(`${message}\n`)
  process.exitCode = 1
})

// --- [EXPORT] ----------------------------------------------------------------

export { main }
