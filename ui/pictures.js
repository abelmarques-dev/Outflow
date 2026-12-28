// Pictures for the assistant (pasted, dropped, picked, or taken with the phone's camera). Big ones are scaled down to 2400 px on
// their long side: still sharp enough for small print on a statement, and well within what the assistant takes per picture.
const MAX_SIDE = 2400
const MAX_BYTES = 6 * 1024 * 1024

const readAsDataUrl = (blob) =>
  new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result))
    r.onerror = () => reject(new Error('The picture could not be read.'))
    r.readAsDataURL(blob)
  })

const loadImage = (url) =>
  new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('That file is not a picture the app can read.'))
    img.src = url
  })

/** { type, data (base64), name, preview (data URL) }. HEIC and other photos the browser can show are turned into JPEG. */
export async function toPicture(file, name = 'picture') {
  if (!String(file.type).startsWith('image/')) throw new Error('Only pictures can be sent.')
  let url = await readAsDataUrl(file)
  let type = file.type
  const img = await loadImage(url)
  const side = Math.max(img.naturalWidth, img.naturalHeight)
  const known = /^image\/(png|jpeg|webp|gif)$/.test(type)
  if (!known || side > MAX_SIDE || file.size > MAX_BYTES) {
    const scale = Math.min(1, MAX_SIDE / side)
    const canvas = document.createElement('canvas')
    canvas.width = Math.round(img.naturalWidth * scale)
    canvas.height = Math.round(img.naturalHeight * scale)
    const g = canvas.getContext('2d')
    g.imageSmoothingQuality = 'high'
    g.drawImage(img, 0, 0, canvas.width, canvas.height)
    // Screenshots stay PNG (crisp text); photos, or anything still too big, become a good JPEG.
    url = type === 'image/png' ? canvas.toDataURL('image/png') : canvas.toDataURL('image/jpeg', 0.9)
    type = url.startsWith('data:image/png') ? 'image/png' : 'image/jpeg'
    if (url.length * 0.75 > MAX_BYTES) {
      url = canvas.toDataURL('image/jpeg', 0.88)
      type = 'image/jpeg'
    }
  }
  return { type, data: url.slice(url.indexOf(',') + 1), name, preview: url }
}

/** The files among pasted or dropped items (pictures and text files). */
export const filesIn = (items) => [...(items ?? [])].filter((i) => i.kind === 'file' && (i.type.startsWith('image/') || i.type.startsWith('text/') || i.type === '' || /csv|json|tab-separated/.test(i.type))).map((i) => i.getAsFile()).filter(Boolean)

/** CSV, TSV, TXT, JSON… (by type or name). */
export const isTextFile = (f) => !String(f.type).startsWith('image/') && (String(f.type).startsWith('text/') || /csv|json|tab-separated/.test(f.type) || /\.(csv|tsv|txt|json|md)$/i.test(f.name ?? ''))

const MAX_TEXT = 1_500_000

/** { name, text, lines }. UTF-8; a file saved by Excel in the Windows code page is read as that instead. */
export async function readTextFile(file) {
  if (!isTextFile(file)) throw new Error(`"${file.name}" isn't a picture or a text file (CSV, TSV, TXT).`)
  const bytes = new Uint8Array(await file.arrayBuffer())
  let text = new TextDecoder('utf-8').decode(bytes)
  if (text.includes('\uFFFD')) text = new TextDecoder('windows-1252').decode(bytes)
  text = text.replace(/^\uFEFF/, '')
  if (!text.trim()) throw new Error(`"${file.name}" is empty.`)
  if (text.length > MAX_TEXT) throw new Error(`"${file.name}" is too long (${Math.round(text.length / 1000)}k characters; at most ${MAX_TEXT / 1000}k). Split it into smaller files.`)
  return { name: file.name || 'file.txt', text, lines: text.split(/\r?\n/).filter((l) => l.trim()).length }
}
