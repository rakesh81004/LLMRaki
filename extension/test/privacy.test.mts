// Unit tests for the privacy filter that runs before every AI request.
// Run with: npm run test:privacy
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { describeFindings, findSensitive, isSensitiveFieldName, redactSensitive, REDACTED_MARK } from '../src/privacy.ts'

function hides(input: string, secret: string, kind: string): void {
  const { text, found } = redactSensitive(input)
  assert.ok(!text.includes(secret), `"${secret}" should be hidden in: ${text}`)
  assert.ok(text.includes(`[redacted: ${kind}]`), `expected a ${kind} marker in: ${text}`)
  assert.ok((found as Record<string, number>)[kind] >= 1, `expected ${kind} to be counted`)
}

function keeps(input: string): void {
  const { text, found } = redactSensitive(input)
  assert.equal(text, input, `nothing should change in: ${input} (found ${JSON.stringify(found)})`)
}

test('payment cards with a valid check digit', () => {
  hides('Card: 4111 1111 1111 1111 exp 12/29', '4111 1111 1111 1111', 'card number')
  hides('pay with 5555-5555-5555-4444 now', '5555-5555-5555-4444', 'card number')
  hides('amex 3782 822463 10005', '3782 822463 10005', 'card number')
  hides('{"value":"4111111111111111"}', '4111111111111111', 'card number')
  keeps('Card: 4111 1111 1111 1112 (typo)')
})

test('bank accounts', () => {
  hides('IBAN GB82 WEST 1234 5698 7654 32', 'GB82 WEST 1234 5698 7654 32', 'bank account number')
  hides('pay to DE89370400440532013000.', 'DE89370400440532013000', 'bank account number')
  hides('Account No: 123456789012', '123456789012', 'bank account number')
  hides('A/C no. 0012-3456-7890', '0012-3456-7890', 'bank account number')
  keeps('IFSC: HDFC0001234')
})

test('government ID numbers', () => {
  hides('SSN 123-45-6789', '123-45-6789', 'ID number')
  hides('Aadhaar: 2341 2341 2346', '2341 2341 2346', 'ID number')
  hides('aadhaar number 234123412346', '234123412346', 'ID number')
  hides('PAN ABCPE1234F on file', 'ABCPE1234F', 'ID number')
  hides('Passport number: A1234567', 'A1234567', 'ID number')
  keeps('Upload a passport photo, 2x2 inches')
  keeps('Ref 2341 2341 2345')
})

// Made-up keys, built from pieces at run time so no key-shaped text sits in the source:
// GitHub's secret scanning flags anything that looks like a real key, fake or not.
const fake = (...parts: string[]): string => parts.join('')
const OPENAI_KEY = fake('sk-', 'proj-', 'Ab12Cd34Ef56Gh78Ij90KlMnOpQr')
const GOOGLE_KEY = fake('AI', 'za', 'SyA1234567890abcdefghijklmnopqrstuv')
const GITHUB_TOKEN = fake('gh', 'p_', '1234567890abcdefghijklmnopqrstuvwxyz')
const AWS_KEY_ID = fake('AK', 'IA', 'IOSFODNN7EXAMPLE')
const NVIDIA_KEY = fake('nv', 'api-', 'AbCdEf1234567890GhIjKlMnOp')
const JWT = fake('eyJ', 'hbGciOiJIUzI1NiJ9', '.eyJ', 'zdWIiOiIxMjM0NTY3ODkwIn0', '.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U')
const PEM = (type: string, body: string, end = true): string =>
  fake('-----BEGIN ', type, ' PRIVATE', ' KEY-----\n', body, end ? fake('\n-----END ', type, ' PRIVATE', ' KEY-----') : '')

