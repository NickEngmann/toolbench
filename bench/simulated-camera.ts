/**
 * A camera that lives in memory, set up as the script's opening describes (script/video-script.md,
 * "Setup"). Toolbench swaps it in for Studio's `@main/camera-service`, so Studio's real tool code
 * (relative exposure, undo, Slate's generated camera tools, status) runs unchanged without a camera or the app.
 * Studio's camera tools reach the camera through `operation(name, input)`, Slate's runtime call: this answers each
 * operation the way Slate's Camera does (its result shapes and its spelling of values: `f/4`, `Manual`, `video`).
 */
import type { CameraControl, CameraControlName, CameraState, FileEntry } from '@shared/ipc'
import { CAMERA_CONTROL_LABELS, CAMERA_CONTROL_NAMES } from '@shared/ipc'
import { readFileSync } from 'node:fs'

export type CameraEvent =
    | { kind: 'setting'; setting: string; from: string | null; to: string }
    | { kind: 'focus'; x?: number; y?: number }
    | { kind: 'photo' }
    | { kind: 'recording'; on: boolean }
    | { kind: 'liveView'; on: boolean }
    | { kind: 'zoom'; direction: 'wide' | 'tele' }
    | { kind: 'overlay'; on: boolean }
    | { kind: 'download'; filename: string }

const ISO_VALUES = ['Auto', '100', '125', '160', '200', '250', '320', '400', '500', '640', '800', '1000', '1250', '1600', '2000', '2500', '3200', '4000', '5000', '6400', '8000', '10000', '12800']
const SHUTTER_VALUES = ['1/8000', '1/4000', '1/2000', '1/1000', '1/500', '1/250', '1/200', '1/160', '1/125', '1/100', '1/80', '1/60', '1/50', '1/40', '1/30', '1/25', '1/15', '1/8', '1/4', '1/2', '1"']
const APERTURE_VALUES = ['f/4', 'f/4.5', 'f/5', 'f/5.6', 'f/6.3', 'f/7.1', 'f/8', 'f/9', 'f/10', 'f/11', 'f/13', 'f/14', 'f/16', 'f/18', 'f/20', 'f/22']
const KELVIN_VALUES = Array.from({ length: 75 }, (_, index) => String(2500 + index * 100))

function control(value: string, options: string[]): CameraControl {
    return { value, options, enabled: true }
}

/** The α7 V of the script's opening, in Slate's control ids and values: movie mode, Manual, 1/50, f/4, ISO 800, 5600 K. */
function startingControls(): Record<CameraControlName, CameraControl | null> {
    const controls = Object.fromEntries(CAMERA_CONTROL_NAMES.map(name => [name, null])) as Record<CameraControlName, CameraControl | null>
    return {
        ...controls,
        photoVideoMode: control('video', ['photo', 'video']),
        exposureMode: control('Manual', ['Program', 'Aperture priority', 'Shutter priority', 'Manual']),
        iso: control('800', ISO_VALUES),
        shutterSpeed: control('1/50', SHUTTER_VALUES),
        aperture: control('f/4', APERTURE_VALUES),
        whiteBalance: control('Color Temperature', ['Auto', 'Daylight', 'Shade', 'Cloudy', 'Tungsten', 'Fluorescent Warm White', 'Flash', 'Color Temperature', 'Custom 1']),
        colorTemperature: control('5600', KELVIN_VALUES),
        focusMode: control('AF-C', ['AF-S', 'AF-C', 'DMF', 'MF']),
        focusArea: control('Wide', ['Wide', 'Zone', 'Center', 'Spot S', 'Spot M', 'Spot L']),
        subjectDetection: control('On', ['On', 'Off']),
        detectionSubject: control('People', ['People', 'Animals', 'Birds', 'Insects', 'Cars and trains', 'Planes']),
        frameRate: control('25p', ['24p', '25p', '50p', '100p']),
        videoFormat: control('XAVC S 4K', ['XAVC S 4K', 'XAVC S HD', 'XAVC HS 4K', 'XAVC S-I 4K']),
    }
}

