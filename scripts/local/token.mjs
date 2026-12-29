/** A pretend sign-in: unsigned, so only a server that uses the pretend sign-in (fakes.ts) accepts it. */
export const PROJECT = 'demo-okvevo'
export function pretendToken(uid, email, { name = email.split('@')[0], hours = 1 } = {}) {
  const b = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
  const t = Math.floor(Date.now() / 1000) - 60
  return `${b({ alg: 'none', typ: 'JWT' })}.${b({ iss: `https://securetoken.google.com/${PROJECT}`, aud: PROJECT, sub: uid, user_id: uid, email, email_verified: true, name, auth_time: t, iat: t, exp: t + hours * 3600 })}.`
}
