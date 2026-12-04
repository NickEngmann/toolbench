/**
 * Every text model Toolbench runs, with the exact Hugging Face files, and where engines and models are
 * cached. Where the model's creator (or ggml-org, llama.cpp's own org) publishes a GGUF it is used;
 * otherwise the best-maintained build, at the creator's recommended 4-bit (or the MXFP4/QAT/1–2-bit
 * build that *is* the creator's release).
 */
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Engines and models live outside the repo (hundreds of GB). */
export const CACHE_DIRECTORY = process.env.BENCH_CACHE ?? join(homedir(), '.cache', 'darkgrade-bench', 'toolbench')
export const LLAMA_CPP_RELEASE = 'b12283'
export const LLAMA_SERVER_BINARY = join(CACHE_DIRECTORY, 'llama.cpp', 'llama-server')
/**
 * Approved exceptions: a model the pinned release cannot load runs on the first build that can (its GGUF publisher's fork, or a newer release).
 * Inkling 2 Mini needs looped layers and per-expert NVFP4 scales, which are only in Unsloth's fork
 * (https://github.com/unslothai/llama.cpp/releases/tag/b12588-mix-c0c3de8, as https://unsloth.ai/docs/models/inkling-2-mini
 * says; upstream: ggml-org/llama.cpp#32695). It lives beside the pinned release, in `llama.cpp-unsloth`. Drop the
 * exception when the pinned release loads the model.
 */
export const OTHER_ENGINES: Record<string, { release: string; binary: string }> = {
    'inkling-2-mini': { release: 'b12588-mix-c0c3de8 (Unsloth fork)', binary: join(CACHE_DIRECTORY, 'llama.cpp-unsloth', 'llama-server') },
    // Qwen4's tokenizer ('qwen4' pre-tokenizer) arrived in ggml-org/llama.cpp#33626, first released in b12973 (2026-12-03);
    // the pinned release and Unsloth's fork refuse it. Lives in `llama.cpp-b12973`.
    'qwen4-35b-a3b': { release: 'b12973', binary: join(CACHE_DIRECTORY, 'llama.cpp-b12973', 'llama-server') },
}
/**
 * MLX builds run on oMLX (https://github.com/jundot/omlx), an OpenAI-compatible server on Apple's MLX, installed in its
 * own Python environment beside llama.cpp, in `omlx` (see README, Run it). Approved exception (see AGENTS.md): llama.cpp
 * is several times slower than MLX on some architectures on this Mac, Inkling 2 Mini's looped layers above all.
 */
export const OMLX_RELEASE = '0.8.5'
export const OMLX_BINARY = join(CACHE_DIRECTORY, 'omlx', 'bin', 'omlx')
export type Engine = 'llama.cpp' | 'oMLX'
/** The server a model runs on, and what that build is called. */
export const engineFor = (model: TextModel): { engine: Engine; release: string; binary: string } =>
    model.engine === 'oMLX' ? { engine: 'oMLX', release: OMLX_RELEASE, binary: OMLX_BINARY } : { engine: 'llama.cpp', ...(OTHER_ENGINES[model.id] ?? { release: LLAMA_CPP_RELEASE, binary: LLAMA_SERVER_BINARY }) }
/** Every downloaded model lives on the models drive, by kind (MODELS, default /Volumes/models): GGUF files in text/gguf, MLX builds in text/mlx. */
export const MODELS_DIRECTORY = process.env.MODELS ?? '/Volumes/models'
export const LLAMA_MODELS = join(MODELS_DIRECTORY, 'text', 'gguf')
export const MLX_MODELS = join(MODELS_DIRECTORY, 'text', 'mlx')
/** Where a model's weights are: its GGUF file (the first part of a split one), or an MLX build's whole folder. */
export const modelPath = (model: TextModel): string =>
    model.engine === 'oMLX' ? join(MLX_MODELS, model.repository.replace('/', '__')) : join(LLAMA_MODELS, model.repository.replace('/', '__'), model.file)
