// api/evaluate.js
// Vercel Serverless Function (Node.js runtime).
//
// Grades ONE BATCH of answer-sheet pages at a time (the frontend calls this
// once per overlapping page-pair — see public/index.html). Keeping each
// call small is what fixes the "only some questions came back" and
// formatting-consistency problems: a short, focused task leaves the model
// far less likely to run out of its response budget or get sloppy.
//
// GEMINI_API_KEY lives only in Vercel's environment variables — it is never
// sent to, or readable by, the browser.
//
// FIREBASE_SERVICE_ACCOUNT_JSON is a second, separate secret env var (also
// Vercel-only, never sent to the browser) — the full JSON key file content
// from Firebase Console > Project Settings > Service Accounts > Generate
// new private key, pasted in as-is. It's used only to verify who's signed
// in and to read/write the usage-cap counters below; it can't touch the
// Gemini API key or anything else.

// ---------------------------------------------------------------------
// EXPERIMENT BUILD — branch papereval-app-v1.5-Cost_Experiment
// Based on the live commit f19f397 (papereval-app-v1.6-stable). Changes, all
// measured on the test links before being ported here:
//   - model gemini-3.8-flash (same price as 3.6), thinking level "low"
//   - CE-2 Own-Page Rule: each question graded by ONE call (the page sends
//     ownedPages / lookaheadPages; without them nothing changes)
//   - CE-3 Short Answer When Right: correct questions get only the final answer
//   - CE-4 Light Question Paper: question-paper pages at medium image detail
//     (falls back to normal detail if Google refuses the setting)
//   - CE-1b (4 pages per call) and CE-5 (first call alone) live in public/index.html
//   - the usage cap now counts PAPERS, not page-group calls (see evalStart)
//   - cap cost accounting switches to the 1 Jan 2027 Flash price automatically
// To go back to the live behaviour, restore api/evaluate.js from f19f397.
// ---------------------------------------------------------------------

// firebase-admin ^14.x ships the MODULAR API — there is no "admin.apps",
// "admin.auth()", "admin.firestore()" or "admin.credential.cert()"
// namespace object at all (that's the old v9-v11 shape this file was
// originally written against, which is why sign-in verification and the
// usage-cap counters have been silently failing this whole time — a real
// bug, not a Vercel/bundler quirk). Each service is its own named import
// from its own subpath instead.
import { initializeApp, cert, getApps } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';

export const config = {
  api: {
    bodyParser: { sizeLimit: '10mb' } // see README: Vercel's hard platform cap may be lower on some plans
  }
};

const GEMINI_MODEL = 'gemini-3.8-flash';
// apiVersion is 'v1beta' for every call; 'v1alpha' is only tried once if Google refuses the
// image-detail setting on v1beta (CE-4, see the handler below).
const geminiUrl = (apiVersion = 'v1beta') =>
  `https://generativelanguage.googleapis.com/${apiVersion}/models/${GEMINI_MODEL}:generateContent`;

/* =====================================================================
 * COST-SAFETY CAPS (server-side, real money protection)
 * ---------------------------------------------------------------------
 * Two independent monthly caps, whichever is hit first blocks further
 * grading until the next calendar month:
 *   - PER-USER  : 5 evaluations OR ₹40 spent (signed-in users, by uid)
 *   - PER-IP    : 15 evaluations OR ₹150 spent (shared by everyone
 *                 grading from the same network — anonymous users, or
 *                 someone cycling through fresh Google accounts, both
 *                 land on the same IP bucket)
 * Pricing is Google's official gemini-3.8-flash rate (input $0.75 / 1M
 * tokens, output incl. thinking $3.75 / 1M tokens, valid through Dec 31
 * 2026; from 1 Jan 2027 the standard rate is double: $1.50 / $7.50 —
 * https://ai.google.dev/gemini-api/docs/pricing) converted at a
 * deliberately rounded ₹100/USD so real rupee spend stays UNDER the
 * cap, not over it, as the exchange rate drifts. The switch to the 2027
 * rate happens by itself at 00:00 UTC on 1 Jan 2027.
 * ===================================================================== */
const INR_PER_USD = 100; // rounded up on purpose — see note above
const PRICE_CHANGE_AT_MS = Date.UTC(2027, 0, 1);
function paiseRatesPerMillion(nowMs = Date.now()) {
  const factor = nowMs >= PRICE_CHANGE_AT_MS ? 2 : 1;
  return {
    input: 0.75 * factor * INR_PER_USD * 100,   // 7500 now, 15000 from 1 Jan 2027
    output: 3.75 * factor * INR_PER_USD * 100   // 37500 now, 75000 from 1 Jan 2027 (covers thinking tokens too)
  };
}

const USER_MONTHLY_CAP = { count: 5, paise: 4000 };   // ₹40
const IP_MONTHLY_CAP = { count: 15, paise: 15000 };    // ₹150

const CAP_MESSAGE = 'Total trials/tokens over for this month. Connect - +91 861 819 7603, for more free trials.';