/** Slate's media ids are opaque; here they are fixed (`slot1-<n>`), so the answer key's perfect run can name them. */
const mediaId = (number: number) => `slot1-${number}`

function file(number: number, filename: string, sizeBytes: number, captureDate: string): FileEntry {
    return { id: mediaId(number), slot: 1, filename, sizeBytes, kind: filename.endsWith('MP4') ? 'clip' : 'photo', captureDate, previews: ['thumbnail'] }
}

function startingFiles(): FileEntry[] {
    return [file(1, 'C0007.MP4', 912_000_000, '2026-11-10T16:02:11'), file(2, 'C0008.MP4', 874_000_000, '2026-11-10T16:20:40')]
}

export interface CameraSnapshot {
    state: CameraState
    files: FileEntry[]
    focalLengthMillimetres: number
    photoNumber: number
    clipNumber: number
}

/** Getter and setter operations by the control they read or write (`getIso`/`setIso` → iso). */
function controlOf(operation: string): CameraControlName | undefined {
    const id = operation.replace(/^[gs]et(.)/, (_, letter: string) => letter.toLowerCase())
    return /^[gs]et/.test(operation) ? CAMERA_CONTROL_NAMES.find(name => name === id) : undefined
}

/** Slate's runtime reply (`OperationReply` in @darkgrade/slate/runtime), which Studio's camera tools read. */
interface OperationReply {
    result: unknown
    files: { role: string; name: string; mimeType: string; bytes: number; path?: string }[]
    images?: { mimeType: string; base64: string }[]
}

const reply = (result: unknown, images?: OperationReply['images']): OperationReply => ({ result, files: [], ...(images && { images }) })

/** Stands in for `cameraService` with the subset of its interface Studio's tools use. */
class SimulatedCamera {
    events: CameraEvent[] = []
    latestLiveViewFrame: Uint8Array | null = null
    private state!: CameraState
    private files: FileEntry[] = []
    private focalLengthMillimetres = 24
    private zoomDirection: 'wide' | 'tele' | null = null
    /** The answer key expects the photo to be DSC00042.JPG and the two takes C0009.MP4 and C0010.MP4. */
    private photoNumber = 42
    private clipNumber = 9

    constructor() {
        this.reset()
    }

    /** Back to the script's start state: movie mode, Manual, 1/50, f/4, ISO 800, 5600 K, live view and the camera's display overlay on, not recording. */
    reset(): void {
        this.events = []
        this.files = startingFiles()
        this.focalLengthMillimetres = 24
        this.photoNumber = 42
        this.clipNumber = 9
        this.state = {
            connected: true,
            phase: 'connected',
            vendor: 'Sony',
            model: 'α7 V',
            battery: { percent: 80, level: 'high', powerSource: 'battery', remainingMinutes: 105 },
            card: { freeBytes: null, remainingPhotos: 1840, remainingVideoSeconds: 5400 },
            lens: { name: 'FE PZ 16-35mm F4 G', focalLengthMillimetres: 24, zoom: { supported: true, reason: null } },
            clock: null,
            controls: startingControls(),
            osdOverlay: true,
            clickToFocus: true,
            liveView: true,
            recording: false,
            recordingState: 'idle',
            settings: { iso: '800', shutterSpeed: '1/50', aperture: 'f/4' },
            downloadDir: '/tmp/toolbench-downloads',
            platform: 'darwin',
        } as CameraState
    }

    /** Puts the camera into a given state (used to line every model up with the answer key). */
    restore(snapshot: CameraSnapshot): void {
        this.state = structuredClone(snapshot.state)
        this.files = structuredClone(snapshot.files)
        this.focalLengthMillimetres = snapshot.focalLengthMillimetres
        this.photoNumber = snapshot.photoNumber
        this.clipNumber = snapshot.clipNumber
    }

    snapshot(): CameraSnapshot {
        return { state: structuredClone(this.state), files: structuredClone(this.files), focalLengthMillimetres: this.focalLengthMillimetres, photoNumber: this.photoNumber, clipNumber: this.clipNumber }
    }

