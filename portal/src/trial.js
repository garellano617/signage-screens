"use strict";
// Free trial for clients who sign up on their own: 1 screen for TRIAL_DAYS days (default 30, 0 = no trial),
// no payment needed to start. It only matters while they haven't paid yet (screen limit still 0).
// When it ends, their TV shows a "free trial ended" message until they set up monthly payment under Billing.
const DAY = 24 * 3600e3;
const trialDays = () => {
  const v = process.env.TRIAL_DAYS;
  if (v === undefined || String(v).trim() === "") return 30;
  return Math.max(0, Math.min(365, parseInt(v, 10) || 0));
};
const TRIAL_SCREENS = 1;

/** "none" (no trial / already paying), "on" (trial running) or "over" (ended, not paying yet). */
function trialState(c, t = Date.now()) {
  if (!c || !c.self_signup || !c.trial_ends || c.screen_limit !== 0) return "none";
  return c.trial_ends > t ? "on" : "over";
}
const daysLeft = (c, t = Date.now()) => Math.max(0, Math.ceil((c.trial_ends - t) / DAY));

module.exports = { trialDays, trialState, daysLeft, TRIAL_SCREENS, DAY };
