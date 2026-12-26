/** Sends mail through Resend (https://resend.com). Off until both its key and a sender address are set. */
export const canSendEmail = () => Boolean(process.env.RESEND_API_KEY && process.env.EMAIL_FROM)

async function send(to: string, subject: string, text: string, html: string) {
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    signal: AbortSignal.timeout(10_000),
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: process.env.EMAIL_FROM, to, subject, text, html }),
  })
  // The answer can repeat the address, so only the status is logged.
  if (!res.ok) throw new Error(`Resend answered ${res.status}`)
}

/** `link` is ours: the site's address and a token of letters and digits, so it needs no escaping. */
export const sendPasswordReset = (to: string, link: string) =>
  send(
    to,
    "Reset your SkyHop password",
    `Choose a new password here:\n${link}\n\nThe link works for one hour. If you didn't ask for this, ignore this email.`,
    `<p>Choose a new password for SkyHop.</p><p><a href="${link}">Reset password</a></p><p>The link works for one hour. If you didn't ask for this, ignore this email.</p>`,
  )

/** `link` is ours too. */
export const sendConfirmation = (to: string, link: string) =>
  send(
    to,
    "Confirm your email address for SkyHop",
    `Confirm your email address here:\n${link}\n\nSky, SkyHop's AI, can answer one question before that. Confirm to keep asking. The link works for one day. If you didn't sign up for SkyHop, ignore this email.`,
    `<p>Confirm your email address so Sky, SkyHop's AI, can keep answering your questions.</p><p><a href="${link}">Confirm email address</a></p><p>The link works for one day. If you didn't sign up for SkyHop, ignore this email.</p>`,
  )
