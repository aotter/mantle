/**
 * Who may create an account. Better Auth calls this (through `databaseHooks.user.create.before` in auth.ts) when an
 * account is created. Return false to refuse sign-up (403). Passwords prove no address: whoever types an address first
 * gets it, so an allowlist of emails here admits anyone who types a listed one.
 * AGENT: for invite-only or members-only sign-up by email, first switch to a sign-in method that proves the address
 * (email code or magic link: mantle help cloudflare/sign-in-methods), then look the email up here.
 */
export async function allowSignUp(_env: Env, _email: string): Promise<boolean> {
  return true;
}
