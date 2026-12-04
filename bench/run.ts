/**
 * One pass of one text model through the script (bench/workflow.ts runs each in a fresh process, with
 * bench/studio-config.ts pointing Studio's imports at this repo's simulated camera); the last pass
 * publishes the model's median into results/toolbench.json. `--median` publishes it from passes already
 * run, and `--perfect` records the perfect run every pass starts its turns from.
 *
 * Each model runs alone on its engine (llama-server for GGUF files, oMLX for MLX builds) with its defaults.
 * The script's turns are sent one at a time, word for word, as one conversation, with Studio's system prompt and Studio's real tools (loaded from
 * the darkgrade checkout). Every tool call runs against the simulated camera, and each turn is checked
 * against the answer key. See AGENTS.md "Bench conventions".
 */
import { withGpu } from '@bench/gpu-lock'
import { ANSWER_KEY, type Mistake, type ToolCall, type TurnOutcome, turnCredit } from '@bench/answer-key'
import { type RunningServer, startOmlx, startServer } from '@bench/engines'
import { ALL_MODELS, withEffort, DROPPED_MODELS, engineFor, LLAMA_SERVER_BINARY, modelPath as weightsOf, OMLX_BINARY, TEXT_MODELS, THINKING_OFF, type TextModel } from '@bench/models'
import { cloudStep, effortUsed, findLowest } from '@bench/cloud'
import { SCRIPT_PATH, scriptTurns } from '@bench/script'
import { cameraService } from '@main/camera-service'
import type { CameraSnapshot } from '@bench/simulated-camera'
import { studioView } from '@main/studio-view'
import { STUDIO_TOOLS, beginChangeGroup, cameraStatus, endChangeGroup, findTool } from '@main/tools/studio-tools'
import { AGENT_INSTRUCTIONS } from '@bench/system-prompt'
import { toolScore } from '@bench/tool-score'
import { failModel, finishModel, startModel, stepDone, stopModel, stopRequested } from '@bench/progress'
import type { StudioViewState } from '@shared/ipc'
import { createHash } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import * as z from 'zod/v4'

const ROOT = resolve(import.meta.dirname, '..')
const RESULTS_PATH = join(ROOT, 'results', 'toolbench.json')
const MODEL_DIRECTORY = join(ROOT, 'results', 'models')
const RAW_DIRECTORY = join(ROOT, 'results', 'raw')
const FRAME_PATH = join(RAW_DIRECTORY, 'frame.jpg')
/** Where the camera and Studio's view should be before each turn, from a perfect run (written by --perfect). */
const PERFECT_PATH = join(RAW_DIRECTORY, 'perfect-run.json')
const DARKGRADE = process.env.DARKGRADE_PATH ?? resolve(ROOT, '..', 'darkgrade')
const RESULTS_VERSION = 1
/** Studio's assistant allows this many model calls per request. */
const MAXIMUM_STEPS = 5
/**
 * The only settings changed from llama-server's defaults, the same for every model (see README): thinking
 * off, because a voice app has to answer at once; and a 64k context, which holds the longest conversation
 * (about 43k tokens) without each model reserving memory for its full context window.
 */
export const SERVER_SETTINGS = ['--reasoning', 'off', '--ctx-size', '65536']
const PASSES_DIRECTORY = join(RAW_DIRECTORY, 'passes')
/**
 * Every model gets this long to decide: its first action, or its answer when it shouldn't act. Past it
 * the turn is cut off and counts as wrong. As in Darkgrade Studio, a tool runs as soon as the model
 * calls it and the short reply comes after, so the reply isn't on this clock.
 */
export const TURN_LIMIT_MS = 10_000
/** After acting, the reply and any follow-up calls get this long before the turn moves on (not scored). */
const AFTER_ACTION_LIMIT_MS = 30_000
const STARTING_VIEW: StudioViewState = { scope: 'histogram', zebras: false, zebraLevelPercent: 95, focusPeaking: false, peakingSensitivity: 50 }

const OPENAI_TOOLS = STUDIO_TOOLS.map(tool => ({ type: 'function' as const, function: { name: tool.name, description: tool.description, parameters: z.toJSONSchema(tool.inputSchema) } }))
const CHANGING_TOOLS = new Set(STUDIO_TOOLS.filter(tool => tool.changesSomething).map(tool => tool.name))

interface WireCall {
    id: string
    type: 'function'
    function: { name: string; arguments: string }
}

