// Shared with manifest validation, which cannot import the protocol or ledger
// codecs: those verify revision identities and thus depend on the manifest.
export const ACTIVITY_PROTOCOL_MAX_ENCODED_FRAME_BYTES = 1024 * 1024;
export const EXECUTION_LEDGER_MAX_INLINE_PAYLOAD_BYTES = 64 * 1024;
export const MANAGED_EFFECT_SUCCESSOR_ACTIVITY_ID = 'wharfie-effect-successor';