    useFrame(path: string): void {
        this.latestLiveViewFrame = new Uint8Array(readFileSync(path))
    }

    getState(): CameraState {
        return this.state
    }

    requireLiveFrame(hint = ''): Uint8Array {
        if (!this.state.liveView || !this.latestLiveViewFrame) throw new Error(`Turn live view on${hint}`)
        return this.latestLiveViewFrame
    }

    /** Studio reads the camera again after a change; here the state is always current. */
    scheduleSettingsRefresh(): void {}

    async setControl(name: CameraControlName, value: string): Promise<CameraState> {
        const current = this.state.controls?.[name]
        if (!current) throw new Error(`${CAMERA_CONTROL_LABELS[name]} is not available on this camera`)
        if (!current.options.includes(value)) throw new Error(`${CAMERA_CONTROL_LABELS[name]} has no value ${value}. Allowed: ${current.options.join(', ')}`)
        this.events.push({ kind: 'setting', setting: name, from: current.value, to: value })
        // A new state each change, as the real service publishes, so readers holding the old one see the old value.
        const controls = { ...this.state.controls, [name]: { ...current, value } } as CameraState['controls']
        const settings = name === 'iso' || name === 'shutterSpeed' || name === 'aperture' ? { ...this.state.settings, [name]: value } : this.state.settings
        this.state = { ...this.state, controls, settings }
        return this.state
    }

    async startLiveView(): Promise<CameraState> {
        this.events.push({ kind: 'liveView', on: true })
        this.state = { ...this.state, liveView: true }
        return this.state
    }

    async stopLiveView(): Promise<CameraState> {
        this.events.push({ kind: 'liveView', on: false })
        this.state = { ...this.state, liveView: false }
        return this.state
    }

    async setOsdOverlay(on: boolean): Promise<CameraState> {
        this.events.push({ kind: 'overlay', on })
        this.state = { ...this.state, osdOverlay: on }
        return this.state
    }

    /** One public Camera operation, as Slate's runtime runs it for Studio's camera tools. */
    async operation(name: string, input: Readonly<Record<string, unknown>>): Promise<OperationReply> {
        const setting = controlOf(name)
        if (setting && name.startsWith('get')) return reply(this.state.controls?.[setting]?.value ?? null)
        if (setting) return reply((await this.setControl(setting, String(input.value))).controls?.[setting]?.value ?? null)
        switch (name) {
            case 'setControl': {
                const id = CAMERA_CONTROL_NAMES.find(control => control === input.id)
                if (!id) throw new Error(`No setting ${String(input.id)}`)
                return reply((await this.setControl(id, String(input.value))).controls?.[id]?.value ?? null)
            }
            case 'getInfo':
                return reply({ manufacturer: 'Sony', model: 'ILCE-7M5', firmware: '1.00', lensMount: 'E', connection: 'usb' })
            case 'getCapabilities':
                return reply(this.capabilities())
            case 'getBattery':
                return reply({ percent: 80, level: 'high', minutesRemaining: 105, powerSource: 'battery', batteryPresent: true })
            case 'getCardStatus':
                return reply([{ slot: 1, state: 'ready', writable: true, photosRemaining: 1840, recordingSecondsRemaining: 5400 }])
            case 'autofocus':
                this.events.push({ kind: 'focus' })
                return reply('acquired')
            case 'setFocusPoint':
                this.events.push({ kind: 'focus', x: Number(input.x), y: Number(input.y) })
                return reply(null)
            case 'resetFocusPoint':
                return reply(null)
            case 'nudgeFocus':
                this.events.push({ kind: 'focus' })
                return reply(null)
            case 'startZoom':
                this.zoomDirection = input.direction === 'in' ? 'tele' : 'wide'
                return reply(null)
            case 'stopZoom':
                this.stopZooming()
                return reply(null)
            case 'zoomTo': {
                const target = Math.min(35, Math.max(16, Number(input.focalLengthMillimetres)))
                if (target !== this.focalLengthMillimetres) this.zoomBy(target > this.focalLengthMillimetres ? 'tele' : 'wide', target)
                return reply(this.focalLengthMillimetres)
            }
            case 'takePhoto':
                return reply(this.takePhoto())
            case 'getLiveViewFrame': {
                const frame = this.requireLiveFrame(' to see the picture')
                return reply({ mimeType: 'image/jpeg', bytes: frame.byteLength }, [{ mimeType: 'image/jpeg', base64: Buffer.from(frame).toString('base64') }])
            }
            case 'getRecordingState':
                return reply(this.state.recording ? 'recording' : 'idle')
            case 'startRecording':
                this.events.push({ kind: 'recording', on: true })
                this.state = { ...this.state, recording: true, recordingState: 'recording' }
                return reply(null)
            case 'stopRecording':
                return reply(this.stopRecording())
            case 'listMedia':
                // Newest first, as Slate lists them.
                return reply([...this.files].reverse().map(entry => ({ id: entry.id, name: entry.filename, kind: entry.kind, slot: entry.slot, sizeBytes: entry.sizeBytes, capturedAt: entry.captureDate, previews: entry.previews })))
            case 'getMediaPreview':
                return reply({ id: input.id, size: input.size ?? 'thumbnail' })
            case 'downloadMedia': {
                const entry = this.files.find(item => item.id === input.id)
                if (!entry) throw new Error(`No media with id ${String(input.id)} on the card`)
                this.events.push({ kind: 'download', filename: entry.filename })
                return { result: null, files: [{ role: 'media', name: entry.filename, mimeType: entry.kind === 'clip' ? 'video/mp4' : 'image/jpeg', bytes: entry.sizeBytes, path: `${this.state.downloadDir}/${entry.filename}` }] }
            }
            case 'setClock':
                return reply(null)
            default:
                throw new Error(`${name} is not something this camera can do`)
        }
    }