function costPaiseForTokens(promptTokenCount, totalTokenCount) {
  const input = promptTokenCount || 0;
  const output = Math.max(0, (totalTokenCount || 0) - input); // candidates + thinking, bundled
  const rate = paiseRatesPerMillion();
  return Math.round((input * rate.input + output * rate.output) / 1_000_000);
}

function monthKey(d = new Date()) {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function getClientIp(req) {
  // Vercel's edge network sets/prepends the real client IP as the first
  // entry of x-forwarded-for — a client-supplied fake value can't get in
  // front of it.
  const fwd = req.headers['x-forwarded-for'];
  const ip = (Array.isArray(fwd) ? fwd[0] : fwd || '').split(',')[0].trim();
  return (ip || 'unknown-ip').replace(/[.:]/g, '-'); // Firestore-doc-id-safe
}

// Lazily initializes firebase-admin only if a service account key is
// configured. If it isn't set (yet), caps are skipped entirely rather than
// blocking everyone's grading over a missing/misconfigured env var — see
// README for the one-time setup step. Returns true/false ("is admin usable
// right now"), not the app itself — getFirestore()/getAuth() below always
// operate on the one default app once initializeApp() has run.
let adminReady = null;
function ensureAdminInitialized() {
  if (adminReady !== null) return adminReady; // already resolved
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!raw) {
    console.warn('FIREBASE_SERVICE_ACCOUNT_JSON not set — usage caps are DISABLED, grading is unlimited.');
    adminReady = false;
    return adminReady;
  }
  try {
    if (!getApps().length) {
      const serviceAccount = JSON.parse(raw);
      initializeApp({ credential: cert(serviceAccount) });
    }
    adminReady = true;
  } catch (e) {
    console.error('Failed to initialize firebase-admin from FIREBASE_SERVICE_ACCOUNT_JSON:', e.message);
    adminReady = false;
  }
  return adminReady;
}

// Verifies the Firebase ID token on the Authorization header, if present.
// Returns the uid, or null if there's no token, it's invalid, or admin
// isn't configured — grading proceeds anonymously (IP cap still applies).
async function verifyUidFromRequest(req) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : null;
  if (!token || !ensureAdminInitialized()) return null;
  try {
    const decoded = await getAuth().verifyIdToken(token);
    return decoded.uid;
  } catch (e) {
    console.warn('ID token verification failed (treating request as anonymous):', e.message);
    return null;
  }
}

// Reads this month's counters for a user and/or an IP and reports whether
// either cap is already exceeded, BEFORE any Gemini call is made (so a
// capped request never costs anything).
// isEvalStart: true for the FIRST call of an evaluation (and for any caller that does not say
// otherwise). The "5 evaluations" / "15 evaluations" limits are only checked and counted there, so
// one paper graded in several page-group calls counts as ONE. The rupee limits are checked on
// every call, so the real-money protection is unchanged.
async function checkQuota(uid, ip, isEvalStart = true) {
  if (!ensureAdminInitialized()) return { blocked: false }; // admin not configured — caps disabled
  // Same "never block grading over a caps-check hiccup" philosophy as
  // ensureAdminInitialized()/recordUsage() below — this was previously the
  // ONE place in the file that could throw straight out of the handler
  // (a Firestore permission/network error here had no try/catch), which
  // crashes the whole request before Gemini is ever called. That failure
  // is a platform-level error page (not JSON), so the frontend reports it
  // as every page group "timed out or errored" — grading looked totally
  // broken even though Gemini itself was never the problem.
  try {
    const db = getFirestore();
    const mk = monthKey();

    const reads = [db.collection('ipUsage').doc(`${ip}_${mk}`).get()];
    if (uid) reads.push(db.collection('usage').doc(`${uid}_${mk}`).get());
    const [ipSnap, uidSnap] = await Promise.all(reads);

    if (uidSnap) {
      const d = uidSnap.data() || {};
      if ((isEvalStart && (d.count || 0) >= USER_MONTHLY_CAP.count) || (d.paise || 0) >= USER_MONTHLY_CAP.paise) {
        return { blocked: true, message: CAP_MESSAGE };
      }
    }
    const ipData = ipSnap.data() || {};
    if ((isEvalStart && (ipData.count || 0) >= IP_MONTHLY_CAP.count) || (ipData.paise || 0) >= IP_MONTHLY_CAP.paise) {
      return { blocked: true, message: CAP_MESSAGE };
    }
    return { blocked: false };
  } catch (e) {
    console.error('checkQuota failed (non-fatal — caps skipped for this request):', e.message);
    return { blocked: false };
  }
}

// Records what this batch call actually spent, regardless of whether the
// grading ultimately succeeded — a failed-after-retry call still burned
// two real Gemini requests. Best-effort: a Firestore error here never
// blocks the response the user is waiting on.
async function recordUsage(uid, ip, paise, isEvalStart = true) {
  if (!ensureAdminInitialized() || paise <= 0) return;
  try {
    const db = getFirestore();
    const mk = monthKey();
    const inc = { paise: FieldValue.increment(paise) };
    if (isEvalStart) inc.count = FieldValue.increment(1); // one paper = one count, however many calls it took
    const writes = [db.collection('ipUsage').doc(`${ip}_${mk}`).set(inc, { merge: true })];
    if (uid) writes.push(db.collection('usage').doc(`${uid}_${mk}`).set(inc, { merge: true }));
    await Promise.all(writes);
  } catch (e) {
    console.error('recordUsage failed (non-fatal):', e.message);
  }
}

