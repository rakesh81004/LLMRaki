// The privacy filter: every request to an AI provider passes through here first (see llm.ts), so
// secrets and other sensitive data found on a page — or pasted, typed or attached — are replaced
// with a "[redacted: …]" marker before anything leaves the browser.
//
// What counts as sensitive: passwords, PINs and security codes, one-time codes, API keys and
// tokens, private keys, wallet recovery phrases, payment-card numbers, bank account numbers and
// IBANs, and government ID numbers (SSN, Aadhaar, PAN, passport and the like). Card numbers,
// IBANs and Aadhaar numbers are checked against their check digits, so ordinary numbers stay.
// Email addresses and phone numbers are left alone: filling in forms with the user's own details
// depends on them.
//
// No imports: the unit tests load this file directly with Node.

export type SensitiveKind =
  | 'private key'
  | 'API key or token'
  | 'password'
  | 'PIN or security code'
  | 'one-time code'
  | 'recovery phrase'
  | 'card number'
  | 'bank account number'
  | 'ID number'

export type Findings = Partial<Record<SensitiveKind, number>>

export interface Redaction {
  text: string
  found: Findings
}

const PLURAL: Record<SensitiveKind, string> = {
  'private key': 'private keys',
  'API key or token': 'API keys or tokens',
  password: 'passwords',
  'PIN or security code': 'PINs or security codes',
  'one-time code': 'one-time codes',
  'recovery phrase': 'recovery phrases',
  'card number': 'card numbers',
  'bank account number': 'bank account numbers',
  'ID number': 'ID numbers'
}

const mark = (kind: SensitiveKind): string => `[redacted: ${kind}]`

// Finds a marker this filter put in, e.g. so a redacted value is never typed into a form.
export const REDACTED_MARK = /\[redacted: [^\]\n]{1,40}\]/

// ---- Check digits ----

function luhn(digits: string): boolean {
  let sum = 0
  for (let i = 0; i < digits.length; i++) {
    let n = digits.charCodeAt(digits.length - 1 - i) - 48
    if (i % 2 === 1) {
      n *= 2
      if (n > 9) n -= 9
    }
    sum += n
  }
  return sum % 10 === 0
}

// Aadhaar numbers end in a Verhoeff check digit.
const VERHOEFF_D = ['0123456789', '1234067895', '2340178956', '3401289567', '4012395678', '5987604321', '6598710432', '7659821043', '8765932104', '9876543210']
const VERHOEFF_P = ['0123456789', '1576283094', '5803796142', '8916043527', '9453126870', '4286573901', '2793806415', '7046913258']
function verhoeff(digits: string): boolean {
  let c = 0
  for (let i = 0; i < digits.length; i++) {
    const d = digits.charCodeAt(digits.length - 1 - i) - 48
    c = VERHOEFF_D[c].charCodeAt(VERHOEFF_P[i % 8].charCodeAt(d) - 48) - 48
  }
  return c === 0
}

function ibanValid(raw: string): boolean {
  const iban = raw.replace(/\s+/g, '').toUpperCase()
  if (iban.length < 15 || iban.length > 34) return false
  let rem = 0
  for (const ch of iban.slice(4) + iban.slice(0, 4)) {
    const v = ch >= 'A' ? String(ch.charCodeAt(0) - 55) : ch
    for (const digit of v) rem = (rem * 10 + Number(digit)) % 97
  }
  return rem === 1
}

// ---- Rules ----

type Groups = Record<string, string | undefined>

interface Rule {
  kind: SensitiveKind
  re: RegExp
  // Extra check on the value found; a match that fails it is left as it is.
  valid?: (value: string, groups: Groups) => boolean
}

// A label must be a whole word ("token", not "tokenizer"), but may follow an underscore (DB_PASSWORD).
const B = '(?<![A-Za-z0-9])'
const E = '(?![A-Za-z0-9])'
// Values stop at whitespace, quotes, brackets and separators (and backslashes, so a JSON escape stays whole).
const WORD = String.raw`[^\s"'\`<>,;()[\]{}\\]`