type ChatMessage =
    | { role: 'system' | 'user'; content: string }
    | { role: 'assistant'; content: string | null; tool_calls?: WireCall[] }
    | { role: 'tool'; tool_call_id: string; content: string }

interface Step {
    firstTokenMs: number | null
    endedMs: number
    promptTokens: number | null
    generatedTokens: number | null
    generatedTokensPerSecond: number | null
    content: string
    calls: WireCall[]
    error?: string
}

/** One streamed chat completion with Studio's tools, timed. */
async function step(url: string, messages: ChatMessage[], signal: AbortSignal, model?: string): Promise<Step> {
    const startedMs = performance.now()
    // A cloud model ("cloud:<id>"): one whole reply through Outpost's model gateway (bench/cloud.ts).
    const cloud = url.startsWith('cloud:') ? ALL_MODELS.find(model => model.id === url.slice(6))?.cloud : undefined
    if (cloud) {
        const reply = await cloudStep(cloud, messages, OPENAI_TOOLS, signal)
        const endedMs = performance.now() - startedMs
        return { firstTokenMs: endedMs, endedMs, promptTokens: reply.promptTokens, generatedTokens: reply.generatedTokens, generatedTokensPerSecond: null, content: reply.content, calls: reply.calls }
    }
    const record: Step = { firstTokenMs: null, endedMs: 0, promptTokens: null, generatedTokens: null, generatedTokensPerSecond: null, content: '', calls: [] }
    const response = await fetch(`${url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        // One slot for every request, as Studio does: a turn cut off at the limit must not send the next to an empty slot that re-reads everything.
        // oMLX (which needs the model's name) reports token counts in OpenAI's usage, sent only when asked for.
        body: JSON.stringify({ ...(model ? { model, stream_options: { include_usage: true } } : {}), messages, tools: OPENAI_TOOLS, stream: true, id_slot: 0 }),
        signal,
    })
    if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`)
    const decoder = new TextDecoder()
    let buffered = ''
    for await (const chunk of response.body) {
        buffered += decoder.decode(chunk, { stream: true })
        const lines = buffered.split('\n')
        buffered = lines.pop() ?? ''
        for (const line of lines) {
            if (!line.startsWith('data: ') || line === 'data: [DONE]') continue
            const event = JSON.parse(line.slice(6))
            if (event.timings) {
                record.promptTokens = event.timings.prompt_n
                record.generatedTokens = event.timings.predicted_n
                record.generatedTokensPerSecond = event.timings.predicted_per_second
            } else if (event.usage) {
                record.promptTokens = event.usage.prompt_tokens ?? null
                record.generatedTokens = event.usage.completion_tokens ?? null
                record.generatedTokensPerSecond = event.usage.generation_tokens_per_second ?? null
            }
            const delta = event.choices?.[0]?.delta ?? {}
            if (record.firstTokenMs === null && (delta.content || delta.reasoning_content || delta.tool_calls)) record.firstTokenMs = performance.now() - startedMs
            if (delta.content) record.content += delta.content
            for (const part of delta.tool_calls ?? []) {
                const index = part.index ?? record.calls.length
                record.calls[index] ??= { id: part.id ?? `call_${index}`, type: 'function', function: { name: '', arguments: '' } }
                if (part.id) record.calls[index].id = part.id
                if (part.function?.name) record.calls[index].function.name += part.function.name
                if (part.function?.arguments) record.calls[index].function.arguments += part.function.arguments
            }
        }
    }
    record.calls = record.calls.filter(Boolean)
    record.endedMs = performance.now() - startedMs
    return record
}

/** Runs one call against Studio's real tool code and the simulated camera. */
async function runTool(call: WireCall): Promise<{ result: string; record: ToolCall }> {
    const tool = findTool(call.function.name)
    let input: Record<string, unknown> = {}
    try {
        input = call.function.arguments.trim() ? JSON.parse(call.function.arguments) : {}
    } catch {
        return { result: 'Error: the arguments were not valid JSON', record: { name: call.function.name, arguments: {}, valid: false, changesSomething: false } }
    }
    const record: ToolCall = { name: call.function.name, arguments: input, valid: Boolean(tool), changesSomething: CHANGING_TOOLS.has(call.function.name) }
    if (!tool) return { result: `Error: there is no tool called ${call.function.name}`, record }
    const parsed = tool.inputSchema.safeParse(input)
    if (!parsed.success) return { result: `Error: ${parsed.error.message}`, record: { ...record, valid: false } }
    try {
        return { result: JSON.stringify((await tool.run(parsed.data as Record<string, unknown>)).data), record }
    } catch (error) {
        return { result: `Error: ${error instanceof Error ? error.message : String(error)}`, record }
    }
}