/**
 * Thinking off, where the engine's switch doesn't reach the model's chat template. Inkling 2's template reads only
 * `reasoning_effort` (default 0.9, high) and ignores `enable_thinking`, so `--reasoning off` left it thinking before every
 * action; "none" is its lowest effort (0.0), which its card says still lets it think a little.
 */
export const THINKING_OFF: Record<string, Record<string, unknown>> = {
    'inkling-2-mini': { reasoning_effort: 'none' },
    'inkling-2-mini-mlx': { reasoning_effort: 'none' },
}

/** Small dense models (around 4B) and mixture-of-experts models (about 1–4B active per word) are the two classes compared. */
export type ModelClass = 'small' | 'mixture of experts' | 'cloud'

export interface TextModel {
    id: string
    modelClass: ModelClass
    name: string
    maker: string
    licence: string
    repository: string
    /** The GGUF file; empty for an MLX build, which is the repository's whole folder. */
    file: string
    /** Set for an MLX build, which runs on oMLX; GGUF files run on llama.cpp. */
    engine?: 'oMLX'
    /** A cloud model, called through Outpost's model gateway: no file, no engine, no GPU. */
    cloud?: CloudSettings
}

/** How a cloud model is called: Outpost's provider, the vendor's id, its API's shape and its lowest effort. */
export interface CloudSettings {
    provider: 'bedrock' | 'agent-platform'
    model: string
    api: 'anthropic' | 'openai' | 'gemini'
    effort: string
}

const text = (id: string, name: string, repository: string, file: string): TextModel => {
    const base = id.replace(/-mlx$/, '') // an MLX build is classed and credited like the model's GGUF
    return { id, modelClass: MIXTURE_OF_EXPERTS.has(base) ? 'mixture of experts' : 'small', name, maker: MAKERS[base.split('-')[0]] ?? repository.split('/')[0], licence: LICENCES[base] ?? 'Apache-2.0', repository, file }
}
/** An MLX build of a model (id `<model>-mlx`): the repository's whole folder, on oMLX. */
const mlx = (id: string, name: string, repository: string): TextModel => ({ ...text(id, name, repository, ''), engine: 'oMLX' })

const MIXTURE_OF_EXPERTS = new Set(['ornith-1.5-35b-a3b', 'qwen3.5-35b-a3b', 'qwen3.6-35b-a3b', 'qwen4-35b-a3b', 'gpt-oss-20b', 'glm-4.7-flash', 'gemma-4-26b-a4b', 'nemotron-3.5-lightning', 'lfm2.5-8b-a1b', 'lfm2-24b-a2b', 'inkling-2-mini'])

const MAKERS: Record<string, string> = {
    'qwen3.5': 'Qwen', 'qwen3.6': 'Qwen', qwen4: 'Qwen', 'qwen3.8': 'Qwen', qwen3: 'Qwen', 'ornith': 'Ornith', saluki: 'Conway Research', underdog: 'Conway Research', bonsai: 'Prism ML', ternary: 'Prism ML',
    gpt: 'OpenAI', glm: 'Z.ai', gemma: 'Google', nemotron: 'NVIDIA', granite: 'IBM', 'lfm2.5': 'Liquid AI', lfm2: 'Liquid AI', ministral: 'Mistral', mistral: 'Mistral', xlam: 'Salesforce',
    minicpm5: 'OpenBMB', k2: 'MBZUAI IFM', lfm3: 'Liquid AI', g9v3: 'ai9stars', jan: 'Jan', smollm3: 'Hugging Face', phi: 'Microsoft', functiongemma: 'Google', spark: 'XHToken', raon: 'KRAFTON',
    inkling: 'Thinking Machines Lab',
}
const LICENCES: Record<string, string> = {
    'ornith-1.5-9b': 'Unstated', 'glm-4.7-flash': 'MIT', 'nemotron-3.5-lightning': 'OpenMDW', 'lfm2.5-8b-a1b': 'LFM Open', 'lfm2-24b-a2b': 'LFM Open', 'xlam-2-8b': 'CC-BY-NC-4.0', 'underdog-poodle-4b': 'CC-BY-NC-4.0',
    'lfm3-1.7b': 'LFM Open', 'nemotron-3-nano-4b': 'NVIDIA Open Model', 'xlam-2-3b': 'CC-BY-NC-4.0', 'phi-4-mini': 'MIT', 'functiongemma-270m': 'Gemma', 'nemotron-3.5-bolt-e4b': 'NVIDIA Open Model', 'ornith-1.5-35b-a3b': 'Unstated', 'nemotron-labs-dory-4b': 'OpenMDW',
}