test('keys, tokens and private keys', () => {
  hides(`OPENAI_API_KEY=${OPENAI_KEY}`, OPENAI_KEY, 'API key or token')
  hides(`key ${GOOGLE_KEY} here`, GOOGLE_KEY, 'API key or token')
  hides(GITHUB_TOKEN, GITHUB_TOKEN.slice(0, 14), 'API key or token')
  hides(`aws ${AWS_KEY_ID}`, AWS_KEY_ID, 'API key or token')
  hides(NVIDIA_KEY, NVIDIA_KEY.slice(0, 22), 'API key or token')
  hides(`Authorization: Bearer ${JWT}`, JWT.slice(0, 20), 'API key or token')
  hides('client_secret: "a1B2c3D4e5F6g7H8"', 'a1B2c3D4e5F6g7H8', 'API key or token')
  hides(PEM('RSA', 'MIIEowIBAAKCAQEAu1SU1LfVLPHCozMxH2Mo4lgOEePzNm0tRgeLezV6ffAt0gun'), 'MIIEowIBAAKCAQEAu1SU1LfVLPHCozMxH2Mo4lgOEePzNm0tRgeLezV6ffAt0gun', 'private key')
  hides(PEM('OPENSSH', 'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAAB', false), 'b3BlbnNzaC1rZXkt', 'private key')
  keeps('The tokenizer: splits text into tokens.')
  keeps('Token: expired')
  keeps('commit e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
})

test('passwords, PINs and one-time codes', () => {
  hides('Password: hunter2', 'hunter2', 'password')
  hides('my password is Summer@2024, log in', 'Summer@2024', 'password')
  hides('{"password": "p@ss w0rd"}', 'p@ss w0rd', 'password')
  hides('DB_PASSWORD=abc123xyz', 'abc123xyz', 'password')
  hides('postgres://admin:s3cretPw@db.example.com:5432/app', 's3cretPw', 'password')
  hides('ATM PIN: 4321', '4321', 'PIN or security code')
  hides('CVV 123', '123', 'PIN or security code')
  hides('security code: 9876', '9876', 'PIN or security code')
  keeps('Pin 3 items to the top')
  hides('OTP: 482913', '482913', 'one-time code')
  hides('Your OTP for login is 482913. Do not share it.', '482913', 'one-time code')
  hides('739201 is your verification code', '739201', 'one-time code')
  hides(
    'Recovery phrase: abandon ability able about above absent absorb abstract absurd abuse access accident',
    'abandon ability able',
    'recovery phrase'
  )
  keeps('Your password is incorrect.')
  keeps('Password:\nForgot password?')
  keeps('PIN code: 560001')
  keeps('Pincode 560001, Bengaluru')
})

test('everyday text and contact details are left alone', () => {
  keeps('Call +91 98765 43210 or write to support@example.com.')
  keeps('Order #123456 placed on 2026-12-13 at 14:30 for $1,234.56.')
  keeps('ISBN 978-3-16-148410-0, population 1400000000, timestamp 1702450000000')
  keeps('Version 1.2.3 — see https://example.com/docs/page?id=42#section')
  keeps('Apply by 15 Jan. Salary ₹12,00,000 – ₹18,00,000 per annum.')
})

test('running the filter twice changes nothing more', () => {
  const input = `Card 4111 1111 1111 1111, Password: hunter2, key ${OPENAI_KEY}, OTP: 482913`
  const once = redactSensitive(input)
  const twice = redactSensitive(once.text)
  assert.equal(twice.text, once.text)
  assert.deepEqual(twice.found, {})
  assert.ok(REDACTED_MARK.test(once.text))
})

test('findings read naturally', () => {
  const found = findSensitive('4111 1111 1111 1111 and 5555 5555 5555 4444, Password: hunter2')
  assert.equal(describeFindings(found), '1 password and 2 card numbers')
  assert.equal(describeFindings({}), '')
})

test('sensitive form fields are recognised by name', () => {
  assert.ok(isSensitiveFieldName('cardCvv'))
  assert.ok(isSensitiveFieldName('user_pin'))
  assert.ok(isSensitiveFieldName('Enter OTP'))
  assert.ok(isSensitiveFieldName('aadhaar_number'))
  assert.ok(isSensitiveFieldName('Bank account number'))
  assert.ok(isSensitiveFieldName('', 'apiKey'))
  assert.ok(!isSensitiveFieldName('Pin code'))
  assert.ok(!isSensitiveFieldName('pincode'))
  assert.ok(!isSensitiveFieldName('Email address'))
  assert.ok(!isSensitiveFieldName('Phone number'))
  assert.ok(!isSensitiveFieldName('Spinner'))
  assert.ok(!isSensitiveFieldName('Years of experience'))
})