interface TurnRecord {
    turn: number
    said: string
    kind: string
    expected: string
    passed: boolean
    /** Mistakes, each "serious: …" or "minor: …". */
    failures: string[]
    /** 1 right, ½ only minor mistakes, 0 any serious mistake. */
    credit: number
    reply: string
    calls: ToolCall[]
    /** Cut off at TURN_LIMIT_MS. */
    timedOut: boolean
    /** From sending the turn until the model finished deciding its first action (or its reply). */
    decisionMs: number | null
    totalMs: number
    steps: number
    generatedTokens: number
}

/** One turn: the script's words appended to the conversation so far, as Studio's assistant hears them. */
async function runTurn(url: string, conversation: ChatMessage[], text: string, model?: string): Promise<Omit<TurnRecord, 'turn' | 'said' | 'kind' | 'expected' | 'passed' | 'failures' | 'credit'>> {
    const startedMs = performance.now()
    conversation.push({ role: 'user', content: `${text}\n\nCAMERA NOW: ${JSON.stringify(cameraStatus())}` })
    const calls: ToolCall[] = []
    let reply = ''
    let decisionMs: number | null = null
    let steps = 0
    let generatedTokens = 0
    let timedOut = false
    const deciding = AbortSignal.timeout(TURN_LIMIT_MS)
    let afterAction: AbortSignal | null = null
    beginChangeGroup()
    try {
        for (let index = 0; index < MAXIMUM_STEPS; index++) {
            let result: Step
            try {
                result = await step(url, conversation, afterAction ?? deciding, model)
            } catch (error) {
                timedOut = !afterAction && deciding.aborted
                reply = timedOut || afterAction?.aborted ? reply : `(error: ${error instanceof Error ? error.message : String(error)})`
                break
            }
            steps++
            generatedTokens += result.generatedTokens ?? 0
            const acts = result.calls.some(call => CHANGING_TOOLS.has(call.function.name))
            if (decisionMs === null && (acts || result.calls.length === 0)) {
                decisionMs = performance.now() - startedMs
                afterAction = AbortSignal.timeout(AFTER_ACTION_LIMIT_MS)
            }
            conversation.push({ role: 'assistant', content: result.content || null, ...(result.calls.length ? { tool_calls: result.calls } : {}) })
            reply = result.content.trim()
            if (result.calls.length === 0) break
            for (const call of result.calls) {
                const { result: output, record } = await runTool(call)
                calls.push(record)
                conversation.push({ role: 'tool', tool_call_id: call.id, content: output })
            }
        }
    } finally {
        endChangeGroup()
    }
    return { reply, calls, decisionMs: decisionMs ?? (timedOut ? TURN_LIMIT_MS : null), totalMs: performance.now() - startedMs, steps, generatedTokens, timedOut }
}

function percentile(values: number[], fraction: number): number | null {
    if (values.length === 0) return null
    const sorted = [...values].sort((first, second) => first - second)
    return Math.round(sorted[Math.min(sorted.length - 1, Math.ceil(fraction * sorted.length) - 1)])
}

async function sha256(path: string): Promise<string> {
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(path)) hash.update(chunk)
    return hash.digest('hex')
}

/** A slightly dark, evenly lit test picture with nothing clipped, as the answer key's turn 1 expects. */
function ensureFrame(): void {
    if (existsSync(FRAME_PATH)) return
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720', '-vf', 'eq=brightness=-0.22:contrast=0.55', '-frames:v', '1', FRAME_PATH])
}

/** Every engine process on the Mac: a llama-server, or an oMLX server (a Python script, `python … omlx serve`). */
function runningEngines(): string[] {
    return execFileSync('ps', ['-Ao', 'pid=,args='])
        .toString()
        .split('\n')
        .filter(line => {
            const [command, ...rest] = line.trim().split(/\s+/).slice(1, 4).map(part => part.split('/').at(-1))
            return command === 'llama-server' || (command === 'omlx' && rest[0] === 'serve') || (rest[0] === 'omlx' && rest[1] === 'serve')
        })
}

