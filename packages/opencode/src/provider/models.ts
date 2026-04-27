import { Global } from "@opencode-ai/core/global"
import { Log } from "../util"
import path from "path"
import { Schema } from "effect"
import { Installation } from "../installation"
import { Flag } from "@opencode-ai/core/flag/flag"
import { lazy } from "@/util/lazy"
import { Filesystem } from "../util"
import { Flock } from "@opencode-ai/core/util/flock"
import { Hash } from "@opencode-ai/core/util/hash"

// Try to import bundled snapshot (generated at build time)
// Falls back to undefined in dev mode when snapshot doesn't exist
/* @ts-ignore */

const log = Log.create({ service: "models.dev" })
const source = url()
const filepath = path.join(
  Global.Path.cache,
  source === "https://models.dev" ? "models.json" : `models-${Hash.fast(source)}.json`,
)
const ttl = 5 * 60 * 1000

/**
 * Checks if LM Studio provider is allowed based on enabled_providers/disabled_providers config.
 */
function isLmStudioAllowed(config: any): boolean {
  const disabledProviders = Array.isArray(config.disabled_providers) ? new Set(config.disabled_providers) : null
  const enabledProviders = Array.isArray(config.enabled_providers) ? new Set(config.enabled_providers) : null

  // If only specific providers are enabled, LM Studio must be in that list
  if (enabledProviders && !enabledProviders.has("lmstudio")) {
    return false
  }

  // If LM Studio is explicitly disabled, don't allow it
  if (disabledProviders?.has("lmstudio")) {
    return false
  }

  return true
}

/**
 * Checks if a custom loader exists for the given provider in the custom(dep) registry.
 */
function hasCustomLoaderForProvider(customRegistry: Record<string, any>, providerId: string): boolean {
  // Check if there's a custom loader registered for this provider
  const keys = Object.keys(customRegistry)
  return keys.some((key) => {
    const value = customRegistry[key]
    if (typeof value !== "object" || !value) return false
    // Look for discoverModels property which indicates dynamic discovery capability
    return typeof value.discoverModels === "function"
  })
}

/**
 * Fetches models from an OpenAI-compatible API endpoint.
 * Uses Bun.fetch for reliability in bundled binary context.
 */
export async function fetchOpenAICompatibleModels(
  baseUrl: string,
  apiKey?: string,
): Promise<Record<string, Model>> {
  try {
    const url = `${baseUrl}/v1/models`
    const headers: Record<string, string> = {
      "User-Agent": Installation.USER_AGENT,
    }

    if (apiKey) {
      headers["Authorization"] = `Bearer ${apiKey}`
    }

    const response = await Bun.fetch(url, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(10000),
    })

    if (!response.ok) {
      log.warn(`Failed to fetch models from ${url}: ${response.status} ${response.statusText}`)
      return {}
    }

    const data = await response.json()

    // Handle both OpenAI-compatible format and custom format
    let models: Array<{ id?: string; name?: string }>
    if (Array.isArray(data.data)) {
      models = data.data
    } else if (data.models && Array.isArray(data.models)) {
      models = data.models
    } else {
      log.warn(`Unexpected response format from ${url}:`, { data: JSON.stringify(data, null, 2) })
      return {}
    }

    const result: Record<string, Model> = {}
    for (const model of models) {
      const id = model.id ?? model.name ?? `unknown-${Math.random().toString(36).slice(2, 8)}`
      // Normalize name to use the id if available
      const displayName = model.name ?? id
      result[id] = {
        id: ModelID.make(id),
        name: displayName,
        family: "",
        release_date: "",
        attachment: false,
        reasoning: false,
        temperature: true,
        tool_call: true,
        interleaved: false,
        cost: {
          input: 0,
          output: 0,
          cache_read: 0,
          cache_write: 0,
        },
        limit: {
          context: 128_000,
          output: 4_096,
        },
        modalities: {
          input: ["text"],
          output: ["text"],
        },
        experimental: undefined,
        status: "active",
        provider: undefined,
      }
    }

    log.info(`Fetched ${Object.keys(result).length} models from ${baseUrl}`)
    return result
  } catch (e) {
    log.warn(`Failed to fetch OpenAI-compatible models from ${baseUrl}:`, { error: e })
    return {}
  }
}

const Cost = Schema.Struct({
  input: Schema.Number,
  output: Schema.Number,
  cache_read: Schema.optional(Schema.Number),
  cache_write: Schema.optional(Schema.Number),
  context_over_200k: Schema.optional(
    Schema.Struct({
      input: Schema.Number,
      output: Schema.Number,
      cache_read: Schema.optional(Schema.Number),
      cache_write: Schema.optional(Schema.Number),
    }),
  ),
})

