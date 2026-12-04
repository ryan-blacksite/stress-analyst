/**
 * Purpose: entry point bundled into the Vercel function at /api/stress-analyst/chat (see scripts/build-vercel-output.ts).
 * Owns: wiring the real analyst loop and the access code from the environment into the chat handler.
 */
import { createChatHttpHandler } from '../chatHandler';
import { runStressAnalystLoop } from '../stressAnalystBrain';

export default createChatHttpHandler({
  loop: (messages, options) => runStressAnalystLoop(messages, new Date(), options),
  accessCode: () => process.env.STRESS_ANALYST_ACCESS_CODE,
});