// "label: value", "label = value", "label": "value", and — with `is` — "label is value". The value
// must be on the same line as its label, so a form's "Password:" over the next line's text is left.
function labeled(labels: string, value: string, opts: { is?: boolean; optionalSep?: boolean } = {}): RegExp {
  const seps = [String.raw`["']?[ \t]*(?:[:=：]|=>)`]
  if (opts.is) seps.push(String.raw`(?<is>is|was)[ \t]*:?`)
  const sep = `[ \\t]*(?:${seps.join('|')})[ \\t]*`
  const pre = `(?<pre>${B}(?:${labels})${E}${opts.optionalSep ? `(?:${sep}|[ \\t]+)` : sep})`
  const quoted = `(?<q>["'\`])(?!\\[redacted)(?<qv>[^"'\`\\n]{1,200})\\k<q>`
  return new RegExp(`${pre}(?:${quoted}|(?!\\[redacted)(?<v>${value}))`, 'gi')
}

const hasDigit = (v: string): boolean => /\d/.test(v)

const TOKEN_PATTERNS = [
  String.raw`sk-ant-[A-Za-z0-9_-]{20,}`,
  String.raw`sk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}`,
  String.raw`(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}`,
  String.raw`whsec_[A-Za-z0-9]{20,}`,
  String.raw`AIza[0-9A-Za-z_-]{35}`,
  String.raw`ya29\.[0-9A-Za-z_-]{20,}`,
  String.raw`gh[pousr]_[A-Za-z0-9]{30,}`,
  String.raw`github_pat_[A-Za-z0-9_]{40,}`,
  String.raw`glpat-[A-Za-z0-9_-]{20,}`,
  String.raw`xox[abposr]-[A-Za-z0-9-]{10,}`,
  String.raw`xapp-[A-Za-z0-9-]{10,}`,
  String.raw`(?:AKIA|ASIA)[0-9A-Z]{16}`,
  String.raw`nvapi-[A-Za-z0-9_-]{20,}`,
  String.raw`gsk_[A-Za-z0-9]{20,}`,
  String.raw`hf_[A-Za-z0-9]{30,}`,
  String.raw`npm_[A-Za-z0-9]{36}`,
  String.raw`SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}`,
  // A JSON Web Token: header.payload.signature, the first two base64url JSON.
  String.raw`eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}`
]

// ("Security code" is the card's CVV: the PIN rule below handles it.)
const OTP_WORDS = String.raw`otp|one[ -]time (?:password|passcode|code|pin)|verification code|login code|sign-in code|2fa code|authentication code`