/** Models tried and dropped, with why; shown on the site. */
export const DROPPED_MODELS: { name: string; why: string }[] = [
    { name: 'Granite 4.2 3B (IBM)', why: 'Tried and dropped: it failed almost every request, running past the 10 s limit on 25 of 29 turns.' },
    { name: 'Granite 4.2 8B (IBM)', why: 'Dropped with the 3B; not tested.' },
    { name: 'Qwen3.6 27B (Qwen)', why: 'Dropped: a dense model this size is too slow for instant tool calls on a laptop. It ran out of the 10 s limit on many turns, so its result measured speed more than ability.' },
    { name: 'Qwen3.8 27B (Qwen)', why: 'Dropped: a dense model this size is too slow for instant tool calls on a laptop. It ran out of the 10 s limit on many turns, so its result measured speed more than ability.' },
    { name: 'Underdog Saluki 27B (Conway Research)', why: 'Dropped: a dense model this size is too slow for instant tool calls on a laptop. It ran out of the 10 s limit on many turns, so its result measured speed more than ability.' },
    { name: 'Bonsai 27B (Prism ML)', why: 'Dropped: a dense model this size is too slow for instant tool calls on a laptop. It ran out of the 10 s limit on many turns, so its result measured speed more than ability.' },
    { name: 'Ternary Bonsai 2 27B (Prism ML)', why: 'Dropped: a dense model this size is too slow for instant tool calls on a laptop. It ran out of the 10 s limit on many turns, so its result measured speed more than ability.' },
    { name: 'Gemma 4 12B (Google)', why: 'Dropped: a dense model this size is too slow for instant tool calls on a laptop. It ran out of the 10 s limit on many turns, so its result measured speed more than ability.' },
    { name: 'Ministral 3 14B (Mistral)', why: 'Dropped: a dense model this size is too slow for instant tool calls on a laptop. It ran out of the 10 s limit on many turns, so its result measured speed more than ability.' },
    { name: 'Mistral Small 3.2 24B (Mistral)', why: 'Dropped: a dense model this size is too slow for instant tool calls on a laptop. It ran out of the 10 s limit on many turns, so its result measured speed more than ability.' },
    { name: 'DaisyRose 27B (RadixArk)', why: 'Dropped: a dense model this size is too slow for instant tool calls on a laptop. Measured here at Q4_K_M on 2026-11-20: 21.7 to 23.1 tokens a second, against about 68 for Ornith 1.5 9B on the same Mac.' },
]

