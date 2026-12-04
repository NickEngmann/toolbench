/**
 * Runs one model's server at a time: starts it, waits until it answers, samples its memory, and
 * stops it, confirming it has exited so the next model gets the whole GPU and memory.
 */
import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { createWriteStream, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { LLAMA_SERVER_BINARY, OMLX_BINARY } from '@bench/models'

const STARTUP_TIMEOUT_MS = 15 * 60_000
const MEMORY_SAMPLE_INTERVAL_MS = 1000

export function freePort(): Promise<number> {
    return new Promise((done, fail) => {
        const server = createServer()
        server.once('error', fail)
        server.listen(0, '127.0.0.1', () => {
            const address = server.address()
            const port = typeof address === 'object' && address ? address.port : 0
            server.close(() => done(port))
        })
    })
}

/** Physical footprint in bytes: on Apple Silicon this includes GPU (Metal) memory, which RSS misses. */
function footprintBytes(pid: number): number | null {
    try {
        const output = execFileSync('footprint', ['-p', String(pid)], { stdio: ['ignore', 'pipe', 'ignore'] }).toString()
        const match = output.match(/Footprint:\s*([\d.]+)\s*(KB|MB|GB)/)
        if (!match) return null
        return Number(match[1]) * { KB: 1e3, MB: 1e6, GB: 1e9 }[match[2] as 'KB' | 'MB' | 'GB']
    } catch {
        return null
    }
}

export class RunningServer {
    peakFootprintBytes = 0
    private sampler: ReturnType<typeof setInterval> | null = null

    constructor(
        readonly child: ChildProcess,
        readonly port: number,
        readonly loadMs: number,
        /** How long a stopping server gets before it is killed. */
        private readonly graceMs = 5000,
        /** Removes what the server needed only while it ran. */
        private readonly cleanup: () => void = () => {},
        /** The model name requests must carry (oMLX serves models by name); llama-server needs none. */
        readonly modelName?: string
    ) {}

    get url(): string {
        return `http://127.0.0.1:${this.port}`
    }

    private sampleMemory(): void {
        const bytes = this.child.pid ? footprintBytes(this.child.pid) : null
        if (bytes && bytes > this.peakFootprintBytes) this.peakFootprintBytes = bytes
    }

    startSampling(): void {
        this.sampleMemory()
        this.sampler = setInterval(() => this.sampleMemory(), MEMORY_SAMPLE_INTERVAL_MS)
    }

    /** Stops the server and waits until its process is gone. */
    async stop(): Promise<void> {
        if (this.sampler) clearInterval(this.sampler)
        this.sampleMemory()
        if (this.child.exitCode === null && this.child.signalCode === null) {
            const exited = new Promise<void>(done => this.child.once('exit', () => done()))
            this.child.kill('SIGTERM')
            const forced = setTimeout(() => this.child.kill('SIGKILL'), this.graceMs)
            await exited
            clearTimeout(forced)
        }
        this.cleanup()
    }
}

export interface EngineLaunch {
    command: string
    arguments: string[]
    port: number
    logPath: string
    /** Path that answers 200 once the model is loaded. */
    healthPath: string
    environment?: Record<string, string>
    graceMs?: number
    cleanup?: () => void
    modelName?: string
}

export async function startEngine(launch: EngineLaunch): Promise<RunningServer> {
    const startedMs = performance.now()
    const child = spawn(launch.command, launch.arguments, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...launch.environment } })
    const log = createWriteStream(launch.logPath)
    child.stdout?.pipe(log)
    child.stderr?.pipe(log)
    let exitDescription: string | null = null
    child.once('exit', (code, signal) => {
        exitDescription = signal ? `stopped by ${signal}` : `exited with code ${code}`
    })
    const deadline = Date.now() + STARTUP_TIMEOUT_MS
    while (Date.now() < deadline) {
        if (exitDescription) throw new Error(`${launch.command} ${exitDescription}; see ${launch.logPath}`)
        try {
            const response = await fetch(`http://127.0.0.1:${launch.port}${launch.healthPath}`)
            if (response.ok) {
                const server = new RunningServer(child, launch.port, performance.now() - startedMs, launch.graceMs, launch.cleanup, launch.modelName)
                server.startSampling()
                return server
            }
        } catch {
            // still loading
        }
        await new Promise(done => setTimeout(done, 100))
    }
    child.kill('SIGKILL')
    throw new Error(`${launch.command} did not start within ${STARTUP_TIMEOUT_MS / 1000} s`)
}