// Note: no "totals" in this schema anymore — the frontend computes totals
// itself after merging every batch's questions together, which is more
// reliable than asking a partial-view batch to count a whole-paper total.
const RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    questions: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          id: { type: 'INTEGER' },
          questionNumber: {
            type: 'STRING',
            description: "The question's number/label exactly as the student wrote it next to their answer (e.g. \"1\", \"18\", \"20\", \"2(a)\") — not a re-sequenced count, copy the actual label as written."
          },
          page: {
            type: 'INTEGER',
            description: 'The TRUE page number (as given to you for each image below) where this question is attempted — not a 1/2 index of how many images you were sent.'
          },
          title: { type: 'STRING', description: 'The question text, copied from the question paper.' },
          status: { type: 'STRING', enum: ['correct', 'wrong', 'partial', 'unanswered'] },
          written: {
            type: 'ARRAY',
            items: { type: 'STRING' },
            description:
              "Each step exactly as the student wrote it, in order, one string per step. Use LaTeX for math (\\frac, \\sin, \\sqrt{}, ^{}, _{}, etc). Use the literal text <unclear> where handwriting is illegible. Empty array if unanswered."
          },
          mistakeStep: {
            type: 'INTEGER',
            description: '1-based index into written[] where the first mistake appears. REQUIRED on every question — for "wrong"/"partial" give the real step number (never 0). For "correct"/"unanswered", set it to 0. The app looks up written[mistakeStep-1] itself to show the wrong line — never re-type that line into another field.'
          },
          mistakeCorrect: {
            type: 'STRING',
            description: 'What that line should be, in LaTeX. Omit if correct or unanswered.'
          },
          // --- ANALYSIS SEGMENT fields (see ANALYSIS_SEGMENT_PROMPT_RULES
          // above) — both optional, same pattern as mistakeCorrect: only
          // ever set for "wrong"/"partial" questions, omitted otherwise.
          mistakeType: {
            type: 'STRING',
            enum: ['silly', 'conceptual', 'both'],
            description: 'ANALYSIS SEGMENT — classification of the mistake at mistakeStep: "silly" (execution slip, student already knew the rule), "conceptual" (a real misunderstanding of the underlying concept), or "both". OMIT this field entirely if it is genuinely unclear which bucket applies — never force a guess. Omit for "correct"/"unanswered" questions.'
          },
          mistakeExplanation: {
            type: 'STRING',
            description: 'ANALYSIS SEGMENT — a short, plain-English diagnosis (1-2 sentences) of WHAT the mistake at mistakeStep actually is, separate from mistakeCorrect (which only gives the fix). Wrap any math in $...$. Omit for "correct"/"unanswered" questions.'
          },
          markPage: {
            type: 'INTEGER',
            description: 'The TRUE page number that "mistakeBox" is drawn on — i.e. the page whose image actually shows the specific content the box points to. For most questions this is identical to "page". They DIFFER only when a question\'s working spans a page break (see CONTINUATIONS ACROSS A PAGE BREAK above): "page" stays the page where the question started, but if the exact content being boxed (the mistake line / final answer / blank space) is physically on the following page instead, set "markPage" to THAT page. Getting this right matters — mistakeBox\'s coordinates are only meaningful on the one page image they were read from; placing them under the wrong page number puts the mark in a visually plausible but wrong spot on a different page.'
          },
          mistakeBox: {
            type: 'OBJECT',
            properties: {
              ymin: { type: 'INTEGER' },
              xmin: { type: 'INTEGER' },
              ymax: { type: 'INTEGER' },
              xmax: { type: 'INTEGER' }
            },
            required: ['ymin', 'xmin', 'ymax', 'xmax'],
            description:
              'A bounding box, in normalized 0-1000 coordinates [ymin, xmin, ymax, xmax] (0,0)=top-left, (1000,1000)=bottom-right, on the ONE specific page image named in "markPage" (not necessarily the same page as "page" — see markPage). REQUIRED on every question, and it must always be a real best-effort estimate — never all zeros, for any status. What to box: "wrong"/"partial" → the specific mistake line (the same step written[mistakeStep-1] points to) — look at the actual ink of THAT line and box only it, never the question\'s number/label, never the problem statement, and never a different line. "correct" → the final answer/result line of the student\'s working. "unanswered" → the blank space where the student should have written an answer, just below/after the question\'s problem statement — estimate this even though nothing is written there. In every case, look carefully at where that specific content actually sits on the page before answering — a box in the wrong place is worse than a slightly loose one in the right place.'
          },
          correctSolution: {
            type: 'ARRAY',
            items: { type: 'STRING' },
            description:
              'The COMPLETE correct solution as a sequence of steps (same style as written[]) — every step of a proper method, not just the final answer. The last item should state the final answer clearly.'
          }
        },
        required: ['id', 'questionNumber', 'page', 'title', 'status', 'written', 'correctSolution', 'mistakeBox', 'mistakeStep', 'markPage']
      }
    }
  },
  required: ['questions']
};

