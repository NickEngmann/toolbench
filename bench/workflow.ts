/**
 * Toolbench as a workflow (Outpost's workflows). One run:
 *
 *   toolbench ─┬─ perfect              where the camera and Studio should be before each turn
 *              ├─ model × N ── pass × 1–3   one pass of the script, in a fresh process (bench/run.ts)
 *              └─ publish              results/toolbench.json, results/models/*.json and results/perfect.json, to GitHub
 *
 * Models run one at a time (a concurrency limit of one on the GPU). Small models run three passes and
 * publish the median; mixture-of-experts models run one. A pass is kept under the script, the model's
 * file, the harness and Studio's tools, so a later run reuses it; "Run without cache" (force) redoes all.
 */
import { ALL_MODELS, CLOUD_MODELS, TEXT_MODELS, modelPath, type TextModel } from '@bench/models'
import { DARKGRADE, ROOT, writeStudioConfig } from '@bench/studio-config'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { createInterface } from 'node:readline'
import { type JsonObject, type TaskContext, fileHash, workflows } from 'outpost-workflows'

const REPOSITORY = 'darkgrade/toolbench'
const RESULTS_PATH = join(ROOT, 'results', 'toolbench.json')
const MODEL_DIRECTORY = join(ROOT, 'results', 'models')
/** Where the camera is before each turn, as published for the site's replay. */
const PERFECT_START_PATH = join(ROOT, 'results', 'perfect.json')
const PASSES_DIRECTORY = join(ROOT, 'results', 'raw', 'passes')
/**
 * Each model's row and turns as its task finished, where nothing replaces them: Outpost copies this repository over
 * the worker's files (results/raw aside) whenever it restarts the worker, so results/ can go back to the last
 * published version mid-run. Publish builds from these, never from results/ alone.
 */
const KEPT_DIRECTORY = join(ROOT, 'results', 'raw', 'kept')
function keep(id: string, row: Row): void {
    mkdirSync(KEPT_DIRECTORY, { recursive: true })
    writeFileSync(join(KEPT_DIRECTORY, `${id}.row.json`), JSON.stringify(row))
    const detail = join(MODEL_DIRECTORY, `${id}.json`)
    if (existsSync(detail)) writeFileSync(join(KEPT_DIRECTORY, `${id}.turns.json`), readFileSync(detail, 'utf8'))
}
const kept = (id: string, what: 'row' | 'turns'): string | null => {
    const path = join(KEPT_DIRECTORY, `${id}.${what}.json`)
    return existsSync(path) ? readFileSync(path, 'utf8') : null
}

// cloud: the 12 cloud models too (off unless asked; or name them in models).
type RunInput = { models?: string[]; force?: boolean; cloud?: boolean }
type ModelInput = { model: string; force?: boolean; key: string }
type PassInput = { model: string; pass: number; passes: number; force?: boolean; key: string }
type Row = JsonObject

/** Small models' scores swing between runs, so they run three times; mixture-of-experts and cloud models once. */
const passesFor = (model: TextModel): number => (model.modelClass === 'small' ? 3 : 1)
const modelById = (id: string): TextModel => {
    const model = ALL_MODELS.find(candidate => candidate.id === id)
    if (!model) throw new Error(`unknown model ${id}`)
    return model
}

