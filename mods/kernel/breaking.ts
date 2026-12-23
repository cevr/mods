// The mark of a breaking text change.
//
// An install leaves a live session's system prompt, tool texts (held.ts) and kernel description (frozen.ts) as they
// were until the session compacts, and tells it of the change in one message. That is right for almost every change:
// rewriting the front of a prompt makes the provider write all of it to its cache again, in every live session.
//
// Raise `BREAKING` by one, in the commit that changes the text, when a session must not go on under the old text even
// with that message: a rule it could break before it reads on, or a tool whose old input shape now does harm (a call
// in an old shape that only fails is not breaking: the message carries the new shape). At its next request every live
// session then takes all the current texts at once, and pays one full cache write for it.
//
// Never lower it: an entry is current only while it carries this exact number.
export const BREAKING = 0