export const TEXT_MODELS: TextModel[] = [
    text('qwen3.5-4b', 'Qwen3.5 4B (Q4_K_M)', 'unsloth/Qwen3.5-4B-GGUF', 'Qwen3.5-4B-Q4_K_M.gguf'),
    text('qwen3.5-9b', 'Qwen3.5 9B (Q4_K_M)', 'unsloth/Qwen3.5-9B-GGUF', 'Qwen3.5-9B-Q4_K_M.gguf'),
    text('qwen3.5-35b-a3b', 'Qwen3.5 35B-A3B (UD-Q3_K_XL)', 'unsloth/Qwen3.5-35B-A3B-GGUF', 'Qwen3.5-35B-A3B-UD-Q3_K_XL.gguf'),
    text('qwen3.6-35b-a3b', 'Qwen3.6 35B-A3B (UD-Q3_K_XL)', 'unsloth/Qwen3.6-35B-A3B-GGUF', 'Qwen3.6-35B-A3B-UD-Q3_K_XL.gguf'),
    text('qwen4-35b-a3b', 'Qwen4 35B-A3B (UD-Q3_K_XL)', 'unsloth/Qwen4-35B-A3B-GGUF', 'Qwen4-35B-A3B-UD-Q3_K_XL-00001-of-00002.gguf'),
    text('qwen3-4b-2507', 'Qwen3 4B Instruct 2507 (Q4_K_M)', 'unsloth/Qwen3-4B-Instruct-2507-GGUF', 'Qwen3-4B-Instruct-2507-Q4_K_M.gguf'),
    text('ornith-1.5-9b', 'Ornith 1.5 9B (Q4_K_M)', 'ornith-ai/Ornith-1.5-9B-GGUF', 'Ornith-1.5-9B-Q4_K_M.gguf'),
    text('underdog-poodle-4b', 'Underdog Poodle 4B (Q4_K_M)', 'mradermacher/Underdog-Poodle-4B-GGUF', 'Underdog-Poodle-4B.Q4_K_M.gguf'),
    text('gpt-oss-20b', 'gpt-oss 20B (MXFP4)', 'ggml-org/gpt-oss-20b-GGUF', 'gpt-oss-20b-MXFP4.gguf'),
    text('glm-4.7-flash', 'GLM-4.7-Flash 30B-A3B (Q4_K_M)', 'unsloth/GLM-4.7-Flash-GGUF', 'GLM-4.7-Flash-Q4_K_M.gguf'),
    text('gemma-4-26b-a4b', 'Gemma 4 26B-A4B (Q4_0)', 'ggml-org/gemma-4-26B-A4B-it-GGUF', 'gemma-4-26B-A4B-it-Q4_0.gguf'),
    text('gemma-4-e4b', 'Gemma 4 E4B (Q4_0)', 'ggml-org/gemma-4-E4B-it-GGUF', 'gemma-4-E4B-it-Q4_0.gguf'),
    text('nemotron-3.5-lightning', 'Nemotron 3.5 Lightning 30B-A3B (UD-IQ2_M)', 'unsloth/NVIDIA-Nemotron-3.5-Lightning-30B-A3B-GGUF', 'NVIDIA-Nemotron-3.5-Lightning-30B-A3B-UD-IQ2_M.gguf'),
    text('lfm2.5-8b-a1b', 'LFM2.5 8B-A1B (Q4_K_M)', 'LiquidAI/LFM2.5-8B-A1B-GGUF', 'LFM2.5-8B-A1B-Q4_K_M.gguf'),
    text('lfm2-24b-a2b', 'LFM2 24B-A2B (Q4_K_M)', 'LiquidAI/LFM2-24B-A2B-GGUF', 'LFM2-24B-A2B-Q4_K_M.gguf'),
    text('xlam-2-8b', 'xLAM-2 8B fc-r (Q4_K_M)', 'Salesforce/Llama-xLAM-2-8b-fc-r-gguf', 'Llama-xLAM-2-8B-fc-r-Q4_K_M.gguf'),
    text('minicpm5-2b', 'MiniCPM5 2B (Q4_K_M)', 'openbmb/MiniCPM5-2B-GGUF', 'MiniCPM5-2B-Q4_K_M.gguf'),
    text('k2-horizon-3.7b', 'K2 Horizon 3.7B (Q4_K_M)', 'IFM/K2-Horizon-3.7B-GGUF', 'K2-Horizon-4B-Q4_K_M.gguf'),
    text('lfm3-1.7b', 'LFM3 1.7B (Q4_K_M)', 'LiquidAI/LFM3-1.7B-GGUF', 'LFM3-1.7B-Q4_K_M.gguf'),
    text('nemotron-3-nano-4b', 'Nemotron 3 Nano 4B (Q4_K_M)', 'nvidia/NVIDIA-Nemotron-3-Nano-4B-GGUF', 'NVIDIA-Nemotron3-Nano-4B-Q4_K_M.gguf'),
    text('g9v3-3b', 'G9v3 3B (Q4_K_M)', 'bartowski/ai9stars_G9v3-3B-GGUF', 'ai9stars_G9v3-3B-Q4_K_M.gguf'),
    text('qwen3.5-2b', 'Qwen3.5 2B (Q4_K_M)', 'unsloth/Qwen3.5-2B-GGUF', 'Qwen3.5-2B-Q4_K_M.gguf'),
    text('jan-v3.5-4b', 'Jan v3.5 4B (Q4_K_M)', 'janhq/Jan-v3.5-4B-gguf', 'Jan-v3.5-4B-Q4_K_M.gguf'),
    text('xlam-2-3b', 'xLAM-2 3B fc-r (Q4_K_M)', 'Salesforce/xLAM-2-3b-fc-r-gguf', 'xLAM-2-3B-fc-r-Q4_K_M.gguf'),
    text('smollm3-3b', 'SmolLM3 3B (Q4_K_M)', 'ggml-org/SmolLM3-3B-GGUF', 'SmolLM3-Q4_K_M.gguf'),
    text('phi-4-mini', 'Phi-4-mini 3.8B (Q4_K_M)', 'unsloth/Phi-4-mini-instruct-GGUF', 'Phi-4-mini-instruct-Q4_K_M.gguf'),
    text('gemma-4-e2b', 'Gemma 4 E2B (Q4_K_M)', 'unsloth/gemma-4-E2B-it-GGUF', 'gemma-4-E2B-it-Q4_K_M.gguf'),
    text('ministral-3-3b', 'Ministral 3 3B (Q4_K_M)', 'mistralai/Ministral-3-3B-Instruct-2512-GGUF', 'Ministral-3-3B-Instruct-2512-Q4_K_M.gguf'),
    text('functiongemma-270m', 'FunctionGemma 270M (Q4_K_M)', 'unsloth/functiongemma-270m-it-GGUF', 'functiongemma-270m-it-Q4_K_M.gguf'),
    text('qwen3.5-0.8b', 'Qwen3.5 0.8B (Q4_K_M)', 'unsloth/Qwen3.5-0.8B-GGUF', 'Qwen3.5-0.8B-Q4_K_M.gguf'),
    text('nemotron-3.5-bolt-e4b', 'Nemotron 3.5 Bolt E4B (UD-Q4_K_XL)', 'unsloth/NVIDIA-Nemotron-3.5-Bolt-E4B-GGUF', 'NVIDIA-Nemotron-3.5-Bolt-E4B-UD-Q4_K_XL.gguf'),
    text('minicpm5-1b', 'MiniCPM5 1B (Q4_K_M)', 'openbmb/MiniCPM5-1B-GGUF', 'MiniCPM5-1B-Q4_K_M.gguf'),
    text('minicpm5-2b-q8', 'MiniCPM5 2B (Q8_0)', 'openbmb/MiniCPM5-2B-GGUF', 'MiniCPM5-2B-Q8_0.gguf'),
    text('gemma-4-e2b-q8', 'Gemma 4 E2B (Q8_0)', 'unsloth/gemma-4-E2B-it-GGUF', 'gemma-4-E2B-it-Q8_0.gguf'),
    text('qwen3.5-0.8b-q8', 'Qwen3.5 0.8B (Q8_0)', 'unsloth/Qwen3.5-0.8B-GGUF', 'Qwen3.5-0.8B-Q8_0.gguf'),
    text('ornith-1.5-35b-a3b', 'Ornith 1.5 35B-A3B (Q4_K_M)', 'ornith-ai/Ornith-1.5-35B-A3B-GGUF', 'Ornith-1.5-35B-Q4_K_M.gguf'),
    text('spark-x2.6-4b', 'Spark-X2.6 4B (Q4_K_M)', 'XHToken/Spark-X2.6-4B-GGUF', 'Spark-X2.6-4B-Q4_K_M.gguf'),
    text('spark-x2.6-1.7b', 'Spark-X2.6 1.7B (Q4_K_M)', 'XHToken/Spark-X2.6-1.7B-GGUF', 'Spark-X2.6-1.7B-Q4_K_M.gguf'),
    text('raon-1-nano', 'Raon-1 nano 3B (Q4_K_M)', 'KRAFTON/Raon-1-nano-gguf', 'raon-1-nano-Q4_K_M.gguf'),
    text('nemotron-labs-dory-4b', 'Nemotron Labs Dory 1.0 4B (Q5_K_M)', 'nvidia/NVIDIA-Nemotron-Labs-Dory1.0-4B-GGUF', 'NVIDIA-Nemotron-Labs-Dory1.0-4B-Q5_K_M.gguf'),
    // Added 2026-11-20 (Kevin). Inkling 2 Mini is a looped mixture-of-experts model (26.4B, 3.4B active); it runs on
    // Unsloth's llama.cpp build (OTHER_ENGINES above) until a llama.cpp release loads it.
    text('inkling-2-mini', 'Inkling 2 Mini 26B-A3B (UD-Q4_K_M)', 'unsloth/Inkling-2-Mini-GGUF', 'Inkling-2-Mini-UD-Q4_K_M.gguf'),
    // The same model on MLX (2026-12-04): llama.cpp runs its looped layers as about 5,700-7,200 small GPU kernels a word
    // (Qwen3.6 35B-A3B: 1,600), so on this Mac it writes 34 words a second at 20k words of context against 89 on oMLX and
    // reads a turn at about 600 against 4,300. oQ4e keeps the release's NVFP4 experts and 8-bit attention, like UD-Q4_K_M;
    // its bundled MTP drafter is never loaded (no speculative decoding).
    mlx('inkling-2-mini-mlx', 'Inkling 2 Mini 26B-A3B (MLX oQ4e)', 'mlx-community/Inkling-2-Mini-oQ4e-mtp'),
    // Added 2026-12-04 from a screen of every local model here on oMLX (one pass each, three for the small ones kept, two
    // for the close calls): those faster on oMLX that call tools as often and are no less accurate. Qwen4 is slower to
    // write on oMLX but reads each turn 2.6x faster, which is most of the wait. The others stay GGUF only: no faster on oMLX
    // (Qwen3.6 35B-A3B and gpt-oss 20B over two passes, Gemma 4 26B-A4B), less accurate or calling fewer tools there
    // (Phi-4-mini, Gemma 4 E2B, Ministral 3, GLM-4.7-Flash, LFM2 24B-A2B, Nemotron 3.5 Lightning, Qwen3.5 0.8B/9B, Qwen3 4B,
    // Spark-X2.6 1.7B, G9v3 3B, Jan v3.5 4B), faster only because llama.cpp's own long generations hit the limit
    // (FunctionGemma, MiniCPM5 1B, SmolLM3), calling no tools on either engine (xLAM-2 3B/8B), refusing thinking off (K2
    // Horizon), needing the model's own code to load (Raon-1 nano) or not supported (Nemotron Labs Dory). Underdog Poodle 4B
    // was faster and as accurate on a 4-bit build converted from its weights, but no MLX build of it is published.
    mlx('qwen3.5-35b-a3b-mlx', 'Qwen3.5 35B-A3B (MLX 4-bit)', 'mlx-community/Qwen3.5-35B-A3B-4bit'),
    mlx('gemma-4-e4b-mlx', 'Gemma 4 E4B (MLX 4-bit)', 'mlx-community/gemma-4-e4b-it-4bit'),
    mlx('nemotron-3.5-bolt-e4b-mlx', 'Nemotron 3.5 Bolt E4B (MLX OptiQ 4-bit)', 'mlx-community/NVIDIA-Nemotron-3.5-Bolt-E4B-OptiQ-4bit'),
    mlx('minicpm5-2b-q8-mlx', 'MiniCPM5 2B (MLX 8-bit)', 'mlx-community/MiniCPM5-2B-8bit'),
    mlx('qwen4-35b-a3b-mlx', 'Qwen4 35B-A3B (MLX 4-bit)', 'mlx-community/Qwen4-35B-A3B-4bit'),
]

