/**
 * The one style sheet of the public repository pages. It is inlined into every page, so a copied folder needs no
 * other file and the pages load nothing from outside. Colors follow the reader's light or dark setting.
 */
export const PAGES_STYLE = `
:root {
  color-scheme: light dark;
  --bg: #ffffff;
  --fg: #1a1d21;
  --muted: #5b6470;
  --line: #d8dde3;
  --card: #f5f7f9;
  --link: #0b5cad;
  --warn-bg: #fff1ee;
  --warn-fg: #8a1f0f;
}

@media (prefers-color-scheme: dark) {
  :root {
    --bg: #14171a;
    --fg: #e6e9ec;
    --muted: #9aa4af;
    --line: #2e353c;
    --card: #1c2025;
    --link: #6fb1f0;
    --warn-bg: #3a1d18;
    --warn-fg: #ffb3a6;
  }
}

* {
  box-sizing: border-box;
}

body {
  margin: 0;
  background: var(--bg);
  color: var(--fg);
  font: 16px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
}

a {
  color: var(--link);
}

code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 0.9em;
  overflow-wrap: anywhere;
}

header,
main,
footer {
  max-width: 54rem;
  margin: 0 auto;
  padding: 0 1rem;
}

header {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: 0.5rem 1rem;
  padding-top: 1rem;
  padding-bottom: 0.75rem;
  border-bottom: 1px solid var(--line);
}

.brand {
  font-weight: 600;
  font-size: 1.15rem;
  text-decoration: none;
}

nav {
  display: flex;
  gap: 0.75rem;
}

nav [aria-current] {
  font-weight: 600;
}

main {
  padding-top: 1.25rem;
  padding-bottom: 1.5rem;
}

h1 {
  margin: 0 0 0.25rem;
  font-size: 1.6rem;
  line-height: 1.25;
}

h2 {
  margin: 1.5rem 0 0.5rem;
  font-size: 1.15rem;
}

.muted {
  color: var(--muted);
}

.cards {
  display: grid;
  gap: 0.75rem;
  margin: 1rem 0 0;
  padding: 0;
  list-style: none;
}

.cards li {
  padding: 0.75rem 1rem;
  background: var(--card);
  border: 1px solid var(--line);
  border-radius: 0.5rem;
}

.cards h2 {
  margin: 0;
  font-size: 1.1rem;
}

.cards p {
  margin: 0.25rem 0 0;
}

dl {
  display: grid;
  grid-template-columns: max-content 1fr;
  gap: 0.25rem 1rem;
  margin: 1rem 0;
}

dt {
  color: var(--muted);
}

dd {
  margin: 0;
  overflow-wrap: anywhere;
}

ul.plain {
  margin: 0.25rem 0;
  padding-left: 1.25rem;
}

.table-wrap {
  overflow-x: auto;
}

table {
  width: 100%;
  border-collapse: collapse;
}

th,
td {
  padding: 0.4rem 0.6rem;
  text-align: left;
  vertical-align: top;
  border-bottom: 1px solid var(--line);
}

th {
  color: var(--muted);
  font-weight: 600;
  white-space: nowrap;
}

.yanked {
  display: block;
  margin: 0.25rem 0 0;
  padding: 0.4rem 0.6rem;
  background: var(--warn-bg);
  color: var(--warn-fg);
  border-radius: 0.35rem;
}

.nowrap {
  white-space: nowrap;
}

td.withdrawn {
  min-width: 12rem;
}

footer {
  padding-top: 0.75rem;
  padding-bottom: 1.5rem;
  border-top: 1px solid var(--line);
  color: var(--muted);
  font-size: 0.9rem;
}

footer p {
  margin: 0.25rem 0;
}
`;