/** Launches llama-server with only what it must be told: the model, its projector and a port. */
export async function startServer(modelPath: string, projectorPath: string | undefined, logPath: string, extraArguments: string[] = [], binary = LLAMA_SERVER_BINARY, templateArguments: Record<string, unknown> = {}): Promise<RunningServer> {
    const port = await freePort()
    const projector = projectorPath ? ['--mmproj', projectorPath] : []
    return startEngine({
        command: binary,
        arguments: ['--model', modelPath, ...projector, '--host', '127.0.0.1', '--port', String(port), '--no-webui', ...extraArguments, ...(Object.keys(templateArguments).length ? ['--chat-template-kwargs', JSON.stringify(templateArguments)] : [])],
        port,
        logPath,
        healthPath: '/health',
    })
}

/**
 * Launches oMLX on one MLX build, as llama-server is launched: with only the model, a port, and thinking off.
 * oMLX serves every model in a folder and keeps its settings, caches and logs under a base path, so each start
 * gets a fresh temporary folder holding just this model and a base path with one setting file, removed when it
 * stops: nothing one pass leaves (its prefix cache on disk) reaches the next. The model is pinned, so oMLX loads
 * it at start and /health answers 200 only once it is loaded, which makes load time comparable with llama.cpp's.
 */
export async function startOmlx(modelDirectory: string, logPath: string, templateArguments: Record<string, unknown> = {}, binary = OMLX_BINARY): Promise<RunningServer> {
    const port = await freePort()
    const root = mkdtempSync(join(tmpdir(), 'toolbench-omlx-'))
    const cleanup = () => rmSync(root, { recursive: true, force: true })
    try {
        const name = basename(modelDirectory)
        mkdirSync(join(root, 'models'))
        symlinkSync(modelDirectory, join(root, 'models', name))
        mkdirSync(join(root, 'base'))
        const settings = { is_pinned: true, enable_thinking: false, ...(Object.keys(templateArguments).length ? { chat_template_kwargs: templateArguments } : {}) }
        writeFileSync(join(root, 'base', 'model_settings.json'), JSON.stringify({ version: 3, models: { [name]: settings } }))
        const server = await startEngine({
            command: binary,
            arguments: ['serve', '--model-dir', join(root, 'models'), '--base-path', join(root, 'base'), '--host', '127.0.0.1', '--port', String(port), '--headless', '--no-hf-cache'],
            port,
            logPath,
            healthPath: '/health',
            // oMLX releases the model's Metal memory on shutdown; killing it mid-release can leave memory wired.
            graceMs: 60_000,
            cleanup,
            modelName: name,
        })
        // A model oMLX can't load leaves the server up and healthy, answering every request with an error (llama-server
        // exits instead), so its load is confirmed here.
        const health = (await (await fetch(`${server.url}/health`)).json()) as { engine_pool?: { loaded_count?: number } }
        if (health.engine_pool?.loaded_count !== 1) {
            await server.stop()
            const reason = readFileSync(logPath, 'utf8').match(/Model load failed[^\n]*\n(?:.*\n)*?\w*Error: ([^\n]+)/)?.[1]
            throw new Error(`oMLX could not load the model${reason ? `: ${reason}` : ''}`)
        }
        return server
    } catch (error) {
        cleanup()
        throw error
    }
}