/** What makes two passes "the same": the script, the harness, and the Studio tools they ran against. */
function inputKey(): string {
    const bench = readdirSync(join(ROOT, 'bench'))
        .filter(name => name.endsWith('.ts') && !['workflow.ts', 'worker.ts', 'start.ts'].includes(name))
        .sort()
        .map(name => fileHash(join(ROOT, 'bench', name)))
    const tools = spawnSync('git', ['-C', DARKGRADE, 'rev-parse', 'HEAD:apps/studio/src/main/tools'], { encoding: 'utf8' }).stdout.trim()
    return [fileHash(join(ROOT, 'script', 'video-script.md')), ...bench, tools].join('|')
}
const modelStamp = (model: TextModel) => {
    if (model.cloud) return `${model.cloud.provider}:${model.cloud.model}:${model.cloud.effort}`
    const path = modelPath(model)
    if (!existsSync(path)) return 'missing'
    if (!statSync(path).isDirectory()) return `${statSync(path).size}:${statSync(path).mtimeMs}`
    // An MLX build is its folder: every file's size and the newest change.
    const files = readdirSync(path, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => statSync(join(entry.parentPath, entry.name)))
    return `${files.reduce((sum, file) => sum + file.size, 0)}:${Math.max(...files.map(file => file.mtimeMs))}`
}

/** The parts of a recorded perfect-run snapshot the published file keeps. */
interface RecordedTurnStart {
    camera: {
        state: {
            settings: { iso?: string | null; shutterSpeed?: string | null; aperture?: string | null }
            controls?: Record<string, { value: string | null } | null> | null
            recording: boolean
            liveView: boolean
            osdOverlay: boolean | null
        }
        files: { filename: string }[]
        focalLengthMillimetres: number
    }
    view: { scope: string; zebras: boolean; focusPeaking: boolean }
}

/**
 * Writes results/perfect.json from the perfect run just recorded in results/raw/: where the camera and
 * Studio's view are before each turn, cut down to what a person would look at. The site's replay starts
 * each turn from it. It lives here, not in the harness, so it doesn't change what makes two passes the same.
 */
function publishPerfectRun(): void {
    const recorded = JSON.parse(readFileSync(join(ROOT, 'results', 'raw', 'perfect-run.json'), 'utf8')) as Record<string, RecordedTurnStart>
    const turns = Object.entries(recorded)
        .map(([turn, { camera, view }]) => ({
            turn: Number(turn),
            mode: [camera.state.controls?.photoVideoMode?.value, camera.state.controls?.exposureMode?.value].filter(Boolean).join(' '),
            iso: camera.state.settings.iso ?? '',
            shutterSpeed: camera.state.settings.shutterSpeed ?? '',
            aperture: camera.state.settings.aperture ?? '',
            kelvin: Number(camera.state.controls?.colorTemperature?.value),
            focalLengthMillimetres: camera.focalLengthMillimetres,
            recording: camera.state.recording,
            liveView: camera.state.liveView,
            cameraDisplay: camera.state.osdOverlay === true,
            scope: view.scope,
            zebras: view.zebras,
            focusPeaking: view.focusPeaking,
            files: camera.files.map(file => file.filename),
        }))
        .sort((first, second) => first.turn - second.turn)
    writeFileSync(PERFECT_START_PATH, `${JSON.stringify(turns, null, 1)}\n`)
}

/** One run of bench/run.ts in a fresh process; its progress lines go to the task's log. Cancelling the run ends it. */
async function runHarness(argumentsGiven: string[], context: TaskContext): Promise<void> {
    const child = spawn('bun', ['--tsconfig-override', writeStudioConfig(), join(ROOT, 'bench', 'run.ts'), ...argumentsGiven], { cwd: ROOT, env: { ...process.env, DARKGRADE_PATH: DARKGRADE }, stdio: ['ignore', 'pipe', 'pipe'] })
    const stop = () => child.kill('SIGINT')
    context.signal.addEventListener('abort', stop)
    const errors: string[] = []
    createInterface({ input: child.stderr! }).on('line', line => errors.push(line))
    for await (const line of createInterface({ input: child.stdout! })) if (line.startsWith('progress ')) await context.log(line.slice('progress '.length))
    const code = await new Promise<number>(resolve => (child.exitCode !== null ? resolve(child.exitCode) : child.on('exit', status => resolve(status ?? 1))))
    context.signal.removeEventListener('abort', stop)
    if (context.signal.aborted) throw new Error('Cancelled')
    if (code !== 0) throw new Error(errors.slice(-5).join('\n') || `bench/run.ts exited with ${code}`)
}

