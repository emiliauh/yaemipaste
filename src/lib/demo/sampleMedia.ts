// Purely synthetic demo media assets (zero real uploads or user data).
// Only imported when VITE_DEMO_MODE=1; tree-shaken out of production builds.

// 1x1 dark charcoal PNG fallback for environments without 2D canvas support.
const FALLBACK_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="

// Synthetic 320x180 H.264 MP4 (~2.4s, 15fps, muted, faststart) generated via ffmpeg.
export const DEMO_VIDEO_MP4_BASE64 =
  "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"

export function decodeBase64Bytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64)
  const buffer = new ArrayBuffer(binary.length)
  const bytes = new Uint8Array(buffer)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

export function createDemoVideoBlob(): Blob {
  return new Blob([decodeBase64Bytes(DEMO_VIDEO_MP4_BASE64)], { type: "video/mp4" })
}

function fallbackPngBlob(): Blob {
  return new Blob([decodeBase64Bytes(FALLBACK_PNG_BASE64)], { type: "image/png" })
}

async function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve) => {
    try {
      canvas.toBlob((blob) => {
        resolve(blob ?? fallbackPngBlob())
      }, "image/png")
    } catch {
      resolve(fallbackPngBlob())
    }
  })
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  ctx.beginPath()
  ctx.moveTo(x + r, y)
  ctx.arcTo(x + w, y, x + w, y + h, r)
  ctx.arcTo(x + w, y + h, x, y + h, r)
  ctx.arcTo(x, y + h, x, y, r)
  ctx.arcTo(x, y, x + w, y, r)
  ctx.closePath()
}

function drawGridBackground(ctx: CanvasRenderingContext2D, width: number, height: number) {
  ctx.fillStyle = "#171412"
  ctx.fillRect(0, 0, width, height)
  ctx.strokeStyle = "#26221e"
  ctx.lineWidth = 1
  for (let x = 0; x <= width; x += 32) {
    ctx.beginPath()
    ctx.moveTo(x + 0.5, 0)
    ctx.lineTo(x + 0.5, height)
    ctx.stroke()
  }
  for (let y = 0; y <= height; y += 32) {
    ctx.beginPath()
    ctx.moveTo(0, y + 0.5)
    ctx.lineTo(width, y + 0.5)
    ctx.stroke()
  }
}

export type DemoImageKind = "architecture" | "sharex" | "metrics" | "generic"