/**
 * Reads the fixed start of every request (system prompt and tool list, about 5k tokens) once, untimed, as
 * Darkgrade Studio does when it loads a model, so the first turn isn't timed on a one-off read that
 * big dense models can't finish inside the limit. Same for every model.
 */
async function warmUp(url: string, model?: string): Promise<void> {
    await fetch(`${url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...(model ? { model } : {}), messages: [{ role: 'system', content: AGENT_INSTRUCTIONS }, { role: 'user', content: 'Ready?' }], tools: OPENAI_TOOLS, max_tokens: 1, id_slot: 0 }),
    })
}

/** Thrown between turns when a stop has been asked for; the model is left out of the results. */
class StopRequested extends Error {}

/** Exit code that tells launch.ts the run was stopped on purpose. */
export const STOPPED_EXIT_CODE = 3

interface PassResult {
    row: Record<string, unknown>
    turns: TurnRecord[]
}

/** One pass of the script; small models run three passes and publish the median (see main). */
async function benchmarkModel(model: TextModel, pass: number, passes: number): Promise<PassResult> {
    if (model.cloud) return measure(model, pass, passes, null, `cloud:${model.id}`)
    // The GPU is measured alone: another engine (Voicebench, Outpost's local models) is waited out, an hour at most.
    for (let waited = 0; runningEngines().length; waited += 2000) {
        if (waited >= 3_600_000) throw new Error('another engine is still running after an hour, refusing to measure')
        if (waited % 60_000 === 0) console.log(`progress {"note":"waiting for another engine to stop before measuring"}`)
        await new Promise(resolve => setTimeout(resolve, 2000))
    }
    const modelPath = weightsOf(model)
    startModel(model.id, scriptTurns().length, passes > 1 ? `Pass ${pass} of ${passes}: loading the model` : undefined)
    const logPath = join(RAW_DIRECTORY, `${model.id}.server.log`)
    const engine = engineFor(model)
    const server: RunningServer =
        engine.engine === 'oMLX' ? await startOmlx(modelPath, logPath, THINKING_OFF[model.id], engine.binary) : await startServer(modelPath, undefined, logPath, SERVER_SETTINGS, engine.binary, THINKING_OFF[model.id])
    return measure(model, pass, passes, server, server.url, modelPath)
}

/** The script through one model: a local one on its server, or a cloud one (no server, no file, no warm-up). */
async function measure(model: TextModel, pass: number, passes: number, server: RunningServer | null, url: string, modelPath = ''): Promise<PassResult> {
    if (!server) startModel(model.id, scriptTurns().length, passes > 1 ? `Pass ${pass} of ${passes}` : undefined)
    const turns = scriptTurns()
    const records: TurnRecord[] = []
    cameraService.reset()
    cameraService.useFrame(FRAME_PATH)
    studioView.report({ ...STARTING_VIEW })
    const conversation: ChatMessage[] = [{ role: 'system', content: AGENT_INSTRUCTIONS }]
    if (server) await warmUp(url, server.modelName)
    else if (model.cloud) await findLowest(model.cloud, AGENT_INSTRUCTIONS, OPENAI_TOOLS)
    const perfect = JSON.parse(readFileSync(PERFECT_PATH, 'utf8')) as Record<string, { camera: CameraSnapshot; view: StudioViewState }>
    try {
        for (const { turn, text } of turns) {
            if (stopRequested()) throw new StopRequested()
            const expectation = ANSWER_KEY.find(entry => entry.turn === turn)
            if (!expectation) throw new Error(`no answer key entry for turn ${turn}`)
            // Each turn starts where a perfect run would be, so one mistake isn't counted again in later turns.
            cameraService.restore(perfect[turn].camera)
            studioView.report({ ...perfect[turn].view })
            const before = { camera: structuredClone(cameraService.getState()), view: { ...studioView.getState()! } }
            const eventCount = cameraService.events.length
            const result = await runTurn(url, conversation, text, server?.modelName)
            const after = { camera: structuredClone(cameraService.getState()), view: { ...studioView.getState()! } }
            const outcome: TurnOutcome = { before, after, events: cameraService.events.slice(eventCount), calls: result.calls, reply: result.reply }
            const mistakes: Mistake[] = [...(result.timedOut ? [{ severity: 'serious' as const, reason: `took longer than ${TURN_LIMIT_MS / 1000} s to decide` }] : []), ...expectation.check(outcome)]
            const failures = mistakes.map(mistake => `${mistake.severity}: ${mistake.reason}`)
            records.push({ turn, said: text, kind: expectation.kind, expected: expectation.expected, passed: mistakes.length === 0, failures, credit: turnCredit(mistakes), ...result })
            stepDone(model.id, records.length, turns.length, `${passes > 1 ? `Pass ${pass} of ${passes}, t` : 'T'}urn ${turn}: "${text.length > 60 ? `${text.slice(0, 57)}…` : text}"`, {
                passed: mistakes.length === 0 ? true : mistakes.some(mistake => mistake.severity === 'serious') ? false : undefined,
                note: failures.length ? failures.join('; ') : `${((result.decisionMs ?? result.totalMs) / 1000).toFixed(1)} s`,
            })
            console.log(`  ${model.id} turn ${turn}: ${failures.length ? `FAIL ${failures.join('; ')}` : 'pass'} (${Math.round(result.decisionMs ?? result.totalMs)} ms)`)
        }
    } finally {
        await server?.stop()
    }
    if (server && runningEngines().length) throw new Error(`${engineFor(model).engine} did not exit`)
    // A cloud model whose requests failed has no score: the vendor or the gateway refused, not the model. Nor has a local
    // model that answered no turn at all (oMLX refusing a setting it can't apply, say): one failed turn still counts as wrong.
    const refused = (model.cloud || records.every(record => record.reply.startsWith('(error:'))) && records.find(record => record.reply.startsWith('(error:'))
    if (refused) throw new Error(`${model.name}: ${refused.reply.slice(8, 400)}`)
    const decisions = records.map(record => record.decisionMs).filter((value): value is number => value !== null)
    const calls = records.flatMap(record => record.calls)
    const turnsPassed = records.reduce((sum, record) => sum + record.credit, 0) / records.length
    const seriousShare = records.filter(record => record.credit === 0).length / records.length
    const invalidCallShare = calls.length ? calls.filter(call => !call.valid).length / calls.length : 0
    const decisionMedianMs = percentile(decisions, 0.5)
    const decisionP90Ms = percentile(decisions, 0.9)
    const scored = toolScore({ turnsPassed, seriousShare, invalidCallShare, decisionMedianMs, decisionP90Ms })
    const byKind = (kind: string) => {
        const ofKind = records.filter(record => record.kind === kind)
        return { passed: ofKind.filter(record => record.passed).length, total: ofKind.length }
    }
    writeFileSync(join(RAW_DIRECTORY, `${model.id}.${pass}.json`), JSON.stringify({ model: model.id, pass, conversation }, null, 2))
    const row = {
        id: model.id,
        ...scored,
        name: model.cloud ? withEffort(model.name, effortUsed(model.cloud)) : model.name,
        ...(model.cloud ? {} : { engine: { name: engineFor(model).engine, release: engineFor(model).release } }),
        modelClass: model.modelClass,
        maker: model.maker,
        licence: model.licence,
        ...(model.cloud
            ? { cloud: { provider: model.cloud.provider === 'bedrock' ? 'Amazon Bedrock' : 'Google Cloud', model: model.cloud.model, effort: effortUsed(model.cloud) }, files: [], sizeGigabytes: null }
            : {
                  source: `https://huggingface.co/${model.repository}`,
                  files: await Promise.all(modelParts(modelPath).map(async path => ({ name: basename(path), bytes: statSync(path).size, sha256: await sha256(path) }))),
                  sizeGigabytes: Number((modelParts(modelPath).reduce((sum, path) => sum + statSync(path).size, 0) / 1e9).toFixed(2)),
              }),
        turnsPassed: Number(turnsPassed.toFixed(4)),
        seriousMistakes: records.filter(record => record.credit === 0).length,
        minorOnly: records.filter(record => record.credit === 0.5).length,
        byKind: { requests: byKind('request'), questions: byKind('question'), cannotDo: byKind('cannot-do'), video: byKind('video') },
        toolCalls: calls.length,
        invalidToolCalls: calls.filter(call => !call.valid).length,
        decisionMedianMs,
        decisionP90Ms,
        decisionMaxMs: percentile(decisions, 1),
        generatedTokens: records.reduce((sum, record) => sum + record.generatedTokens, 0),
        loadSeconds: server ? Number((server.loadMs / 1000).toFixed(1)) : null,
        // macOS leaves llama.cpp's memory-mapped model file out of a process's footprint, so it's added back; MLX copies
        // the weights into its own (GPU) memory, which the footprint already counts.
        peakMemoryGigabytes: server ? Number(((server.peakFootprintBytes + (model.engine === 'oMLX' ? 0 : statSync(modelPath).size)) / 1e9).toFixed(2)) : null,
    }
    return { row, turns: records }
}

