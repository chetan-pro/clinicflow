export const STYLE = `
:root {
  color-scheme: light dark;
  --ink: light-dark(#1b2430, #e6eaf0);
  --quiet: light-dark(#5a6675, #9aa6b5);
  --page: light-dark(#f5f7f9, #12161c);
  --card: light-dark(#ffffff, #1b212a);
  --line: light-dark(#d9dfe6, #323b47);
  --accent: light-dark(#0b6e69, #5cc4bd);
  --on-accent: light-dark(#ffffff, #0c1a1a);
  --alert: light-dark(#b3261e, #ff9d94);
  --alert-soft: light-dark(#fdecea, #3a1d1b);
  --note-soft: light-dark(#fff6e0, #35290f);
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--page); color: var(--ink); font: 16px/1.5 system-ui, sans-serif; }
header { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 16px; padding: 12px 24px; background: var(--card); border-bottom: 1px solid var(--line); }
.brand { font-weight: 700; color: var(--ink); text-decoration: none; }
.notice { flex: 1; color: var(--quiet); font-size: 14px; }
main { max-width: 1120px; margin: 0 auto; padding: 24px; }
h1 { margin: 0 0 16px; font-size: 26px; line-height: 1.25; text-wrap: balance; }
h2 { margin: 0 0 12px; font-size: 18px; }
h3 { margin: 20px 0 8px; font-size: 15px; }
a { color: var(--accent); }
section { margin-bottom: 32px; min-width: 0; }
.title { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; margin-bottom: 16px; }
.title h1 { margin: 0; }
.status { color: var(--quiet); }
.quiet, small { color: var(--quiet); }
.pre { white-space: pre-wrap; overflow-wrap: anywhere; }
.columns { display: grid; grid-template-columns: minmax(0, 2fr) minmax(0, 3fr); gap: 24px; }
.card { margin: 0 0 24px; padding: 20px; background: var(--card); border: 1px solid var(--line); border-radius: 8px; }
.proposal { border-color: var(--accent); }
.problem { padding: 12px 16px; border-radius: 8px; background: var(--alert-soft); color: var(--alert); }
.remark { margin: 0 0 8px; padding: 8px 12px; border-radius: 6px; background: var(--note-soft); }
.label { white-space: nowrap; padding: 1px 8px; border-radius: 4px; background: var(--alert-soft); color: var(--alert); font-size: 13px; }
.scroll { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; background: var(--card); }
th, td { padding: 10px 12px; border-bottom: 1px solid var(--line); text-align: left; vertical-align: top; overflow-wrap: break-word; }
thead th { color: var(--quiet); font-size: 14px; font-weight: 600; }
.urgent td:first-child { box-shadow: inset 4px 0 var(--alert); }
.facts { margin-bottom: 16px; }
.facts th { width: 9em; padding: 6px 12px 6px 0; color: var(--quiet); font-weight: 400; overflow-wrap: normal; }
.facts td { padding: 6px 0; overflow-wrap: anywhere; }
label { display: block; margin-bottom: 6px; font-size: 14px; color: var(--quiet); }
textarea, input { width: 100%; padding: 10px 12px; border: 1px solid var(--line); border-radius: 6px; background: var(--page); color: var(--ink); font: inherit; }
textarea { margin-bottom: 12px; resize: vertical; }
button, .button { padding: 9px 16px; border: 1px solid var(--line); border-radius: 6px; background: var(--card); color: var(--ink); font: inherit; text-align: left; text-decoration: none; cursor: pointer; }
button:hover, .button:hover { border-color: var(--accent); }
.primary { border-color: var(--accent); background: var(--accent); color: var(--on-accent); font-weight: 600; }
:focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }
.row { display: flex; gap: 8px; }
.row button { flex: none; }
.choices { display: grid; gap: 8px; margin-bottom: 8px; }
.secondary { display: grid; gap: 16px; margin-top: 20px; padding-top: 20px; border-top: 1px solid var(--line); }
.tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 16px; margin-bottom: 16px; }
.tile { display: grid; gap: 4px; margin: 0; }
.tile strong { font-size: 26px; font-variant-numeric: tabular-nums; }
.history { margin: 0; padding: 0; list-style: none; }
.history li { padding: 6px 0; border-bottom: 1px solid var(--line); }
.history time { display: inline-block; width: 12em; color: var(--quiet); font-variant-numeric: tabular-nums; }
@media (max-width: 760px) {
  main { padding: 16px; }
  .columns { grid-template-columns: minmax(0, 1fr); gap: 0; }
  .history time { display: block; }
}
`;
