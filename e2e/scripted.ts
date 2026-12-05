/** What the scripted assistant of the end-to-end server says (e2e/server.ts), for the tests to look for. */
export const SCRIPTED = {
  /** Said before it reads the page. */
  first: 'Let me read the dashboard first.',
  /** The answer once the page is read. */
  answer: 'Scripted answer: I read the dashboard and nothing needs to change.',
  /** A message with these words makes it look at the page (view_dashboard) instead of reading it. */
  lookWords: 'how does it look',
  /** Said before it looks at the page. */
  look: 'Let me look at the dashboard.',
  /** An analysis's conclusion: the analysis assistant answers at once. */
  conclusion: 'Scripted analysis: sales held steady.',
  /** When the question runs on a schedule with a condition: why it holds. */
  holds: 'Scripted alert: returns are above the threshold.',
};
