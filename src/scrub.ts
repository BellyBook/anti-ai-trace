/**
 * [INPUT]: 依赖 sharp 的 raw 像素 / JPEG / PNG 管线，依赖 Bun 的 argv 与 Node 文件系统接口
 * [OUTPUT]: 对外提供图片清洗 CLI（processImage 函数），批量处理 inputs 目录中的图片；
 *           流水线为 RGBA raw → 暗水印像素归零 → JPEG 92 中转 → PNG 输出
 *           → 剥离全部 PNG ancillary chunks，清除 LSB / 频率域签名、
 *           EXIF / XMP / C2PA 声明等 AI 生图识别线索。
 * [POS]: src 模块的图片清洗入口，被 package.json 的 scrub 与 scrub:batch 命令调用
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { existsSync } from "node:fs"
import { mkdir, readdir, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import sharp, { type Metadata } from "sharp"

// ────────────────────────────────────────────────────────────────
// 类型定义
// ────────────────────────────────────────────────────────────────

type CliOptions = {
  inputPath: string | null
  inputDir: string
  outputDir: string
  outputPath: string | null
}

type ProcessImageResult = {
  channels: number
  height: number
  hiddenWatermarkPixels: number
  jpegRoundtripped: true
  metadataRemoved: true
  outputPath: string
  sourcePath: string
  width: number
}

// ────────────────────────────────────────────────────────────────
// 常量
// ────────────────────────────────────────────────────────────────

const PROJECT_ROOT = path.resolve(import.meta.dir, "..")
const DEFAULT_INPUT_DIR = path.join(PROJECT_ROOT, "inputs")
const DEFAULT_OUTPUT_DIR = path.join(PROJECT_ROOT, "outputs")
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const SUPPORTED_EXTENSIONS = new Set([
  ".avif",
  ".gif",
  ".heic",
  ".heif",
  ".jpeg",
  ".jpg",
  ".png",
  ".tif",
  ".tiff",
  ".webp",
])

// ────────────────────────────────────────────────────────────────
// CLI 解析
// ────────────────────────────────────────────────────────────────

function printUsage() {
  console.log(`anti-ai-trace — 反 AI 识别图片清洗工具

用法:
  bun run scrub                          批量处理 inputs/ 目录
  bun run scrub -- <input> [output]      处理单张图片

流水线:
  RGBA raw → 暗水印像素归零 → JPEG 92 中转 → PNG 输出
  → 剥离 PNG ancillary chunks + EXIF / XMP / C2PA 元数据

选项:
  --inputs-dir <path>    批处理输入目录，默认 inputs/
  --outputs-dir <path>   批处理输出目录，默认 outputs/
  -h, --help             显示帮助
`)
}

function parseArgs(argv: string[]): CliOptions {
  if (argv.includes("-h") || argv.includes("--help")) {
    printUsage()
    process.exit(0)
  }

  const positional: string[] = []
  let inputDir = DEFAULT_INPUT_DIR
  let outputDir = DEFAULT_OUTPUT_DIR

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]

    if (arg === "--inputs-dir" || arg === "--outputs-dir") {
      const next = argv[index + 1]

      if (!next) {
        throw new Error(`${arg} 需要一个路径参数`)
      }

      if (arg === "--inputs-dir") {
        inputDir = next
      } else {
        outputDir = next
      }

      index += 1
      continue
    }

    positional.push(arg)
  }

  if (positional.length === 0) {
    return {
      inputDir,
      inputPath: null,
      outputDir,
      outputPath: null,
    }
  }

  const inputPath = positional[0]
  const outputPath =
    positional[1] ??
    path.join(
      path.dirname(inputPath),
      `${path.basename(inputPath, path.extname(inputPath))}.scrubbed.png`,
    )

  return {
    inputDir,
    inputPath,
    outputDir,
    outputPath,
  }
}

// ────────────────────────────────────────────────────────────────
// 工具函数
// ────────────────────────────────────────────────────────────────

function assertSupported(metadata: Metadata) {
  if (metadata.format === "svg") {
    throw new Error("SVG 是矢量格式，不在当前脚本处理范围内")
  }

  if (metadata.pages && metadata.pages > 1) {
    throw new Error("当前脚本只处理单帧图片，多帧格式请先拆帧")
  }
}

async function ensureParentDir(filePath: string) {
  await mkdir(path.dirname(filePath), { recursive: true })
}

// ────────────────────────────────────────────────────────────────
// PNG 净化：剥离全部 ancillary chunks，只保留 critical chunks
// ────────────────────────────────────────────────────────────────

function stripPngAncillaryChunks(buffer: Buffer) {
  if (!buffer.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
    throw new Error("输出缓冲区不是合法 PNG")
  }

  const output: Buffer[] = [PNG_SIGNATURE]
  let offset = PNG_SIGNATURE.length

  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset)
    const chunkStart = offset + 4
    const typeStart = chunkStart
    const dataStart = typeStart + 4
    const crcStart = dataStart + length
    const nextOffset = crcStart + 4
    const type = buffer.subarray(typeStart, dataStart)
    const isCritical = (type[0] & 0x20) === 0

    if (isCritical) {
      output.push(buffer.subarray(offset, nextOffset))
    }

    offset = nextOffset

    if (type.toString("latin1") === "IEND") {
      break
    }
  }

  return Buffer.concat(output)
}

async function writeSanitizedPng(buffer: Buffer, outputPath: string) {
  await ensureParentDir(outputPath)
  await writeFile(outputPath, stripPngAncillaryChunks(buffer))
}

// ────────────────────────────────────────────────────────────────
// 暗水印修复：alpha=0 但 RGB≠0 的像素，把 RGB 也归零
// ────────────────────────────────────────────────────────────────

function eraseHiddenWatermark(data: Buffer, channels: number): number {
  const alphaIndex = channels - 1
  const colorChannelCount = channels - 1
  let changedPixels = 0

  for (let offset = 0; offset < data.length; offset += channels) {
    if (data[offset + alphaIndex] !== 0) {
      continue
    }

    let changed = false

    for (let channel = 0; channel < colorChannelCount; channel += 1) {
      if (data[offset + channel] === 0) {
        continue
      }

      data[offset + channel] = 0
      changed = true
    }

    if (changed) {
      changedPixels += 1
    }
  }

  return changedPixels
}

// ────────────────────────────────────────────────────────────────
// JPEG 92 中转：有损编码一次再解码，毁掉 LSB / 频率域水印 / 残留 C2PA
// ────────────────────────────────────────────────────────────────

const JPEG_ROUNDTRIP_QUALITY = 92

async function roundtripThroughJpeg(
  data: Buffer,
  width: number,
  height: number,
  channels: number,
): Promise<Buffer> {
  return await sharp(data, { raw: { channels, height, width } })
    .removeAlpha()
    .jpeg({ chromaSubsampling: "4:4:4", quality: JPEG_ROUNDTRIP_QUALITY })
    .toBuffer()
}

// ────────────────────────────────────────────────────────────────
// 核心处理流水线
// ────────────────────────────────────────────────────────────────

async function buildSanitizedPng(inputPath: string, _metadata: Metadata) {
  const { data, info } = await sharp(inputPath)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })

  const { channels, width, height } = info
  const hiddenWatermarkPixels = eraseHiddenWatermark(data, channels)

  // 进入 JPEG 之前必须先把暗水印归零——否则 JPEG 丢 alpha 会反向暴露它
  const jpegBuffer = await roundtripThroughJpeg(data, width, height, channels)
  const buffer = await sharp(jpegBuffer).png({ compressionLevel: 9 }).toBuffer()

  return {
    buffer,
    channels,
    height,
    hiddenWatermarkPixels,
    width,
  }
}

export async function processImage(inputPath: string, outputPath: string) {
  const resolvedInputPath = path.resolve(inputPath)
  const resolvedOutputPath = path.resolve(outputPath)

  if (!existsSync(resolvedInputPath)) {
    throw new Error(`输入文件不存在: ${resolvedInputPath}`)
  }

  const metadata = await sharp(resolvedInputPath).metadata()
  assertSupported(metadata)

  const result = await buildSanitizedPng(resolvedInputPath, metadata)
  await writeSanitizedPng(result.buffer, resolvedOutputPath)

  return {
    channels: result.channels,
    height: result.height,
    hiddenWatermarkPixels: result.hiddenWatermarkPixels,
    jpegRoundtripped: true as const,
    metadataRemoved: true as const,
    outputPath: resolvedOutputPath,
    sourcePath: resolvedInputPath,
    width: result.width,
  } satisfies ProcessImageResult
}

// ────────────────────────────────────────────────────────────────
// 批处理
// ────────────────────────────────────────────────────────────────

async function listInputImages(inputDir: string) {
  const entries = await readdir(inputDir, { withFileTypes: true })

  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(inputDir, entry.name))
    .filter((filePath) => SUPPORTED_EXTENSIONS.has(path.extname(filePath).toLowerCase()))
    .sort()
}

function formatTimestamp(date: Date) {
  const hours = String(date.getHours()).padStart(2, "0")
  const minutes = String(date.getMinutes()).padStart(2, "0")
  const seconds = String(date.getSeconds()).padStart(2, "0")

  return `${hours}${minutes}${seconds}`
}

function createOutputPath(outputDir: string, usedNames: Set<string>) {
  const base = formatTimestamp(new Date())
  let suffix = 0

  while (true) {
    const fileName = suffix === 0 ? `${base}.png` : `${base}-${String(suffix).padStart(2, "0")}.png`

    if (!usedNames.has(fileName) && !existsSync(path.join(outputDir, fileName))) {
      usedNames.add(fileName)
      return path.join(outputDir, fileName)
    }

    suffix += 1
  }
}

async function processInputDirectory(inputDir: string, outputDir: string) {
  const resolvedInputDir = path.resolve(inputDir)
  const resolvedOutputDir = path.resolve(outputDir)

  if (!existsSync(resolvedInputDir)) {
    throw new Error(`输入目录不存在: ${resolvedInputDir}`)
  }

  await mkdir(resolvedOutputDir, { recursive: true })

  const files = await listInputImages(resolvedInputDir)

  if (files.length === 0) {
    throw new Error(`输入目录里没有可处理图片: ${resolvedInputDir}`)
  }

  const usedNames = new Set<string>()
  const results: ProcessImageResult[] = []

  for (const filePath of files) {
    const outputPath = createOutputPath(resolvedOutputDir, usedNames)
    const result = await processImage(filePath, outputPath)
    results.push(result)
  }

  return results
}

// ────────────────────────────────────────────────────────────────
// 入口
// ────────────────────────────────────────────────────────────────

async function main() {
  const options = parseArgs(process.argv.slice(2))

  if (!options.inputPath) {
    const results = await processInputDirectory(options.inputDir, options.outputDir)

    console.log("批处理结果:")
    console.log(JSON.stringify(results, null, 2))
    console.log(
      "说明: 已完成 暗水印归零 → JPEG 92 中转 → PNG 输出 + 全量 metadata 剥离。",
    )
    return
  }

  const inputPath = path.resolve(options.inputPath)
  const outputPath = path.resolve(options.outputPath ?? path.join(os.tmpdir(), `${Date.now()}.png`))

  const result = await processImage(inputPath, outputPath)

  console.log("清洗完成:")
  console.log(`  源文件: ${result.sourcePath}`)
  console.log(`  输出: ${result.outputPath}`)
  console.log(`  尺寸: ${result.width}×${result.height}`)
  console.log(`  暗水印像素归零: ${result.hiddenWatermarkPixels}`)
  console.log("  流水线: 暗水印归零 → JPEG 92 中转 → PNG 输出 + 全量 metadata 剥离")
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`失败: ${message}`)
    process.exit(1)
  })
}