const passPath = (id: string, pass: number) => join(PASSES_DIRECTORY, `${id}.${pass}.json`)
const keptPass = (input: PassInput) => {
    const path = passPath(input.model, input.pass)
    if (input.force || !existsSync(path)) return false
    return (JSON.parse(readFileSync(path, 'utf8')) as { key?: string }).key === input.key
}
const rowOf = (id: string): Row | undefined => ((JSON.parse(readFileSync(RESULTS_PATH, 'utf8')) as { models: Row[] }).models ?? []).find(row => row.id === id)

export async function toolbench() {
    const { task, serve, start } = await workflows('toolbench')

    const perfect = task<{ force?: boolean }, { summary: string }>({
        name: 'perfect',
        timeout: '10m',
        fn: async (_input, context) => {
            await runHarness(['--perfect'], context)
            publishPerfectRun()
            return { summary: 'Recorded the perfect run' }
        },
    })

    const passTask = task<PassInput, { kept: boolean; score: number | null; summary: string }>({
        name: 'pass',
        timeout: '2h',
        fn: async (input, context) => {
            if (keptPass(input)) return { kept: true, score: null, summary: 'Reused from an earlier run' }
            await runHarness(['--models', input.model, '--pass', String(input.pass), '--passes', String(input.passes)], context)
            // A model llama.cpp cannot load yet leaves no pass, only its row's reason: skipped, not failed.
            const unloadable = rowOf(input.model)?.error
            if (!existsSync(passPath(input.model, input.pass)) && String(unloadable).startsWith("Couldn't run:")) return { kept: false, score: null, summary: `Skipped: ${unloadable}` }
            if (!existsSync(passPath(input.model, input.pass))) throw new Error(unloadable ? String(unloadable) : 'the pass ended without a result')
            // The pass file is the harness's; it's marked with what it ran on, so later runs can reuse it.
            const path = passPath(input.model, input.pass)
            const saved = JSON.parse(readFileSync(path, 'utf8')) as { row?: { score?: number | null }; key?: string }
            writeFileSync(path, JSON.stringify({ ...saved, key: input.key }))
            const score = saved.row?.score ?? null
            return { kept: false, score, summary: `Score ${score ?? '–'}` }
        },
    })

    const modelTask = task<ModelInput, { row: Row; summary: string }>({
        name: 'model',
        concurrency: { key: 'gpu', max: 1 },
        timeout: '6h',
        fn: async (input, context) => {
            const model = modelById(input.model)
            const passes = passesFor(model)
            const key = `${input.key}|${modelStamp(model)}`
            const results = []
            for (let pass = 1; pass <= passes; pass++) {
                results.push(await passTask.run({ model: model.id, pass, passes, force: input.force, key }, { label: passes > 1 ? `Pass ${pass} of ${passes}` : 'Pass', key: `pass:${model.id}:${pass}` }))
                if (results.at(-1)!.summary.startsWith('Skipped:')) break
            }
            // The last pass publishes the median when it runs; when every pass was kept, publish it from them.
            if (results.at(-1)!.kept) await runHarness(['--models', model.id, '--pass', String(passes), '--passes', String(passes), '--median'], context)
            const row = rowOf(model.id)
            if (!row) throw new Error(`No results row for ${model.id}`)
            if (!row.error && !row.lastError) keep(model.id, row)
            if (String(row.error).startsWith("Couldn't run:")) return { row, summary: `Skipped: ${row.error}` }
            if (row.error || row.lastError) throw new Error(String(row.error || row.lastError))
            return { row, summary: `Score ${row.score ?? '–'}${passes > 1 ? ` (passes ${(row.passScores as (number | null)[]).map(score => score ?? '–').join(' · ')})` : ''}` }
        },
    })

    const publishTask = task<{ models: string[]; rows?: Row[] }, { commit: string | null; summary: string }>({
        name: 'publish',
        fn: async (input, context) => {
            // The published results with this run's rows set in: each model's row as its task returned it (or as kept),
            // never an error over a published score.
            const results = JSON.parse(readFileSync(RESULTS_PATH, 'utf8')) as { models: Row[] }
            const byId = new Map(results.models.map(row => [String(row.id), row]))
            for (const id of input.models) {
                const given = input.rows?.find(row => row.id === id)
                const row = given && !given.error ? given : kept(id, 'row') ? (JSON.parse(kept(id, 'row')!) as Row) : given
                if (!row || (row.error && typeof byId.get(id)?.score === 'number')) continue
                byId.set(id, row)
            }
            results.models = [...byId.values()].sort((first, second) => Number(second.score ?? -1) - Number(first.score ?? -1))
            writeFileSync(RESULTS_PATH, `${JSON.stringify(results, null, 2)}\n`)
            const files: Record<string, string> = { [relative(ROOT, RESULTS_PATH)]: readFileSync(RESULTS_PATH, 'utf8') }
            for (const id of input.models) {
                const detail = join(MODEL_DIRECTORY, `${id}.json`)
                const turns = existsSync(detail) ? readFileSync(detail, 'utf8') : kept(id, 'turns')
                if (turns) files[relative(ROOT, detail)] = turns
            }
            if (existsSync(PERFECT_START_PATH)) files[relative(ROOT, PERFECT_START_PATH)] = readFileSync(PERFECT_START_PATH, 'utf8')
            if (!context.inOutpost) return { commit: null, summary: 'Written here (not in Outpost, so not published)' }
            const { commit } = await context.publish({ repo: REPOSITORY, files, message: 'Update results' })
            return { commit, summary: commit ? `Published ${commit.slice(0, 7)}` : 'Nothing changed' }
        },
    })

    const run = task<RunInput, { scored: number; summary: string }>({
        name: 'toolbench',
        timeout: '72h',
        fn: async (input, context) => {
            mkdirSync(PASSES_DIRECTORY, { recursive: true })
            const models = input.models ?? [...TEXT_MODELS, ...(input.cloud ? CLOUD_MODELS : [])].map(model => model.id)
            await context.plan([
                { key: 'perfect', label: 'Perfect run', kind: 'perfect' },
                ...models.flatMap(id => {
                    const passes = passesFor(modelById(id))
                    return [
                        { key: `model:${id}`, label: modelById(id).name, kind: 'model' },
                        ...Array.from({ length: passes }, (_, index) => ({ key: `pass:${id}:${index + 1}`, label: passes > 1 ? `Pass ${index + 1} of ${passes}` : 'Pass', kind: 'pass', parent: `model:${id}` })),
                    ]
                }),
                { key: 'publish', label: 'Publish', kind: 'publish' },
            ])
            await perfect.run({}, { label: 'Perfect run', key: 'perfect' })
            const key = inputKey()
            const rows: Row[] = []
            for (const id of models) {
                try {
                    rows.push((await modelTask.run({ model: id, force: input.force, key }, { label: modelById(id).name, key: `model:${id}` })).row)
                } catch (error) {
                    rows.push({ id, error: error instanceof Error ? error.message : String(error) })
                }
            }
            const published = await publishTask.run({ models, rows }, { label: 'Publish', key: 'publish' })
            const scored = rows.filter(row => !row.error).length
            const failed = rows.filter(row => row.error && !String(row.error).startsWith("Couldn't run:")) // llama.cpp can't load it yet: skipped, not failed
            if (failed.length) throw new Error(`${failed.length} of ${rows.length} models failed (${published.summary}): ${failed.map(row => `${row.id}: ${row.error}`).join('; ').slice(0, 2000)}`)
            return { scored, summary: `${scored} of ${rows.length} models scored · ${published.summary}` }
        },
    })

    return { serve, start, run }
}