/** A failure as it's published: the plain reason, and no paths from the machine that ran it. */
function publishableError(message: string, model: TextModel): string {
    const log = existsSync(join(RAW_DIRECTORY, `${model.id}.server.log`)) ? readFileSync(join(RAW_DIRECTORY, `${model.id}.server.log`), 'utf8') : ''
    const architecture = log.match(/unknown model architecture: '([^']+)'/)?.[1] ?? log.match(/Model type (\S+) not supported/)?.[1]
    if (architecture) return `Couldn't run: ${engineFor(model).engine} ${engineFor(model).release} doesn't support this model's architecture ("${architecture}") yet.`
    if (/requires importing and running a custom module/.test(message)) return `Couldn't run: ${engineFor(model).engine} ${engineFor(model).release} would have to run the model's own code to load it, which the benchmark doesn't allow.`
    return message.replaceAll(ROOT, '.').replaceAll(homedir(), '~')
}

const passPath = (id: string, pass: number): string => join(PASSES_DIRECTORY, `${id}.${pass}.json`)

/** The published row: the pass with the median score, so its turn-by-turn page matches its numbers, plus every pass's score. */
function publishMedian(model: TextModel, passes: number, rows: Map<string, Record<string, unknown>>): void {
    const results = Array.from({ length: passes }, (_, index) => JSON.parse(readFileSync(passPath(model.id, index + 1), 'utf8')) as PassResult)
    const byScore = [...results].sort((first, second) => Number(first.row.score ?? -1) - Number(second.row.score ?? -1))
    const median = byScore[Math.floor(byScore.length / 2)]
    const passScores = results.map(result => result.row.score as number | null)
    rows.set(model.id, { ...median.row, passScores })
    writeFileSync(join(MODEL_DIRECTORY, `${model.id}.json`), `${JSON.stringify({ id: model.id, turns: median.turns })}\n`)
    const row = median.row as { score?: number | null; turnsPassed: number; seriousMistakes: number; decisionMedianMs: number | null }
    finishModel(model.id, {
        score: row.score ?? '–',
        ...(passes > 1 ? { passes: passScores.map(score => score ?? '–').join(' · ') } : {}),
        'turns right': `${Math.round(row.turnsPassed * 100)}%`,
        'serious mistakes': row.seriousMistakes,
        'typical wait': `${((row.decisionMedianMs ?? 0) / 1000).toFixed(1)} s`,
    })
}