export async function createDemoImageBlob(kind: DemoImageKind, label = "Sample image"): Promise<Blob> {
  if (typeof document === "undefined") return fallbackPngBlob()
  const canvas = document.createElement("canvas")
  canvas.width = 800
  canvas.height = 500
  const ctx = canvas.getContext("2d")
  if (!ctx) return fallbackPngBlob()

  drawGridBackground(ctx, 800, 500)

  // Subtle top bar
  ctx.fillStyle = "#201c19"
  ctx.fillRect(0, 0, 800, 52)
  ctx.strokeStyle = "#2c2723"
  ctx.beginPath()
  ctx.moveTo(0, 52.5)
  ctx.lineTo(800, 52.5)
  ctx.stroke()

  ctx.fillStyle = "#f5b32e"
  ctx.beginPath()
  ctx.arc(28, 26, 6, 0, Math.PI * 2)
  ctx.fill()
  ctx.fillStyle = "#bab3aa"
  ctx.font = "600 14px Inter, system-ui, sans-serif"
  ctx.fillText("YAEMIPASTE DEMO", 46, 31)
  ctx.fillStyle = "#9b9389"
  ctx.font = "13px ui-monospace, monospace"
  ctx.textAlign = "right"
  ctx.fillText(label, 772, 31)
  ctx.textAlign = "left"

  if (kind === "architecture") {
    const boxes = [
      { x: 64, y: 170, w: 176, h: 120, title: "Browser Client", sub: "Vue 3 + AES-256-GCM" },
      { x: 312, y: 170, w: 176, h: 120, title: "Edge Nginx", sub: "Static SPA + CSP" },
      { x: 560, y: 122, w: 176, h: 86, title: "API Worker", sub: "NestJS + SQLite v1" },
      { x: 560, y: 244, w: 176, h: 86, title: "Object Disk", sub: "Blobs + Previews" },
    ]
    ctx.strokeStyle = "#6f675e"
    ctx.lineWidth = 2
    ctx.beginPath()
    ctx.moveTo(240, 230)
    ctx.lineTo(312, 230)
    ctx.moveTo(488, 210)
    ctx.lineTo(560, 165)
    ctx.moveTo(488, 250)
    ctx.lineTo(560, 287)
    ctx.stroke()

    for (const [idx, box] of boxes.entries()) {
      drawRoundedRect(ctx, box.x, box.y, box.w, box.h, 12)
      ctx.fillStyle = idx === 1 ? "#2a200e" : "#201c19"
      ctx.fill()
      ctx.strokeStyle = idx === 1 ? "#f5b32e" : "#433d37"
      ctx.lineWidth = 1.5
      ctx.stroke()

      ctx.fillStyle = "#f5f2ed"
      ctx.font = "600 16px Inter, system-ui, sans-serif"
      ctx.fillText(box.title, box.x + 18, box.y + 42)
      ctx.fillStyle = "#bab3aa"
      ctx.font = "13px ui-monospace, monospace"
      ctx.fillText(box.sub, box.x + 18, box.y + 70)
    }

    ctx.fillStyle = "#9b9389"
    ctx.font = "14px Inter, system-ui, sans-serif"
    ctx.fillText("Simulated topology diagram for presentation mode", 64, 424)
  } else if (kind === "sharex") {
    drawRoundedRect(ctx, 56, 92, 688, 356, 14)
    ctx.fillStyle = "#1d1916"
    ctx.fill()
    ctx.strokeStyle = "#433d37"
    ctx.lineWidth = 1.5
    ctx.stroke()

    ctx.fillStyle = "#f5f2ed"
    ctx.font = "600 18px Inter, system-ui, sans-serif"
    ctx.fillText("ShareX capture uploaded", 92, 142)
    ctx.fillStyle = "#bab3aa"
    ctx.font = "14px ui-monospace, monospace"
    ctx.fillText("POST /api/  ->  201 Created  (184 ms)", 92, 178)

    const lines = [
      "Client:   ShareX 16.x (synthetic capture)",
      "Format:   image/png  (800 x 500)",
      "Storage:  In-memory browser state only",
      "Link:     /file/<token>/preview",
    ]
    ctx.fillStyle = "#2b2622"
    drawRoundedRect(ctx, 92, 214, 616, 156, 10)
    ctx.fill()
    ctx.fillStyle = "#f5f2ed"
    ctx.font = "15px ui-monospace, monospace"
    lines.forEach((line, idx) => {
      ctx.fillText(line, 118, 256 + idx * 30)
    })

    ctx.fillStyle = "#f5b32e"
    ctx.font = "600 13px Inter, system-ui, sans-serif"
    ctx.fillText("DEMO CAPTURE", 92, 412)
  } else if (kind === "metrics") {
    const bars = [0.42, 0.58, 0.71, 0.64, 0.85, 0.91, 0.78, 0.95]
    ctx.fillStyle = "#f5f2ed"
    ctx.font = "600 20px Inter, system-ui, sans-serif"
    ctx.fillText("Release throughput (synthetic)", 64, 114)
    ctx.fillStyle = "#bab3aa"
    ctx.font = "13px Inter, system-ui, sans-serif"
    ctx.fillText("Normalized response latency and cache hit index across 8 windows", 64, 140)

    bars.forEach((ratio, idx) => {
      const bx = 64 + idx * 86
      const bh = Math.round(ratio * 220)
      const by = 408 - bh
      drawRoundedRect(ctx, bx, by, 58, bh, 8)
      ctx.fillStyle = idx === bars.length - 1 ? "#f5b32e" : "#2e2924"
      ctx.fill()
      ctx.strokeStyle = idx === bars.length - 1 ? "#fbca58" : "#433d37"
      ctx.lineWidth = 1
      ctx.stroke()

      ctx.fillStyle = "#9b9389"
      ctx.font = "12px ui-monospace, monospace"
      ctx.fillText(`W${idx + 1}`, bx + 19, 434)
    })
  } else {
    drawRoundedRect(ctx, 120, 120, 560, 260, 14)
    ctx.fillStyle = "#201c19"
    ctx.fill()
    ctx.strokeStyle = "#433d37"
    ctx.stroke()
    ctx.fillStyle = "#f5f2ed"
    ctx.font = "600 22px Inter, system-ui, sans-serif"
    ctx.fillText(label, 160, 240)
    ctx.fillStyle = "#bab3aa"
    ctx.font = "14px Inter, system-ui, sans-serif"
    ctx.fillText("Generated locally in browser memory", 160, 276)
  }

  return canvasToPngBlob(canvas)
}