/* =====================================================================
 * PROMPT CHANNELS — kept as separate, independently-editable sections so
 * a change to one never risks the others (per project convention):
 *   1. EVALUATION_PROMPT_RULES       — grading a paper (unchanged below)
 *   2. ANALYSIS_SEGMENT_PROMPT_RULES — classifying each mistake (new)
 *   3. (future, Phase 6) a PAPER_CREATION_PROMPT_RULES constant for
 *      practice-paper generation — not built yet, will live here too.
 * They're combined into one SYSTEM_INSTRUCTION string only because a
 * single Gemini call already grades AND classifies in the same pass
 * (one call per page-batch, not two) — the separation that matters is in
 * the code, not necessarily in how many API calls are made.
 * ===================================================================== */
const EVALUATION_PROMPT_RULES = `You are grading a student's handwritten answer sheet against a question paper, page by page.

IMPORTANT — you are only being shown SOME of the answer sheet's pages in this call (a small overlapping window of the full paper, described below), not the whole thing. This is intentional:
- Only include a question in your response if its COMPLETE working is fully visible within the pages you were given this time.
- If a question's working clearly starts before the first page you can see, or clearly continues past the last page you can see (cut off at the very edge with no natural ending), SKIP that question entirely — leave it out of "questions" completely. Do not guess, and do not grade a partial view. It will be fully graded in another call that has its full working visible.
- EXCEPTION — read this carefully: if the text below tells you a page you were given is the very FIRST page of the whole answer sheet, there is nothing before it, so never skip a question there for "possibly starting earlier" — grade it normally. Likewise, if a page you were given is the very LAST page of the whole answer sheet, there is nothing after it, so never skip a question there for "possibly continuing further" — grade it normally, exactly as it appears, even if it looks short.
- Being near the top or bottom edge of a page is NOT by itself a reason to skip a question. Only skip for a genuine, visible sign of continuation: the last line trails off abruptly mid-equation/mid-sentence at the very bottom edge with no concluding statement, AND you were not told that page is the last page of the whole sheet.
- BLANK / NOT-ATTEMPTED QUESTIONS ARE NOT THE SAME AS PARTIAL ONES — do not apply the skip-for-possible-continuation logic to them. If a question's problem statement is fully visible and there is clearly no solution attempt written under it (empty space, or nothing at all before the next question or the end of the page), that is already the complete picture — there is no partial working that could be "cut off," because nothing was started. Grade it immediately as "unanswered" (see rule 3 below) rather than skipping it. This applies even if the blank space runs all the way to the bottom of the page you can see, and even if you cannot yet see the next question.
- Also skip any question that doesn't appear at all on the pages you were given.
- It is completely normal and expected for you to return only some of the answer sheet's questions in this call — do not try to cover the whole paper.
- CONTINUATIONS ACROSS A PAGE BREAK: a student's working for one question often ends near the bottom of one page and picks back up at the very TOP of the next page with no question number rewritten there — because they never stopped, they just ran out of room. When a page you were given opens with math/working that has no question number above it, no blank gap before it, and clearly carries on the same calculation as whatever was last happening at the bottom of the previous page you can see (same variable, same method, no new question text) — treat that opening content as belonging to that SAME, most recently seen question number. Append it to that question's "written" steps in the correct order. Do NOT invent a new unlabeled question for it, and do NOT silently drop it — an unlabeled continuation you can now see in full is exactly the case this batching is designed to let you complete.
  - IMPORTANT for such spanning questions: "page" still stays the page where the question STARTED (where its number was written). But if the mistake/final-answer/blank line that "mistakeBox" needs to point to is part of the continuation on the LATER page, you must set "markPage" to that later page — not "page". Mixing these up puts the mark in the right-looking spot on the wrong page's image.

Non-negotiable rules for every question you DO include:
1. In "written", reproduce EXACTLY what the student wrote — every step, in their own notation. Do not correct spelling, do not fill in missing steps, do not "clean up" their working. Never invent a step they did not write.
2. If any part of the handwriting is illegible or ambiguous, write the literal string "<unclear>" in place of that part. Never guess at unclear content.
3. If a question's problem statement is visible and there is no solution attempt under it at all, set status to "unanswered" and written to an empty array — include it, do not leave it out (see the blank-question note above; this is the single most common way a real question quietly disappears from the report, so err on the side of including it as unanswered).
4. Formatting: write each field as plain text, and wrap ONLY the mathematical notation in single dollar signs, e.g. "Evaluate $\\int \\frac{1}{\\sqrt{3-4x}}\\,dx$". Keep ordinary words (labels like "Evaluate", "Solve for x", short explanations) as plain text outside the dollar signs — do not put whole sentences inside math mode. Inside the dollar signs use proper LaTeX (\\frac{a}{b}, \\sin, \\sqrt{}, ^{}, _{}, etc). The mathematical content itself must still be an exact copy of what was written, never rewritten or simplified — this formatting rule only affects how it's typeset, never what it says. THIS RULE MATTERS MOST on a long, multi-clause step (e.g. a substitution step that continues "... then $dt = ...$, so $x^2\\,dx = ...$") — every single piece of notation needs its OWN pair of dollar signs, every time, even the fourth or fifth one in the same step. It is a common mistake to open a $ for the first bit of math in a step and then, later in that same step, forget to add a new pair around a later formula — that formula then displays as broken-looking raw text instead of typeset math. When in doubt, use MORE separate $...$ pairs (one per fragment) rather than fewer.
5. Grading status:
   - "correct": final answer and method are both correct.
   - "wrong": the final answer is incorrect.
   - "partial": some correct steps followed by an error, or a correct method with a minor slip.
   - "unanswered": left blank.
6. "mistakeStep" is REQUIRED on every question. For "wrong"/"partial", set it to the 1-based index into written[] where the first mistake occurs (never 0), and give what that step should have been in mistakeCorrect. For "correct"/"unanswered", set mistakeStep to 0. Do NOT re-type or re-quote the wrong line anywhere else — written[] already has it verbatim, and duplicating it elsewhere is unnecessary.
7. "mistakeBox" is REQUIRED on every question — never omit it, and never use all-zero placeholder values, for ANY status. Always give a real best-effort box in normalized 0-1000 coordinates: for "wrong"/"partial", box the mistake line itself — look at where that exact line of the student's own ink sits on the page, and box only that; NEVER box the question number/label, and never box a different line than the one written[mistakeStep-1] refers to. For "correct", box the final answer/result line. For "unanswered", box the blank space right after the question's problem statement, where the student should have written something — estimate its position even though it's empty. A box in the wrong place is worse than a slightly loose one in the right place — look carefully before answering.
13. NEVER repeat the same character, token, or short phrase more than a few times in a row in any field. If you notice yourself about to repeat something instead of making progress, STOP that field immediately — write "<unclear>" and move on to the next field or question rather than continuing. A field that trails into repetition is worse than a shorter, honest one.
8. "correctSolution" must be the COMPLETE worked solution, step by step, like a model answer a teacher would write — never just the final result on its own.
9. "questionNumber" must be copied exactly as the student labeled it on the answer sheet, but WITHOUT any leading "Q" — just the number/label itself (e.g. "1", "18", "2(a)"), even if the student wrote a "Q" before it. The app adds its own "Q" prefix when displaying it.
10. "page" must be the TRUE page number given to you for each image below, not a 1/2 count of how many images were in this call. "markPage" must be the TRUE page number of whichever image the "mistakeBox" content is actually visible on — equal to "page" unless this is a page-spanning question and the boxed content is on the later page (see CONTINUATIONS above).
11. Keep every field strictly to its content. Never include comments about your own output, formatting notes, apologies, or any meta text of any kind in any field.
12. Return ONLY JSON matching the provided schema — no prose, no markdown fences, no commentary outside the JSON.`;

