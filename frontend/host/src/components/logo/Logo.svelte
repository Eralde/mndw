<script lang="ts">
// The mndw mark and word as two inline shapes, so the word takes the theme's text color and follows a theme switch
// with no second image to load. The wrapper is the only thing a screen reader meets: it is read once as "mndw", also
// when a narrow screen hides the word.
</script>

<span
  class="mndw-logo"
  role="img"
  aria-label="mndw"
>
  <svg
    class="mndw-logo__mark"
    viewBox="0 0 64 64"
    aria-hidden="true"
    focusable="false"
  >
    <rect
      x="0"
      y="0"
      width="64"
      height="64"
      rx="14"
      fill="#2b84bf"
    />
    <path
      d="M12 8H52A4 4 0 0 1 56 12V37A3 3 0 0 1 53 40H48V45A3 3 0 0 1 45 48H40V53A3 3 0 0 1 37 56H27A3 3 0 0 1 24 53V48H19A3 3 0 0 1 16 45V40H11A3 3 0 0 1 8 37V12A4 4 0 0 1 12 8Z"
      fill="#0d1114"
    />
    <path
      d="M15 12H49A3 3 0 0 1 52 15V22A2 2 0 0 1 50 24H46A2 2 0 0 1 44 22V20H36V34A2 2 0 0 1 34 36H30A2 2 0 0 1 28 34V20H20V34A2 2 0 0 1 18 36H14A2 2 0 0 1 12 34V15A3 3 0 0 1 15 12Z"
      fill="#ffffff"
    />
    <rect
      x="44"
      y="28"
      width="8"
      height="8"
      rx="2"
      fill="#efa831"
    />
  </svg>
  <svg
    class="mndw-logo__word"
    viewBox="64 0 217 64"
    aria-hidden="true"
    focusable="false"
  >
    <path d="M88.25 56H98.21V33.55C98.21 29.11 100.9 26.65 104.42 26.65C107.81 26.65 110.2 28.97 110.2 32.59V56H119.83V33.16C119.83 29.27 122.15 26.65 125.94 26.65C129.29 26.65 131.81 28.67 131.81 32.86V56H141.81V30.96C141.81 22.9 136.76 18.31 129.95 18.31C124.84 18.31 120.12 20.94 118.03 26.65C116.31 21 113.22 18.31 108.47 18.31C104.02 18.31 99.87 20.67 97.88 26.08L97.48 18.88H88.25ZM157.57 34.52C157.57 29.6 160.52 26.75 164.77 26.75C168.96 26.75 171.48 29.5 171.48 34.12V56H181.44V32.39C181.44 23.69 176.39 18.41 168.69 18.41C162.98 18.41 159.23 21.37 157.14 26.55L157 18.88H147.61V56H157.57ZM200.82 56.63C206.86 56.63 209.95 53.04 211.31 50.06H211.81V56H221.61V6.53H211.64V25.12H211.31C209.98 22.17 207.06 18.41 200.75 18.41C192.52 18.41 185.68 24.82 185.68 37.51C185.68 49.86 192.25 56.63 200.82 56.63ZM203.88 48.63C198.7 48.63 195.91 44.01 195.91 37.47C195.91 30.96 198.63 26.38 203.88 26.38C208.99 26.38 211.84 30.73 211.84 37.47C211.84 44.18 208.96 48.63 203.88 48.63ZM235.14 56H245.27L249.39 41.69C250.28 38.57 251.15 34.32 252.01 30.4C252.87 34.29 253.74 38.54 254.67 41.69L258.78 56H268.91L279.93 18.88H269.34L266.12 32.59C265.16 36.81 264.13 41.49 263.17 46.97C262.1 41.46 260.91 36.78 259.98 32.59L256.66 18.88H247.49L244.11 32.59C243.11 36.81 241.92 41.52 240.89 46.94C239.89 41.42 238.76 36.74 237.86 32.59L234.64 18.88H224.19Z" />
  </svg>
</span>

<style>
.mndw-logo {
  display: inline-flex;
  align-items: center;
  height: var(--mndw-logo-height, 1.75rem);
}

.mndw-logo__mark,
.mndw-logo__word {
  display: block;
  width: auto;
  height: 100%;
}

.mndw-logo__word {
  fill: var(--mndw-text);
}
</style>
