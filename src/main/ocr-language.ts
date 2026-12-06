import type { OcrLine } from '../shared/types'

type Convert = (text: string) => string
let simplified: Convert | undefined
let traditional: Convert | undefined
let eldDetector: { detect: (text: string) => { language: string; isReliable: () => boolean } } | undefined

async function getEld() {
  if (eldDetector) return eldDetector
  const { eld } = await import('eld/small')
  eldDetector = eld
  return eld
}

async function chineseNormalizer(target: string) {
  if (target === 'zh-Hans' && simplified) return simplified
  if (target === 'zh-Hant' && traditional) return traditional
  if (target !== 'zh-Hans' && target !== 'zh-Hant') return null
  const { Converter } = await import('opencc-js')
  return target === 'zh-Hans'
    ? (simplified ??= Converter({ from: 't', to: 'cn' }))
    : (traditional ??= Converter({ from: 'cn', to: 't' }))
}

const scripts: Record<string, RegExp> = {
  ja: /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー]+$/u,
  ko: /^\p{Script=Hangul}+$/u,
  ru: /^\p{Script=Cyrillic}+$/u,
  th: /^\p{Script=Thai}+$/u,
  ar: /^\p{Script=Arabic}+$/u
}

// Technical labels in a Chinese UI stay verbatim in both languages. Leave
// ordinary foreign words in the line so genuinely mixed prose still translates.
const technicalLabels = /\b(?:(?:Ctrl|Alt|Shift|Win|Cmd|Command)(?:\s*\+\s*[A-Za-z0-9]+)+|OCR|API|AI|CPU|GPU|USB|PDF|URL|HTML|JSON|HTTP|HTTPS|Windows|macOS|Android|iOS|[Ff]\d{1,2})\b/gi

/** Only skip a screenshot when every line is already readable in the requested language. */
export async function matchesTargetLanguage(lines: OcrLine[], target: string): Promise<boolean> {
  // Failed OCR is not evidence of the target language. In particular, vertical
  // Japanese may otherwise collapse to a few Han characters and empty strings.
  if (!lines.length || lines.some((l) => !l.text.trim() || l.score < 0.8 || l.vertical)) return false

  const isChineseTarget = target === 'zh-Hans' || target === 'zh-Hant'
  const chineseSelection = isChineseTarget && lines.some(({ text }) => /\p{Script=Han}/u.test(text))
  const scriptRe = scripts[target] ?? /^\p{Script=Latin}+$/u
  const prepared: { text: string; prose: string; letters: string }[] = []

  // Fast Unicode script gate before loading ~25MB of opencc-js / eld dictionaries into V8 heap.
  for (const { text } of lines) {
    const prose = chineseSelection ? text.normalize('NFKC').replace(technicalLabels, '') : text
    const letters = prose.replace(/[^\p{L}]/gu, '')
    if (!letters) continue
    if (isChineseTarget) {
      if (!/^\p{Script=Han}+$/u.test(letters)) return false
    } else if (!scriptRe.test(letters)) {
      return false
    }
    prepared.push({ text, prose, letters })
  }

  if (!prepared.length) return true
  if (!isChineseTarget && (target === 'ko' || target === 'th')) return true
  if (target === 'ja' && prepared.every((p) => /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(p.letters))) return true

  const [eld, normalizeChinese] = await Promise.all([
    getEld(),
    isChineseTarget ? chineseNormalizer(target) : Promise.resolve(null)
  ])

  return prepared.every(({ text, prose, letters }) => {
    if (normalizeChinese) {
      // Han alone is shared with Japanese. Kana, foreign words and confident Japanese
      // detections must remain translatable, even on a mostly Chinese screenshot.
      const result = eld.detect(letters)
      if (result.language && result.language !== 'zh' && result.isReliable()) return false
      return normalizeChinese(prose) === prose
    }
    if (target === 'ja' && /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(letters)) return true
    const result = eld.detect(text)
    return result.language === target && result.isReliable()
  })
}