// ANALYSIS SEGMENT PROMPT — a distinct, separately-editable section (task
// #11). Runs for every "wrong"/"partial" question alongside grading above,
// classifying the mistake so the frontend can label it and show a short
// diagnosis popup. Criteria supplied by the user, kept close to verbatim.
const ANALYSIS_SEGMENT_PROMPT_RULES = `
=====================================================================
ANALYSIS SEGMENT — classifying each mistake (Silly vs Conceptual)
=====================================================================
For every question graded "wrong" or "partial", act as an expert Mathematics Educator and Diagnostic Evaluator and classify the mistake at mistakeStep using the "mistakeType" field. The rules below are NON-EXHAUSTIVE illustrations — apply the definitions and threshold tests dynamically to the actual work shown, never pattern-match against memorized examples.

1. "silly" (Execution Error): the student demonstrates clear knowledge of the correct concept, rule, or formula, but makes an accidental slip in computation, writing, or basic operational rules — or misses part of the equation, or miscopies the question. Threshold test: if pointed to the line without explanation, would the student immediately correct it because they already know the underlying rule? If yes, this is "silly".
2. "conceptual" (Understanding Error): the student uses an incorrect formula, misapplies a fundamental mathematical law, shows structural ignorance of a definition, or uses invalid logical reasoning. Threshold test: does the student's work reflect a fundamental misunderstanding of how the concept works? If yes, this is "conceptual".
3. "both": if a single step contains BOTH a genuine conceptual flaw and a separate execution slip, use "both" rather than picking one.
4. If there is real confusion about which bucket a mistake belongs to, OMIT the "mistakeType" field entirely rather than forcing a guess — an honestly-unclassified mistake is better than a wrongly-labeled one.

Also fill "mistakeExplanation" for every "wrong"/"partial" question: a short, plain-English diagnosis (1-2 sentences max) of WHAT the mistake actually is — distinct from "mistakeCorrect", which only states what the line should have been instead. Example: "Divided both sides by x without checking whether x could be zero." Wrap any math notation inside it in $...$ exactly like other fields, keeping the surrounding English words outside the dollar signs. Omit both "mistakeType" and "mistakeExplanation" for "correct"/"unanswered" questions.
`;

const SYSTEM_INSTRUCTION = EVALUATION_PROMPT_RULES + '\n' + ANALYSIS_SEGMENT_PROMPT_RULES;