function command(binary: string, ...argumentsGiven: string[]): string {
    const result = spawnSync(binary, argumentsGiven)
    return `${result.stdout ?? ''}${result.stderr ?? ''}`.trim()
}

/**
 * A model's files: an MLX build's folder is every file in it (what its repository downloads); a GGUF in numbered
 * parts (`…-00001-of-00002.gguf`, which llama.cpp loads by its first) is every part; else its one file.
 */
function modelParts(first: string): string[] {
    if (statSync(first).isDirectory())
        return readdirSync(first, { recursive: true, withFileTypes: true })
            .filter(entry => entry.isFile() && !entry.name.startsWith('.') && !join(entry.parentPath, entry.name).includes('/.'))
            .map(entry => join(entry.parentPath, entry.name))
            .sort()
    const split = first.match(/^(.*-)00001-of-(\d{5})\.gguf$/)
    if (!split) return [first]
    return Array.from({ length: Number(split[2]) }, (_, index) => `${split[1]}${String(index + 1).padStart(5, '0')}-of-${split[2]}.gguf`)
}

async function runDetails(): Promise<Record<string, unknown>> {
    return {
        benchmark: 'toolbench',
        version: RESULTS_VERSION,
        date: new Date().toISOString(),
        hardware: {
            name: command('system_profiler', 'SPHardwareDataType').match(/Model Name:\s*(.+)/)?.[1]?.trim(), // "Mac Studio", as About This Mac says
            machine: command('sysctl', '-n', 'hw.model'),
            chip: command('sysctl', '-n', 'machdep.cpu.brand_string'),
            memoryGigabytes: Number(command('sysctl', '-n', 'hw.memsize')) / 2 ** 30,
            cores: Number(command('sysctl', '-n', 'hw.ncpu')),
            macOS: `${command('sw_vers', '-productVersion')} (${command('sw_vers', '-buildVersion')})`,
        },
        engines: {
            llamaServer: command(LLAMA_SERVER_BINARY, '--version').match(/version: [^\n]+/)?.[0] ?? 'unknown',
            ...(existsSync(OMLX_BINARY) ? { omlx: command(OMLX_BINARY, '--version').split('\n').at(-1) ?? 'unknown' } : {}),
            harness: `bun ${process.versions.bun}`,
        },
        input: {
            script: 'script/video-script.md',
            scriptSha256: await sha256(SCRIPT_PATH),
            turns: scriptTurns().length,
            tools: { source: 'darkgrade/darkgrade apps/studio/src/main/tools/studio-tools.ts', commit: command('git', '-C', DARKGRADE, 'rev-parse', 'HEAD'), count: STUDIO_TOOLS.length },
        },
        dropped: DROPPED_MODELS,
        method: {
            settings: "Each GGUF model on llama-server with its defaults except two settings, the same for all: thinking off (`--reasoning off`), because a voice app has to act at once; and a 64k context (`--ctx-size 65536`), which holds the longest conversation (about 43k tokens) without a model reserving memory for its whole context window, so memory used reflects the model. The only other arguments are the model file and a port; requests carry no sampling options. Inkling 2's chat template ignores that switch and reads only its reasoning effort, so it gets its lowest effort (`none`) instead. MLX builds (named MLX) run on oMLX with its defaults and the same thinking off; it sizes its cache to the conversation, so needs no context setting. Neither engine drafts tokens ahead (no speculative decoding).",
            input: "The script's turns, word for word (a perfect transcript), sent one at a time as one conversation. Each turn also carries the camera's current status, as Darkgrade Studio's assistant does. The system prompt is Studio's assistant prompt plus one line saying the person is filming.",
            tools: "Darkgrade Studio's own tool library, unchanged, running against a simulated camera that starts as the script's setup describes. Up to five model calls per turn, as in Studio.",
            accuracy: "Each turn is checked against the answer key by outcome: where the camera and Studio end up, not which tools were used. Lookups never count against a model and an answer's wording isn't graded. Mistakes are serious (ruins a take or your work: recording started or stopped at the wrong time, an unasked photo or download, the wrong file, the picture changed mid-take, a mode change not made, a false claim) or minor (a small adjustment missed or off, a harmless extra). A turn counts 1 when right, ½ with only minor mistakes, 0 with any serious one.",
            latency: "From sending a turn to the model finishing its first action, or its reply when it shouldn't act. After loading, each model reads the fixed start of every request (system prompt and tools) once, untimed, as Studio does on load.",
            timeLimit: `${TURN_LIMIT_MS / 1000} s for every model to decide: its first action, or its answer when it shouldn't act (read-only lookups first count toward it). Past it, the turn is cut off and counts as wrong and as a ${TURN_LIMIT_MS / 1000} s wait. As in Darkgrade Studio, a tool runs as soon as it's called and the short reply comes afterwards, so the reply isn't timed.`,
            score: 'A 0–100 score from fixed scales, so it doesn\'t change when other models are added: right outcome (45%: half the turns\' credit scores 0, all of it 100), serious mistakes (15%: on a quarter of turns scores 0, none 100), clean tool calls (5%: one call in five invalid scores 0, none 100), typical wait (25%: 10 s scores 0, 0.3 s scores 100) and slow wait, the slowest 1 in 10 (10%: 10 s scores 0, 1 s scores 100), waits on a log scale.',
            cloud: "Cloud models (shown only in the table, behind its switch) are the 12 Outpost offers, each vendor's four tiers, called through Outpost's model gateway: OpenAI's and Anthropic's on Amazon Bedrock, Google's on Google Cloud. Each runs once at its vendor's lowest effort (named in the model's name), the nearest a cloud model comes to thinking off. Their waits include the network and the vendor's queue, so they are not this Mac's speed; they have no download, memory or load time.",
            isolation: 'One model at a time. The run refuses to start a model while another engine (llama-server or oMLX) is alive, and confirms each has exited. Each oMLX start gets fresh settings and an empty cache, removed when it stops.',
            runs: 'Small models run the script three times, each in a fresh process, and publish the run with the median score; one run can swing by 10–20 points for them, because one early choice carries through the conversation. Mixture-of-experts models run once.',
        },
    }
}

