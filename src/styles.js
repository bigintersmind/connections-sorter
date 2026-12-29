// Puts the app's styles on the page. They travel inside the script (`?inline`)
// instead of in a stylesheet of their own, because for about a minute after a
// deploy two requests can reach two different versions of the site, and a board
// drawn by one version would then wear the other's styles, or none (#56).
//
// Self-hosted Libre Franklin (the open-source Franklin Gothic that NYT itself
// uses) — bundled by Vite from node_modules, so it's served from our own
// origin with no Google Fonts request. The variable font covers weights
// 100–900 and the latin-ext subset, so accented tiles (e.g. "EL NIÑO") render.
import fontFaces from '@fontsource-variable/libre-franklin/index.css?inline'
import rules from './index.css?inline'

const sheet = document.createElement('style')
sheet.textContent = fontFaces + rules
document.head.append(sheet)

// In `npm run dev`, an edit to either file swaps the styles without a reload.
if (import.meta.hot) {
  import.meta.hot.accept()
  import.meta.hot.dispose(() => sheet.remove())
}