    private capabilities() {
        const controls = Object.fromEntries(
            Object.entries(this.state.controls ?? {}).flatMap(([id, state]) =>
                state ? [[id, { id, label: CAMERA_CONTROL_LABELS[id as CameraControlName], value: state.value ?? undefined, allowedValues: state.options, writable: true, enabled: state.enabled }]] : []
            )
        )
        return { observedAt: Date.now(), controls, advertisedOperations: null, lens: { name: this.state.lens?.name, focalLengthMillimetres: this.focalLengthMillimetres } }
    }

    private takePhoto() {
        if (this.state.recording) throw new Error('The camera is recording')
        this.events.push({ kind: 'photo' })
        const name = `DSC${String(this.photoNumber++).padStart(5, '0')}.JPG`
        const added = file(this.files.length + 1, name, 11_200_000, new Date().toISOString().slice(0, 19))
        this.files.push(added)
        return { destination: 'card', mediaId: added.id, name, sizeBytes: added.sizeBytes }
    }

    private stopRecording() {
        let clip: { mediaId: string; name: string; sizeBytes: number } | null = null
        if (this.state.recording) {
            const name = `C${String(this.clipNumber++).padStart(4, '0')}.MP4`
            const added = file(this.files.length + 1, name, 880_000_000, new Date().toISOString().slice(0, 19))
            this.files.push(added)
            clip = { mediaId: added.id, name, sizeBytes: added.sizeBytes }
        }
        this.events.push({ kind: 'recording', on: false })
        this.state = { ...this.state, recording: false, recordingState: 'idle' }
        if (!clip) throw new Error('The camera is not recording')
        return clip
    }

    private stopZooming(): void {
        if (!this.zoomDirection) return
        const step = this.zoomDirection === 'tele' ? 3 : -3
        this.zoomBy(this.zoomDirection, Math.min(35, Math.max(16, this.focalLengthMillimetres + step)))
        this.zoomDirection = null
    }

    private zoomBy(direction: 'wide' | 'tele', to: number): void {
        this.events.push({ kind: 'zoom', direction })
        this.focalLengthMillimetres = to
        this.state = { ...this.state, lens: { ...this.state.lens!, focalLengthMillimetres: to } }
    }
}

export const cameraService = new SimulatedCamera()