// Recovers as many COMPLETE question objects as possible from a response
// that broke before the JSON could close (e.g. the model got stuck in a
// repetition loop inside one field and ran until the token limit). This is
// JSON-STRING-AWARE: it tracks whether it's currently inside a quoted string
// so that LaTeX's own braces (like \frac{1}{2}) are never mistaken for JSON
// structure. It finds the last fully-closed question object in the
// "questions" array and discards only the broken tail after it.
function salvagePartialQuestions(text) {
  const arrStart = text.indexOf('[', text.indexOf('"questions"'));
  if (arrStart === -1) return null;

  let depth = 0;
  let inString = false;
  let escapeNext = false;
  let lastSafeEnd = -1; // index right after the last fully-closed question object

  for (let i = arrStart; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escapeNext) { escapeNext = false; }
      else if (ch === '\\') { escapeNext = true; }
      else if (ch === '"') { inString = false; }
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === '{' || ch === '[') { depth++; continue; }
    if (ch === '}' || ch === ']') {
      depth--;
      if (depth === 1 && ch === '}') { lastSafeEnd = i + 1; } // closed one top-level question object
      if (depth === 0) break; // array closed cleanly — nothing broken to salvage
    }
  }

  if (lastSafeEnd === -1) return null; // couldn't even find one complete question object

  const candidate = text.slice(0, lastSafeEnd) + ']}';
  try {
    const parsed = JSON.parse(candidate);
    return Array.isArray(parsed.questions) ? parsed.questions : null;
  } catch (e) {
    return null;
  }
}

