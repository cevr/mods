/**
 * Whether a hold's reason is one only a new sign-in clears (the pool's words for it: a login that needs a new sign-in,
 * or no logins at all), not one that opens at its time. One rule for every reader of a hold: the pool's held answer,
 * the subagents read and the dock.
 */
export const signInHold = (reason: string): boolean => /sign.?in|no logins/i.test(reason)