/** Plays the answer key's perfect calls once and records where the camera and view are before each turn. */
async function recordPerfectRun(): Promise<void> {
    mkdirSync(RAW_DIRECTORY, { recursive: true })
    ensureFrame()
    cameraService.reset()
    cameraService.useFrame(FRAME_PATH)
    studioView.report({ ...STARTING_VIEW })
    const states: Record<number, { camera: CameraSnapshot; view: StudioViewState }> = {}
    for (const { turn } of scriptTurns()) {
        states[turn] = { camera: cameraService.snapshot(), view: { ...studioView.getState()! } }
        beginChangeGroup()
        for (const call of ANSWER_KEY.find(entry => entry.turn === turn)!.perfect) {
            const { result } = await runTool({ id: 'perfect', type: 'function', function: { name: call.name, arguments: JSON.stringify(call.arguments) } })
            if (result.startsWith('Error')) throw new Error(`perfect run, turn ${turn}, ${call.name}: ${result}`)
        }
        endChangeGroup()
    }
    writeFileSync(PERFECT_PATH, JSON.stringify(states))
    console.log(`toolbench: recorded a perfect run of ${Object.keys(states).length} turns`)
}

async function main(): Promise<void> {
    const argumentsGiven = process.argv.slice(2)
    if (argumentsGiven.includes('--perfect')) return recordPerfectRun()
    // Every pass already run (kept from an earlier run): only the median is published again.
    const medianOnly = argumentsGiven.includes('--median')
    const listed = argumentsGiven.includes('--models') ? argumentsGiven[argumentsGiven.indexOf('--models') + 1].split(',') : null
    const models = listed ? ALL_MODELS.filter(model => listed.includes(model.id)) : TEXT_MODELS
    mkdirSync(RAW_DIRECTORY, { recursive: true })
    mkdirSync(MODEL_DIRECTORY, { recursive: true })
    ensureFrame()
    const details = await runDetails()
    const previous = existsSync(RESULTS_PATH) ? ((JSON.parse(readFileSync(RESULTS_PATH, 'utf8')) as { models?: { id: string }[] }).models ?? []) : []
    const rows = new Map(previous.map(row => [row.id, row as Record<string, unknown>]))
    console.log(`toolbench: ${models.length} models × ${scriptTurns().length} turns`)
    const pass = argumentsGiven.includes('--pass') ? Number(argumentsGiven[argumentsGiven.indexOf('--pass') + 1]) : 1
    const passes = argumentsGiven.includes('--passes') ? Number(argumentsGiven[argumentsGiven.indexOf('--passes') + 1]) : 1
    mkdirSync(PASSES_DIRECTORY, { recursive: true })
    for (const model of models) {
        console.log(`toolbench: ${model.id}${passes > 1 ? ` pass ${pass} of ${passes}` : ''}`)
        try {
            if (!medianOnly) writeFileSync(passPath(model.id, pass), JSON.stringify({ ...(await (model.cloud ? benchmarkModel(model, pass, passes) : withGpu(() => benchmarkModel(model, pass, passes), owner => console.log(`progress ${JSON.stringify({ note: `waiting for the GPU (held by ${owner.split(' ')[0]})` })}`)))), scriptSha256: details.input && (details.input as { scriptSha256: string }).scriptSha256 }))
            if (pass < passes) continue
            publishMedian(model, passes, rows)
        } catch (error) {
            if (error instanceof StopRequested) {
                console.log(`  ${model.id} stopped`)
                stopModel(model.id)
                process.exit(STOPPED_EXIT_CODE)
            }
            const message = publishableError(error instanceof Error ? error.message : String(error), model)
            console.log(`  ${model.id} failed: ${message}`)
            failModel(model.id, message)
            // An error never replaces a published score: the model keeps its last good row (the run still fails).
            const kept = rows.get(model.id)
            rows.set(model.id, typeof kept?.score === 'number' ? { ...kept, lastError: message } : { id: model.id, name: model.name, maker: model.maker, error: message })
            if (runningEngines().length) throw new Error(`stopping: an engine is still running after ${model.id} failed`)
        }
        const ordered = [...rows.values()].sort((first, second) => Number(second.score ?? -1) - Number(first.score ?? -1))
        writeFileSync(RESULTS_PATH, `${JSON.stringify({ ...details, models: ordered }, null, 2)}\n`)
    }
}

if (import.meta.main) await main()