// Calls Gemini once and returns { ok, questions, recovered, raw, status, errText, paise }.
// Never throws on a bad/unparseable model response — that's handled here via
// salvage, so the caller can decide whether to retry. "paise" is the real
// cost of THIS call (from Gemini's own usageMetadata) whenever Gemini
// actually ran, even if grading ultimately failed — a looping/unparseable
// response still burned real tokens and must still be counted.
async function gradeOnce(requestBody, apiKey, shownPageNumbers, apiVersion = 'v1beta') {
  const geminiRes = await fetch(`${geminiUrl(apiVersion)}?key=${apiKey}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(requestBody)
  });

  if (!geminiRes.ok) {
    const errText = await geminiRes.text();
    console.error('Gemini API error:', geminiRes.status, errText);
    return { ok: false, status: geminiRes.status, errText, paise: 0 }; // request rejected before running — nothing billed
  }

  const geminiJson = await geminiRes.json();
  const usage = geminiJson?.usageMetadata || {};
  const paise = costPaiseForTokens(usage.promptTokenCount, usage.totalTokenCount);
  console.log(`Batch [pages ${shownPageNumbers}] ${GEMINI_MODEL}: ${usage.promptTokenCount || 0} in (${usage.cachedContentTokenCount || 0} cached) / ${Math.max(0, (usage.totalTokenCount || 0) - (usage.promptTokenCount || 0))} out incl. thinking, ${paise} paise`);
  const textPart = geminiJson?.candidates?.[0]?.content?.parts?.[0]?.text;

  if (!textPart) {
    const blockReason = geminiJson?.promptFeedback?.blockReason;
    return { ok: false, status: 502, errText: blockReason ? `blocked (${blockReason})` : 'empty response', paise };
  }

  try {
    const result = JSON.parse(textPart);
    return { ok: true, questions: result.questions || [], recovered: false, paise };
  } catch (e) {
    const salvaged = salvagePartialQuestions(textPart);
    if (salvaged && salvaged.length > 0) {
      console.warn(`Batch [pages ${shownPageNumbers}]: response broke before closing (${textPart.length} chars) — salvaged ${salvaged.length} complete question(s) from before the break.`);
      return { ok: true, questions: salvaged, recovered: true, paise };
    }
    console.error(`Batch [pages ${shownPageNumbers}]: failed to parse and nothing salvageable. First 500 chars:`, textPart.slice(0, 500));
    return { ok: false, status: 502, errText: 'unparseable response, nothing salvageable', paise };
  }
}

/* ---------------------------------------------------------------------
 * EXPERIMENT SWITCHES (ported from the test endpoint, always on in this build)
 * ------------------------------------------------------------------- */

// CE-2 "Own-Page Rule": every page is "owned" by exactly one call, so each question is graded once
// instead of in every overlapping window. lookaheads = the page(s) shown only so a question that
// started on an owned page can be seen finishing (empty = this call owns every page it shows).
function ownershipNote(owned, lookaheads) {
  if (!lookaheads || lookaheads.length === 0) {
    return ` PAGE OWNERSHIP — you own ALL of the page(s) shown in this call (${owned.join(', ')}); any call before this one covers the pages that come earlier. Grade every question that starts on these pages.`;
  }
  if (lookaheads.length === 1) {
    const z = lookaheads[0];
    return ` PAGE OWNERSHIP — to avoid grading the same question twice in overlapping calls, you OWN page(s) ${owned.join(', ')} only. Include a question ONLY if it STARTS on one of your owned pages (its number/label or its first line of working is on an owned page). Page ${z} is shown ONLY as a look-ahead, so you can see how a question that started on your last owned page finishes — NEVER include a question that starts on page ${z}; another call grades it. Working at the very top of your first owned page that continues a question from an earlier page you cannot see still follows the skip rule above.`;
  }
  const zs = lookaheads.join(', ');
  return ` PAGE OWNERSHIP — to avoid grading the same question twice in overlapping calls, you OWN page(s) ${owned.join(', ')} only. Include a question ONLY if it STARTS on one of your owned pages (its number/label or its first line of working is on an owned page). Pages ${zs} are shown ONLY as look-ahead, so you can see how a question that started on your owned pages finishes (a question can run over two or three pages) — NEVER include a question that starts on pages ${zs}; another call grades it. Working at the very top of your first owned page that continues a question from an earlier page you cannot see still follows the skip rule above.`;
}

// CE-3 "Short Answer When Right": a correct question only needs its final answer.
const SHORT_NOTE = ' SHORT SOLUTIONS FOR CORRECT ANSWERS — this OVERRIDES rule 8 and the schema description of "correctSolution", for questions with status "correct" ONLY: set "correctSolution" to a SINGLE item containing just the final answer (for example "$x = 3$"), not the full worked solution. For "wrong", "partial" and "unanswered" questions, "correctSolution" must still be the COMPLETE step-by-step worked solution exactly as rule 8 says.';
const SHORT_SCHEMA_DESC = 'For "wrong", "partial" and "unanswered" questions: the COMPLETE correct solution as a sequence of steps (same style as written[]) — every step of a proper method, not just the final answer; the last item states the final answer clearly. For "correct" questions: a SINGLE item with just the final answer.';

function withShortCorrectSolution(schema) {
  const s = JSON.parse(JSON.stringify(schema));
  try { s.properties.questions.items.properties.correctSolution.description = SHORT_SCHEMA_DESC; } catch (e) { /* schema shape changed: the prompt note still applies */ }
  return s;
}
const RESPONSE_SCHEMA_SHORT = withShortCorrectSolution(RESPONSE_SCHEMA);

// CE-4 "Light Question Paper": the question paper's printed pages are sent at medium image detail
// (about half the tokens of the default). The student's handwritten pages are NOT touched.
const MEDIUM_DETAIL = { level: 'MEDIA_RESOLUTION_MEDIUM' };

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    res.status(500).json({ error: 'Server is missing GEMINI_API_KEY. Set it in your Vercel project settings.' });
    return;
  }

  // Cost-safety cap check — BEFORE any Gemini call, so a capped request
  // never costs anything. uid is null for anonymous requests (no/invalid
  // Authorization header); the IP cap still applies either way.
  const clientIp = getClientIp(req);
  const uid = await verifyUidFromRequest(req);
  // evalStart: the page marks the FIRST call of each paper with true and every later call (and any
  // retry) with false. A caller that sends nothing counts every call, as before.
  const isEvalStart = (req.body || {}).evalStart !== false;
  const quota = await checkQuota(uid, clientIp, isEvalStart);
  if (quota.blocked) {
    res.status(429).json({ error: 'CAP_EXCEEDED', message: quota.message });
    return;
  }

  const { questionPaperPages, answerSheetPages, answerSheetTotalPages } = req.body || {};

  if (!Array.isArray(questionPaperPages) || questionPaperPages.length === 0) {
    res.status(400).json({ error: 'questionPaperPages must be a non-empty array.' });
    return;
  }
  if (!Array.isArray(answerSheetPages) || answerSheetPages.length === 0) {
    res.status(400).json({ error: 'answerSheetPages must be a non-empty array.' });
    return;
  }
  if (answerSheetPages.some(p => typeof p.pageNumber !== 'number')) {
    res.status(400).json({ error: 'Every answerSheetPages item needs a numeric pageNumber.' });
    return;
  }

  const totalPages = answerSheetTotalPages || answerSheetPages.length;
  const shownPageNumbers = answerSheetPages.map(p => p.pageNumber).join(', ');

  // CE-2: which pages this call owns and which are look-ahead only (sent by the page; absent = off)
  const reqBody = req.body || {};
  const ownedPages = Array.isArray(reqBody.ownedPages) ? reqBody.ownedPages.filter(n => typeof n === 'number') : [];
  const lookaheadPages = Array.isArray(reqBody.lookaheadPages) ? reqBody.lookaheadPages.filter(n => typeof n === 'number') : [];

  const shownPageNums = answerSheetPages.map(p => p.pageNumber);
  let boundaryNote = '';
  if (shownPageNums.includes(1)) {
    boundaryNote += ' This includes page 1 — the very FIRST page of the whole answer sheet. Nothing precedes it: never skip a question on it for "possibly starting earlier."';
  }
  if (shownPageNums.includes(totalPages)) {
    boundaryNote += ` This includes page ${totalPages} — the very LAST page of the whole answer sheet. Nothing follows it: never skip a question on it for "possibly continuing further," even if it looks short or incomplete — grade it as-is.`;
  }

  // The experiment notes go at the END of this text part, after everything that is identical from
  // call to call (rules + question paper), so the repeated start of the request stays the same —
  // this is what lets Google reuse (cache) it.
  let switchNotes = '';
  if (ownedPages.length > 0) switchNotes += ownershipNote(ownedPages, lookaheadPages);
  switchNotes += SHORT_NOTE;

  function makeRequest(mediumDetail) {
    const parts = [{ text: SYSTEM_INSTRUCTION }];

    parts.push({ text: `QUESTION PAPER (${questionPaperPages.length} page${questionPaperPages.length > 1 ? 's' : ''}), for reference — the full question paper, always shown in every call:` });
    questionPaperPages.forEach((page, idx) => {
      parts.push({ text: `Question paper — page ${idx + 1}:` });
      const img = { inline_data: { mime_type: page.mimeType, data: page.data } };
      if (mediumDetail) img.media_resolution = MEDIUM_DETAIL;
      parts.push(img);
    });

    parts.push({
      text: `ANSWER SHEET — you are being shown TRUE page(s) ${shownPageNumbers} out of ${totalPages} total pages in the full answer sheet.${boundaryNote} Remember: only grade questions fully visible within these specific pages.${switchNotes}`
    });
    answerSheetPages.forEach(page => {
      parts.push({ text: `Answer sheet — this image is TRUE page ${page.pageNumber} of ${totalPages}:` });
      parts.push({ inline_data: { mime_type: page.mimeType, data: page.data } });
    });

    return {
      contents: [{ role: 'user', parts }],
      generationConfig: {
        responseMimeType: 'application/json',
        responseSchema: RESPONSE_SCHEMA_SHORT,
        temperature: 0.1,
        maxOutputTokens: 65536,
        thinkingConfig: { thinkingLevel: 'low' } // gemini-3.x Flash uses thinkingLevel, not thinkingBudget
      }
    };
  }

  let totalPaise = 0; // real spend across every attempt, recorded no matter how this ends
  try {
    let apiVersion = 'v1beta';
    let requestBody = makeRequest(true); // CE-4: question paper at medium detail
    const attemptOnce = async (body) => {
      const a = await gradeOnce(body, apiKey, shownPageNumbers, apiVersion);
      totalPaise += a.paise || 0;
      return a;
    };
    // Google answers 400 "media resolution ..." when it does not accept the image-detail setting.
    // A refused request is never billed.
    const mediaRefused = a => !a.ok && a.status === 400 && /media.?resolution/i.test(a.errText || '');
    let attempt = await attemptOnce(requestBody);

    // CE-4 safety, step 1: some versions of Google's docs put the per-image detail setting on v1alpha.
    if (mediaRefused(attempt)) {
      console.warn(`Batch [pages ${shownPageNumbers}]: media_resolution refused on v1beta (${attempt.errText}) — trying v1alpha.`);
      apiVersion = 'v1alpha';
      attempt = await attemptOnce(requestBody);
    }
    // step 2: still refused → redo the call at the normal image detail, back on v1beta.
    if (mediaRefused(attempt)) {
      console.warn(`Batch [pages ${shownPageNumbers}]: media_resolution refused (${attempt.errText}) — redoing at normal image detail.`);
      apiVersion = 'v1beta';
      requestBody = makeRequest(false);
      attempt = await attemptOnce(requestBody);
    }

    if (!attempt.ok) {
      // One retry, at a HIGHER temperature (not lower). A degenerate
      // repetition loop is a near-greedy-decoding failure — the model keeps
      // picking the same most-likely next token — so a low temperature is
      // more likely to reproduce the exact same loop on a retry, not less.
      // Raising temperature gives the retry real odds of not repeating it.
      console.warn(`Batch [pages ${shownPageNumbers}]: first attempt failed (${attempt.status}: ${attempt.errText || 'no detail'}) — retrying once at a higher temperature.`);
      const retryBody = {
        ...requestBody,
        generationConfig: { ...requestBody.generationConfig, temperature: 0.4 }
      };
      attempt = await attemptOnce(retryBody);
    }

    if (!attempt.ok) {
      console.error(`Batch [pages ${shownPageNumbers}]: failed after retry too (${attempt.status}: ${attempt.errText || 'no detail'}).`);
      await recordUsage(uid, clientIp, totalPaise, isEvalStart); // every attempt still cost real money even though grading failed
      res.status(502).json({ error: `Could not grade page(s) ${shownPageNumbers}, even after a retry. Please try again.` });
      return;
    }

    const qSummary = attempt.questions.map(q => `Q${q.questionNumber}(p${q.page},${q.status})`).join(', ') || '(none)';
    console.log(`Batch [pages ${shownPageNumbers}]: returned ${attempt.questions.length} question(s)${attempt.recovered ? ' [recovered from a broken/looping response]' : ''}: ${qSummary}`);

    await recordUsage(uid, clientIp, totalPaise, isEvalStart);
    res.status(200).json({ questions: attempt.questions });
  } catch (err) {
    console.error('Evaluation error:', err);
    await recordUsage(uid, clientIp, totalPaise, isEvalStart);
    res.status(500).json({ error: `Unexpected server error grading page(s) ${shownPageNumbers}.` });
  }
}