/**
 * The 12 cloud models Outpost offers (each vendor's four tiers), for comparison with the local ones. Each runs at
 * its vendor's lowest effort, the nearest a cloud model comes to the local models' thinking off, and its name says
 * so. Never run by default: only when a run asks for them (`cloud: true`, or by id).
 */
/** A cloud model's name with the effort it ran at: "Claude Opus 5.5 (Low Effort)", "GPT-6 Luna (No Effort)". */
export const withEffort = (name: string, effort: string): string => `${name.replace(/ \([A-Za-z]+ Effort\)$/, '')} (${effort === 'none' ? 'No' : `${effort[0].toUpperCase()}${effort.slice(1)}`} Effort)`
const cloud = (id: string, name: string, maker: string, effort: string, settings: Omit<CloudSettings, 'effort'>): TextModel =>
    ({ id, modelClass: 'cloud', name: withEffort(name, effort), maker, licence: 'Proprietary', repository: '', file: '', cloud: { ...settings, effort } })
const claude = (id: string, name: string, model: string) => cloud(id, `Claude ${name}`, 'Anthropic', 'low', { provider: 'bedrock', model, api: 'anthropic' })
// The lowest any vendor has; bench/cloud.ts steps up to what each model accepts and the row is named for it.
const openai = (id: string, name: string, model: string) => cloud(id, name, 'OpenAI', 'none', { provider: 'bedrock', model, api: 'openai' })
const gemini = (id: string, name: string, model: string, effort = 'low') => cloud(id, name, 'Google', effort, { provider: 'agent-platform', model, api: 'gemini' })
export const CLOUD_MODELS: TextModel[] = [
    claude('claude-haiku-5.5', 'Haiku 5.5', 'us.anthropic.claude-haiku-5-5'),
    claude('claude-sonnet-5.5', 'Sonnet 5.5', 'us.anthropic.claude-sonnet-5-5'),
    claude('claude-opus-5.5', 'Opus 5.5', 'us.anthropic.claude-opus-5-5'),
    claude('claude-fable-5.2', 'Fable 5.2', 'us.anthropic.claude-fable-5-2'),
    openai('gpt-6-luna', 'GPT-6 Luna', 'openai.gpt-6-luna'),
    openai('gpt-6.1-terra', 'GPT-6.1 Terra', 'openai.gpt-6.1-terra'),
    openai('gpt-6.2-sol', 'GPT-6.2 Sol', 'openai.gpt-6.2-sol'),
    openai('gpt-6.2-astra', 'GPT-6.2 Astra', 'openai.gpt-6.2-astra'),
    gemini('gemini-3.5-flash-lite', 'Gemini 3.5 Flash-Lite', 'gemini-3.5-flash-lite', 'minimal'),
    gemini('gemini-4-hydrogen', 'Gemini 4 Hydrogen', 'gemini-4-hydrogen'),
    gemini('gemini-4-argon', 'Gemini 4 Argon', 'gemini-4-argon'),
    gemini('gemini-4-carbon', 'Gemini 4 Carbon', 'gemini-4-carbon'),
]
/** Every model a run can name: the local ones, then the cloud ones. */
export const ALL_MODELS: TextModel[] = [...TEXT_MODELS, ...CLOUD_MODELS]
