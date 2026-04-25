# anti-ai-trace

反 AI 识别图片清洗工具。剥离图片中的 AI 生成水印、隐写签名和元数据，让 AI 生成的图片无法被检测工具识别。

## 清洗流水线

```
原始图片 → RGBA 解码 → 暗水印像素归零 → JPEG 92 有损中转 → PNG 重编码 → 剥离 ancillary chunks + 元数据 → 干净 PNG
```

每一步的作用：

| 步骤 | 消除目标 |
|------|---------|
| 暗水印归零 | alpha=0 但 RGB≠0 的隐写像素 |
| JPEG 92 中转 | LSB 水印、频域签名、C2PA 声明 |
| PNG 净化 | ancillary chunks（tEXt、iTXt、zTXt 等） |
| 元数据剥离 | EXIF、XMP、ICC、IPTC、Photoshop 元数据 |

## 环境要求

- [Bun](https://bun.sh/) >= 1.0
- macOS / Linux（sharp 原生依赖需匹配平台）

## 安装

```bash
bun install
```

如果 `sharp` 原生依赖加载失败（常见于 macOS arm64），清缓存重装：

```bash
rm -rf node_modules && bun install
```

仍然不行则手动补平台包：

```bash
bun add @img/sharp-darwin-arm64 @img/sharp-libvips-darwin-arm64
```

## 使用

### 单张图片

```bash
bun run scrub -- <输入路径> [输出路径]
```

- 省略输出路径时，自动生成 `<输入文件名>.scrubbed.png`

### 批量处理

```bash
# 把图片放进 inputs/ 目录，然后：
bun run scrub
```

清洗后的图片输出到 `outputs/`，文件名为时间戳格式。

### 完整选项

```
bun run scrub -- -h

选项:
  --inputs-dir <path>    批处理输入目录，默认 inputs/
  --outputs-dir <path>   批处理输出目录，默认 outputs/
  -h, --help             显示帮助
```

## 支持格式

PNG、JPEG、WebP、AVIF、HEIC/HEIF、TIFF、GIF（单帧）

所有格式统一输出为 PNG。

## 技术栈

Bun + TypeScript + [sharp](https://sharp.pixelplumbing.com/)