function drawVideoFrame(
  ctx: CanvasRenderingContext2D,
  xOffset: number,
  width: number,
  height: number,
  progress: number,
  caption: string,
) {
  ctx.save()
  ctx.translate(xOffset, 0)
  drawGridBackground(ctx, width, height)

  ctx.fillStyle = "#bab3aa"
  ctx.font = "600 12px ui-monospace, monospace"
  ctx.fillText("DEPLOY WALKTHROUGH", 20, 32)

  ctx.fillStyle = "#f5f2ed"
  ctx.font = "600 20px Inter, system-ui, sans-serif"
  ctx.fillText(caption, 20, 68)

  drawRoundedRect(ctx, 20, 96, width - 40, 18, 9)
  ctx.fillStyle = "#2b2622"
  ctx.fill()

  const fillW = Math.max(18, Math.round((width - 40) * progress))
  drawRoundedRect(ctx, 20, 96, fillW, 18, 9)
  ctx.fillStyle = "#f5b32e"
  ctx.fill()

  ctx.fillStyle = "#9b9389"
  ctx.font = "12px ui-monospace, monospace"
  ctx.fillText(`${Math.round(progress * 100)}%`, 20, 146)
  ctx.textAlign = "right"
  ctx.fillText(`00:0${Math.min(2, Math.floor(progress * 2.4))}.${Math.floor((progress * 24) % 10)}`, width - 20, 146)
  ctx.textAlign = "left"
  ctx.restore()
}

export async function createDemoVideoThumbBlob(): Promise<Blob> {
  if (typeof document === "undefined") return fallbackPngBlob()
  const canvas = document.createElement("canvas")
  canvas.width = 320
  canvas.height = 180
  const ctx = canvas.getContext("2d")
  if (!ctx) return fallbackPngBlob()
  drawVideoFrame(ctx, 0, 320, 180, 0.35, "Building images")
  return canvasToPngBlob(canvas)
}

export const DEMO_STORYBOARD_FRAMES = [
  { progress: 0.15, caption: "Checking schema", timestamp: 0.35 },
  { progress: 0.35, caption: "Building images", timestamp: 0.8 },
  { progress: 0.58, caption: "Running checks", timestamp: 1.3 },
  { progress: 0.76, caption: "Swapping UI", timestamp: 1.75 },
  { progress: 0.92, caption: "Probing health", timestamp: 2.1 },
  { progress: 1.0, caption: "100% Live", timestamp: 2.35 },
] as const

export async function createDemoStoryboardSpriteBlob(): Promise<Blob> {
  if (typeof document === "undefined") return fallbackPngBlob()
  const frameWidth = 320
  const frameHeight = 180
  const canvas = document.createElement("canvas")
  canvas.width = frameWidth * DEMO_STORYBOARD_FRAMES.length
  canvas.height = frameHeight
  const ctx = canvas.getContext("2d")
  if (!ctx) return fallbackPngBlob()

  DEMO_STORYBOARD_FRAMES.forEach((frame, idx) => {
    drawVideoFrame(ctx, idx * frameWidth, frameWidth, frameHeight, frame.progress, frame.caption)
  })
  return canvasToPngBlob(canvas)
}

export function createDemoAvatarDataUrl(initials: string, accentHex: string): string {
  const safeInitials = initials.slice(0, 2).toUpperCase().replace(/[^A-Z0-9]/g, "") || "DM"
  const safeColor = /^#[0-9a-f]{6}$/i.test(accentHex) ? accentHex : "#f5b32e"
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">'
    + `<rect width="64" height="64" rx="14" fill="${safeColor}"/>`
    + `<text x="32" y="40" text-anchor="middle" font-family="Inter,system-ui,sans-serif" font-size="24" font-weight="700" fill="#19130a">${safeInitials}</text>`
    + "</svg>"
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
}
