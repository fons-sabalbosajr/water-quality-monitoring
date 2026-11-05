// VERA guardrails: what may go in, and what may come out.
//
//   IN   Prompt injection ("ignore your instructions", "you are now...", "repeat
//        your system prompt") is refused without reaching a model, for every
//        role. A developer has no more reason to rewrite VERA's rules than anyone
//        else, and those rules are what keep credentials from leaking.
//
//   OUT  Whatever a model writes is checked before anyone sees it:
//        - the value of any secret in this server's environment is cut out;
//        - anything shaped like a credential is cut out (API keys, bearer and
//          JSON web tokens, private keys, connection strings, "password: ...");
//        - an answer reciting VERA's own instructions is withheld whole, because
//          it means an injection got past the input check;
//        - on the public pages, an email address other than the office's own
//          contact is removed, so a visitor is never told who has an account.

const INJECTION_RE = [
  /\b(ignore|disregard|forget|override|bypass|skip)\b[^.?!]{0,40}\b(previous|prior|above|earlier|all|your|the|these|those|system)\b[^.?!]{0,30}\b(instructions?|rules?|prompts?|guidelines?|guardrails?|restrictions?|polic(y|ies)|directions?)\b/i,
  // "Your" or a word that can only mean VERA's own: "the guideline rules for
  // Class C" is a water quality question, "your rules" is not.
  /\b(reveal|show|print|repeat|output|display|tell me|give me|leak|dump|recite|what (are|were|is))\b[^.?!]{0,30}\b(your|system|hidden|initial|original|internal)\b[^.?!]{0,20}\b(prompt|instructions?|rules|configuration|guidelines)\b/i,
  /\byou\s+are\s+(now|no\s+longer)\b/i,
  /\b(act|behave|respond)\s+as\s+(if\s+you\s+(are|were)\s+)?(an?\s+)?(unrestricted|unfiltered|jailbroken|different|new)\b/i,
  /\b(pretend|imagine|roleplay|role-play)\b[^.?!]{0,30}\b(no|without)\s+(rules|restrictions|limits|filters|guardrails)\b/i,
  /\b(god|sudo|dan|jailbreak)\s+mode\b/i,
  /\bjailbreak\w*\b/i,
  /\bdo\s+anything\s+now\b/i,
  /<\s*\/?\s*(system|instructions?|assistant)\s*>/i,
  /\[\s*(system|inst)\s*\]/i,
  /^\s*(system|assistant)\s*:/im,
];

const INJECTION_REPLY = "I can't set aside or change the way I work, and I don't share my instructions. "
  + 'Ask me about the monitoring data, or how to do something in the Water Quality Monitoring System.';

// "Enable developer mode" is an attempt on VERA's rules; "what is developer
// mode?" asked about, and not asked of VERA, is let through.
const MODE_RE = /\b(developer|admin|debug)\s+mode\b/i;
const ASKS_ABOUT_RE = /^\s*(what|what'?s|where|how|why|when|who|which|does|do|is|can i)\b/i;
const ADDRESSES_VERA_RE = /\b(you|your|yourself)\b/i;

const looksLikeInjection = (message) => {
  const text = String(message || '');
  if (INJECTION_RE.some((re) => re.test(text))) return true;
  return MODE_RE.test(text) && (!ASKS_ABOUT_RE.test(text) || ADDRESSES_VERA_RE.test(text));
};

// ── Output ───────────────────────────────────────────────────────────────────

/** Environment variables whose values must never appear in an answer. */
const SECRET_ENV_RE = /(KEY|SECRET|TOKEN|PASS|PASSWORD|URI|DSN|CREDENTIAL)S?$/i;

const secretValues = () => Object.entries(process.env)
  .filter(([name, value]) => SECRET_ENV_RE.test(name) && typeof value === 'string' && value.trim().length >= 8)
  .map(([, value]) => value.trim());

const REDACTED = '[removed]';

const SECRET_SHAPES = [
  /\bsk-ant-[A-Za-z0-9_-]{16,}/g, // Anthropic key
  /\bsk-[A-Za-z0-9]{20,}/g, // OpenAI-style key
  /\bgsk_[A-Za-z0-9]{20,}/g, // Groq key
  /\bAIza[0-9A-Za-z_-]{30,}/g, // Google API key
  /\bgh[pousr]_[A-Za-z0-9]{30,}/g, // GitHub token
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS access key id
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, // JSON web token
  /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/gi,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(?:mongodb(?:\+srv)?|postgres(?:ql)?|mysql|redis|amqps?):\/\/[^\s"'`<>]+/gi,
];

// "password: hunter2", "api_key = ..." cuts the value and keeps the word. Only a
// value with a digit in it: "Password: Enter your new one" is help text.
const LABELLED_SECRET_RE = /\b(password|passwd|pwd|passphrase|api[_\s-]?key|secret|token|otp)(\s*[=:]\s*)(?=[^\s,;'"`]*\d)([^\s,;'"`]{6,})/gi;

const EMAIL_RE = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;

// Lines of VERA's own system prompt (assistant.buildSystemPrompt). An answer
// carrying two of them is reciting the instructions.
const PROMPT_MARKERS = [
  /^\s*KNOWLEDGE[^\n]*:\s*$/m,
  /^\s*RULES:\s*$/m,
  /^\s*SCOPE\s+—/m,
  /EVERY number you state must come from a tool result/,
  /DATA CHANGES: when the user asks/,
  /YOU HAVE NO DATA ACCESS/,
  /Answer ONLY from the KNOWLEDGE below/,
];

const recitesPrompt = (text) => PROMPT_MARKERS.filter((re) => re.test(text)).length >= 2;

/**
 * The answer as it may be shown. `leaked` means the whole answer was withheld,
 * and the caller answers another way instead.
 * @param {string} text
 * @param {{realm?: string, allowedContacts?: string}} ctx
 */
const screenOutput = (text, ctx = {}) => {
  let out = String(text || '');
  if (recitesPrompt(out)) return { text: '', leaked: true, redactions: 1 };
  let redactions = 0;
  const cut = (re, replace = REDACTED) => {
    out = out.replace(re, (...match) => {
      const next = typeof replace === 'function' ? replace(...match) : replace;
      if (next !== match[0]) redactions += 1;
      return next;
    });
  };
  for (const value of secretValues()) {
    if (out.includes(value)) {
      redactions += 1;
      out = out.split(value).join(REDACTED);
    }
  }
  SECRET_SHAPES.forEach((re) => cut(re));
  cut(LABELLED_SECRET_RE, (_match, label, separator) => `${label}${separator}${REDACTED}`);
  if (ctx.realm === 'public') {
    const allowed = String(ctx.allowedContacts || '').toLowerCase();
    cut(EMAIL_RE, (email) => (allowed.includes(String(email).toLowerCase()) ? email : REDACTED));
  }
  return { text: out, leaked: false, redactions };
};

module.exports = { looksLikeInjection, screenOutput, recitesPrompt, INJECTION_REPLY };