const RULES: Rule[] = [
  // Private keys, whole — or from the BEGIN line on when the end was cut off.
  // (Every repeat in these patterns is bounded, so a long run of look-alike text can't make a scan slow.)
  {
    kind: 'private key',
    re: /-----BEGIN (?:[A-Z0-9]{1,20} ){0,4}PRIVATE KEY(?: BLOCK)?-----[\s\S]{0,20000}?-----END (?:[A-Z0-9]{1,20} ){0,4}PRIVATE KEY(?: BLOCK)?-----/g
  },
  { kind: 'private key', re: /-----BEGIN (?:[A-Z0-9]{1,20} ){0,4}PRIVATE KEY(?: BLOCK)?-----(?:\s+[\w-]{1,40}: [^\n]{0,200})*(?:\s+[A-Za-z0-9+/=]{16,200})*/g },

  // A password inside an address: postgres://user:secret@host.
  { kind: 'password', re: /(?<pre>\b[a-z][a-z0-9+.-]{0,30}:\/\/[^\s:/@]{1,100}:)(?!\[redacted)(?<v>[^\s@/]{1,200})(?<post>@)/gi },

  // Keys and tokens with a recognisable shape (OpenAI, Anthropic, Google, GitHub, AWS, Slack, Stripe, NVIDIA, Groq, JWT…).
  { kind: 'API key or token', re: new RegExp(`(?<![A-Za-z0-9_-])(?:${TOKEN_PATTERNS.join('|')})(?![A-Za-z0-9_-])`, 'g'), valid: hasDigit },
  { kind: 'API key or token', re: /(?<pre>\b(?:Bearer|Basic)[ \t]+)(?!\[redacted)(?<v>[A-Za-z0-9._~+/-]{16,}=*)/g },

  // Wallet recovery phrases: 12 to 24 words after the label.
  {
    kind: 'recovery phrase',
    re: labeled(String.raw`(?:seed|recovery|mnemonic|secret|backup)[ _-]?(?:phrase|words)|mnemonic`, String.raw`(?:[a-z]+[ \t]+){11,23}[a-z]+`)
  },

  // One-time codes in messages: "OTP: 482913", "Your OTP for login is 482913", "482913 is your verification code".
  { kind: 'one-time code', re: new RegExp(String.raw`(?<pre>\b(?:${OTP_WORDS})\b[^\n.]{0,40}?(?:\bis\b|:)[ \t]*)(?<v>\d{4,8})(?!\d)`, 'gi') },
  { kind: 'one-time code', re: new RegExp(String.raw`(?<![\d.])(?<v>\d{4,8})(?<post>[ \t]+is[ \t]+(?:your|the)\b[^\n.]{0,30}?\b(?:${OTP_WORDS}|code)\b)`, 'gi') },

  // Labelled secrets. A value after "is" counts only when it has a digit or symbol, so
  // "your password is incorrect" stays readable.
  {
    kind: 'password',
    re: labeled(String.raw`pass[ _-]?(?:word|wd|phrase|code)|pwd`, `${WORD}{3,200}`, { is: true }),
    valid: (v, g) => !g.is || /[\d\W_]/.test(v.replace(/[.!?]$/, ''))
  },
  {
    // "PIN code" is left: in India it's the postal code.
    kind: 'PIN or security code',
    // Only 3–8 digits count as the value, so "CVV 123" needs no colon.
    re: labeled(String.raw`(?:atm[ _-]?|upi[ _-]?|card[ _-]?|m)?pin(?![ _-]?code)|cvv2?|cvc2?|card security code|security code`, String.raw`\d{3,8}(?![\d.,]?\d)`, {
      is: true,
      optionalSep: true
    })
  },
  {
    kind: 'API key or token',
    re: labeled(
      [
        String.raw`api[ _-]?(?:key|secret|token)|apikey`,
        String.raw`(?:secret|private|access|signing|encryption|account|shared[ _-]?access)[ _-]?key(?:[ _-]?id)?`,
        String.raw`(?:client|consumer|app|webhook)[ _-]?secret|secret`,
        String.raw`(?:auth|access|refresh|bearer|session|id)[ _-]?token|token|session[ _-]?id`
      ].join('|'),
      `${WORD}{8,500}`
    ),
    valid: (v) => v.length >= 8 && (hasDigit(v) || (/[a-z]/.test(v) && /[A-Z]/.test(v)) || v.length >= 16)
  },

  // Bank accounts: IBANs (check digits verified) and labelled account numbers.
  { kind: 'bank account number', re: /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?\b/g, valid: ibanValid },
  {
    kind: 'bank account number',
    re: new RegExp(
      String.raw`(?<pre>${B}(?:bank[ \t]+)?(?:account|acct|a/c)\.?[ \t]*(?:no|number|num|#)\.?(?:[ \t]*[:=#-])?[ \t]*)(?<v>\d{4}(?: \d{4}){1,4}|\d[\d-]{4,22}\d)(?![\d-])`,
      'gi'
    )
  },

  // Payment cards: 13–19 digits, alone or in groups of four (Amex 4-6-5), with a valid check digit.
  {
    kind: 'card number',
    re: /(?<![\d-])(?:\d{13,19}|\d{4}([ -])\d{4}\1\d{4}\1\d{1,4}(?:\1\d{1,3})?|\d{4}([ -])\d{6}\2\d{4,5})(?![\d-]|[.,]\d)/g,
    valid: (v) => {
      const d = v.replace(/\D/g, '')
      return d.length >= 13 && d.length <= 19 && /^[2-6]/.test(d) && luhn(d)
    }
  },

  // Government IDs: US SSN, Aadhaar (Verhoeff-checked), Indian PAN, and labelled ID numbers.
  { kind: 'ID number', re: /(?<![\d-])(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}(?![\d-])/g },
  { kind: 'ID number', re: /(?<![\d-])[2-9]\d{3}([ -])\d{4}\1\d{4}(?![\d-])/g, valid: (v) => verhoeff(v.replace(/\D/g, '')) },
  { kind: 'ID number', re: /\b[A-Z]{3}[ABCFGHJLPT][A-Z]\d{4}[A-Z]\b/g },
  {
    kind: 'ID number',
    re: new RegExp(
      String.raw`(?<pre>${B}(?:` +
        [
          String.raw`ssn|social[ \t]+security(?:[ \t]+(?:number|no\.?))?`,
          String.raw`aadhaa?r(?:[ \t]+card)?(?:[ \t]+(?:number|no\.?))?`,
          String.raw`pan(?:[ \t]+card)?[ \t]+(?:number|no\.?)`,
          String.raw`passport(?:[ \t]+(?:number|no\.?))?`,
          String.raw`driv(?:er'?s?|ing)[ \t]+licen[cs]e(?:[ \t]+(?:number|no\.?))?`,
          String.raw`national[ \t]+(?:id|identity|insurance)(?:[ \t]+(?:card|number|no\.?)){0,2}`,
          String.raw`(?:voter|tax)[ \t]+id(?:[ \t]+(?:number|no\.?))?`
        ].join('|') +
        String.raw`)(?![A-Za-z0-9])(?:[ \t]*["']?[ \t]*(?:[:=#-]|is))?[ \t]*)(?!\[redacted)(?<v>\d{3}-\d{2}-\d{4}|\d{4}[ -]\d{4}[ -]\d{4}|[A-Za-z0-9]{5,20})(?![A-Za-z0-9])`,
      'gi'
    ),
    valid: hasDigit
  }
]

// Replaces everything sensitive in `text` and counts what was replaced. Running it again on its own
// output changes nothing.
export function redactSensitive(text: string): Redaction {
  const found: Findings = {}
  if (!text) return { text, found }
  let out = text
  for (const rule of RULES) {
    rule.re.lastIndex = 0
    out = out.replace(rule.re, (...args: unknown[]) => {
      const match = args[0] as string
      const last = args[args.length - 1]
      const g: Groups = last && typeof last === 'object' ? (last as Groups) : {}
      const value = g.qv ?? g.v ?? match
      if (rule.valid && !rule.valid(value, g)) return match
      found[rule.kind] = (found[rule.kind] ?? 0) + 1
      const pre = g.pre ?? ''
      const post = g.post ?? ''
      if (g.qv !== undefined) return `${pre}${g.q}${mark(rule.kind)}${g.q}${post}`
      if (g.v !== undefined) return `${pre}${mark(rule.kind)}${post}`
      return mark(rule.kind)
    })
  }
  return { text: out, found }
}

// Sensitive data in the text, without changing it (e.g. to warn about what a scrape copied).
export function findSensitive(text: string): Findings {
  return redactSensitive(text).found
}

export function countFindings(found: Findings): number {
  return Object.values(found).reduce((n, c) => n + (c ?? 0), 0)
}

export function mergeFindings(into: Findings, more: Findings): Findings {
  for (const [kind, n] of Object.entries(more) as [SensitiveKind, number][]) into[kind] = (into[kind] ?? 0) + n
  return into
}

// "2 card numbers and 1 password"
export function describeFindings(found: Findings): string {
  const parts = (Object.entries(found) as [SensitiveKind, number][])
    .filter(([, n]) => n > 0)
    .map(([kind, n]) => `${n} ${n === 1 ? kind : PLURAL[kind]}`)
  if (parts.length <= 1) return parts[0] ?? ''
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`
}

// ---- Form fields ----

// Fields whose value is sensitive even when it looks like any other text: CVV, PIN, one-time code,
// ID and account numbers, secrets. Their value is never shown to the AI, and the AI never fills
// them. Tested against the field's name, id, autocomplete, label and placeholder, after
// fieldWords() has turned them into lower-case words. Passed into the page as a string (the
// functions injected into a tab can't import anything), so it must not need any flags.
export const SENSITIVE_FIELD_SOURCE = String.raw`\b(?:cvv2?|cvc2?|csc|card security|security code|m?pin(?! ?code)|upi pin|otp|one ?time (?:password|passcode|code|pin)|verification code|passcode|ssn|social security|aadhaa?r|pan (?:card|number|no)|passport (?:number|no)|(?:bank )?(?:account|acct) (?:number|no)|iban|api (?:key|secret|token)|apikey|secret|access token|auth token|private key|seed phrase|recovery phrase|mnemonic)\b`

// cardCvv → "card cvv", user_pin → "user pin". The same steps run inside the page (pageTools.ts).
export function fieldWords(...names: (string | null | undefined)[]): string {
  return names
    .filter(Boolean)
    .join(' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[_\-.[\]:]+/g, ' ')
    .toLowerCase()
}

export function isSensitiveFieldName(...names: (string | null | undefined)[]): boolean {
  return new RegExp(SENSITIVE_FIELD_SOURCE).test(fieldWords(...names))
}