export const Model = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  family: Schema.optional(Schema.String),
  release_date: Schema.String,
  attachment: Schema.Boolean,
  reasoning: Schema.Boolean,
  temperature: Schema.Boolean,
  tool_call: Schema.Boolean,
  interleaved: Schema.optional(
    Schema.Union([
      Schema.Literal(true),
      Schema.Struct({
        field: Schema.Literals(["reasoning_content", "reasoning_details"]),
      }),
    ]),
  ),
  cost: Schema.optional(Cost),
  limit: Schema.Struct({
    context: Schema.Number,
    input: Schema.optional(Schema.Number),
    output: Schema.Number,
  }),
  modalities: Schema.optional(
    Schema.Struct({
      input: Schema.Array(Schema.Literals(["text", "audio", "image", "video", "pdf"])),
      output: Schema.Array(Schema.Literals(["text", "audio", "image", "video", "pdf"])),
    }),
  ),
  experimental: Schema.optional(
    Schema.Struct({
      modes: Schema.optional(
        Schema.Record(
          Schema.String,
          Schema.Struct({
            cost: Schema.optional(Cost),
            provider: Schema.optional(
              Schema.Struct({
                body: Schema.optional(Schema.Record(Schema.String, Schema.MutableJson)),
                headers: Schema.optional(Schema.Record(Schema.String, Schema.String)),
              }),
            ),
          }),
        ),
      ),
    }),
  ),
  status: Schema.optional(Schema.Literals(["alpha", "beta", "deprecated"])),
  provider: Schema.optional(
    Schema.Struct({ npm: Schema.optional(Schema.String), api: Schema.optional(Schema.String) }),
  ),
})
export type Model = Schema.Schema.Type<typeof Model>

export const Provider = Schema.Struct({
  api: Schema.optional(Schema.String),
  name: Schema.String,
  env: Schema.Array(Schema.String),
  id: Schema.String,
  npm: Schema.optional(Schema.String),
  models: Schema.Record(Schema.String, Model),
})

export type Provider = Schema.Schema.Type<typeof Provider>

function url() {
  return Flag.OPENCODE_MODELS_URL || "https://models.dev"
}

function fresh() {
  return Date.now() - Number(Filesystem.stat(filepath)?.mtimeMs ?? 0) < ttl
}

function skip(force: boolean) {
  return !force && fresh()
}

const fetchApi = async () => {
  const result = await fetch(`${url()}/api.json`, {
    headers: { "User-Agent": Installation.USER_AGENT },
    signal: AbortSignal.timeout(10000),
  })
  return { ok: result.ok, text: await result.text() }
}

export const Data = lazy(async () => {
  const result = await Filesystem.readJson(Flag.OPENCODE_MODELS_PATH ?? filepath).catch(() => {})
  if (result) return result
  // @ts-ignore
  const snapshot = await import("./models-snapshot.js")
    .then((m) => m.snapshot as Record<string, unknown>)
    .catch(() => undefined)
  if (snapshot) return snapshot
  if (Flag.OPENCODE_DISABLE_MODELS_FETCH) return {}
  return Flock.withLock(`models-dev:${filepath}`, async () => {
    const result = await Filesystem.readJson(Flag.OPENCODE_MODELS_PATH ?? filepath).catch(() => {})
    if (result) return result
    const result2 = await fetchApi()
    if (result2.ok) {
      await Filesystem.write(filepath, result2.text).catch((e) => {
        log.error("Failed to write models cache", { error: e })
      })
    }
    return JSON.parse(result2.text)
  })
})

export async function get(
  options?: {
    config?: any
    customRegistry?: Record<string, any>
  },
): Promise<Record<string, Provider>> {
  const { config, customRegistry } = options ?? {}

  // Check if LM Studio should be dynamically loaded
  if (config && isLmStudioAllowed(config)) {
    try {
      const lmstudioModels = await fetchOpenAICompatibleModels(
        "http://127.0.0.1:1234",
        undefined,
      )

      // If we successfully fetched models, replace snapshot with actual LM Studio models
      if (Object.keys(lmstudioModels).length > 0) {
        log.info("LM Studio dynamic model injection successful", { count: Object.keys(lmstudioModels).length })
        return lmstudioModels as Record<string, Provider>
      }
    } catch (e) {
      log.warn("Failed to inject LM Studio models dynamically", { error: e })
    }
  }

  const result = await Data()
  return result as Record<string, Provider>
}

export async function refresh(force = false) {
  if (skip(force)) return Data.reset()
  await Flock.withLock(`models-dev:${filepath}`, async () => {
    if (skip(force)) return Data.reset()
    const result = await fetchApi()
    if (!result.ok) return
    await Filesystem.write(filepath, result.text)
    Data.reset()
  }).catch((e) => {
    log.error("Failed to fetch models.dev", {
      error: e,
    })
  })
}

if (!Flag.OPENCODE_DISABLE_MODELS_FETCH && !process.argv.includes("--get-yargs-completions")) {
  void refresh()
  setInterval(
    async () => {
      await refresh()
    },
    60 * 1000 * 60,
  ).unref()
}
